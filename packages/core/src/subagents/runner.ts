/**
 * Запуск субагентов для инструмента `task` (порт `luna_core.subagents.SubagentRunner`).
 *
 * Отличия от Python (Решения задачи 5 фазы 6b):
 * - изоляция: `useWorktree = mode === "worktree" || writes` — пишущий субагент всегда идёт в
 *   worktree (в том числе при `isolation = "none"`, с заметкой); проверки «нужен git» и
 *   «корень = верх репозитория» не нужны: worktree живёт в репозитории Luna (`SubagentRepo`);
 * - отмена: дочерний ход получает сигнал вызова (`child.run(..., signal)`) вместо наблюдателя
 *   `_watch`;
 * - изменения: после запуска раннер пишет `<root>/.luna/worktrees/<session>.patch` (и
 *   `.new.patch` после resume), `branch`/`patch` в результате — только при непустом diffstat;
 * - продолжение сессии, чью ветку убрала уборка, — явный отказ;
 * - дети не создают провайдеров: провайдер родителя или его `roles` (уже за rate gate).
 */
import { realpathSync } from "node:fs";
import { join } from "node:path";
import {
  type AgentChat,
  type AgentRun,
  assertNever,
  messageText,
  type TurnEvent,
} from "@luna/protocol";
import { buildSystemPrompt } from "../context.ts";
import { Agent } from "../loop.ts";
import { LSP_TOOL_NAMES } from "../lsp/tools.ts";
import { remember } from "../memory.ts";
import type { AbsPath } from "../platform/paths.ts";
import { pyFormatG, pyRepr, pySlice } from "../policy/pystr.ts";
import type { Provider } from "../providers/types.ts";
import { ROLES, type Role } from "../roles.ts";
import { Session } from "../session.ts";
import type { SessionInfo } from "../store/eventlog.ts";
import type { Tool } from "../tools/base.ts";
import { builtinTools } from "../tools/builtin.ts";
import { writeProjectFileAsync } from "../util/projectwrite.ts";
import { Workspace } from "../workspace.ts";
import type { AssemblyLog, RunRecord } from "./assemblies.ts";
import { DEFAULT_DYNAMIC, type DynamicSettings } from "./dynamic.ts";
import {
  ASSIGNMENT_PREFIX,
  CHILD_FORBIDDEN,
  childPrompt,
  ISOLATION,
  makeSpec,
  type SubagentResult,
  type SubagentSpec,
  specFromDict,
  specToDict,
  specWrites,
  subagentResult,
  WRITE_TOOLS,
} from "./spec.ts";
import { SubagentRepo, type Worktree, WorktreeCommitError } from "./worktree.ts";

/** Id сессии, из которого строится имя patch-файла (как id `EventLog`). */
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const WORKTREE_DIR = [".luna", "worktrees"] as const;
// Обёртка может сохранить spec и заменить invoke, в том числе у remember.
const WORKTREE_WRITERS = new Set([...builtinTools(), remember].filter((tool) => tool.mutating));

/** Доступ только к публичной ленте и очереди конкретного запуска. */
export interface RunChat {
  readonly messages: AgentChat["messages"];
  readonly canSend: boolean;
  send(text: string): boolean;
}

export interface SubagentRunnerOptions {
  /** При ограничении ведущего доступны только проверенные именованные сборки каталога. */
  allowDelegate?: (name: string) => boolean;
  /** Текущие профили; вызывается на каждый запуск (правка `subagents.toml` видна сразу). */
  specs: () => Readonly<Record<string, SubagentSpec>>;
  /** Точный экземпляр обёртки remember хоста. В копии используем встроенную реализацию. */
  parentRemember?: Tool;
  /** Сколько субагентов идут одновременно (4). */
  maxParallel?: number;
  /** Провайдер и модель ребёнка (тесты); без него — провайдер родителя и его роли. */
  modelFor?: (spec: SubagentSpec) => { provider: Provider; model: string };
  dynamic?: DynamicSettings;
  skillLoader?: (name: string) => string;
  skillNames?: () => Iterable<string>;
  /**
   * Журнал сборок; функция — журнал открывается при первой записи (приложение: база не
   * открывается, пока субагенты не запускались).
   */
  journal?: AssemblyLog | (() => AssemblyLog | null) | null;
  onActivity?: (run: AgentRun, stop: () => void, chat: RunChat) => void;
  onRecorded?: (record: RunRecord, session: Session) => void;
  /** Каталог состояния для `SubagentRepo` (тесты). */
  stateDir?: string;
  /**
   * Шов для тестов: свой `SubagentRepo` для корня проекта (например, с `finish`, который
   * бросает `WorktreeCommitError`). В приложении не задаётся.
   */
  repoFor?: (root: AbsPath) => Promise<SubagentRepo>;
}

export interface SubagentRunOptions {
  /** Разовое поручение хоста для delegate. Новый объект на каждый запуск. */
  assignment?: NonNullable<AgentRun["assignment"]>;
  /** Синхронно сверяет актуальность поручения и разрешений перед запуском. */
  validateAssignment?: () => boolean;
  runId?: string;
  callId?: string;
  background?: boolean;
  isolation?: string;
  emit?: (event: TurnEvent) => void;
  signal?: AbortSignal;
  turnId?: string;
  dynamic?: boolean;
  resume?: string | null;
}

/** Ресурсы одного запуска. Готовые снимки не меняются при следующих переходах. */
class RunState {
  scope: Session["turnScope"];
  private readonly controller = new AbortController();
  signal: AbortSignal;
  reserved: string | null = null;
  acquired = false;
  writerAcquired = false;
  private run?: AgentRun;
  private child?: Session;
  readonly steering = { canSend: false, pending: false };
  private readonly chat: RunChat;
  private reply?: AgentChat["messages"][number];

  constructor(
    private readonly observe: SubagentRunnerOptions["onActivity"],
    private readonly options: SubagentRunOptions,
    task: string,
  ) {
    const state = this;
    this.chat = {
      messages: [{ role: "task", text: task }],
      get canSend() {
        return state.steering.canSend && !!state.child?.busy && !state.signal.aborted;
      },
      send(text) {
        if (!this.canSend || !state.child) return false;
        state.child.queue(text);
        state.steering.pending = true;
        this.messages.push({ role: "user", text });
        return true;
      },
    };
    const { signal } = this.controller;
    this.signal = options.signal ? AbortSignal.any([signal, options.signal]) : signal;
  }

  private readonly stop = () => {
    if (this.run?.endedAt === null) this.controller.abort();
  };

  queue(sessionId: string, spec: SubagentSpec, dynamic: boolean): void {
    if (!this.observe || this.run) return;
    const { assignment } = this.options;
    this.run = {
      id: this.options.runId ?? crypto.randomUUID(),
      sessionId,
      parentId: null, // task запрещён дочерним агентам
      childId: this.options.resume ?? null,
      callId: this.options.callId ?? null,
      name: assignment?.name ?? spec.name,
      ...(assignment && {
        assignment: {
          ...assignment,
          materials: [...assignment.materials],
          rights: [...assignment.rights],
        },
      }),
      dynamic,
      background: this.options.background ?? false,
      status: "queued",
      createdAt: Date.now(),
      startedAt: null,
      endedAt: null,
      maxSteps: spec.maxSteps,
      steps: 0,
    };
    this.publish();
  }

  publish(change: Partial<AgentRun> = {}): void {
    if (!this.run) return;
    Object.assign(this.run, change);
    try {
      this.observe?.({ ...this.run }, this.stop, this.chat);
    } catch (err) {
      console.warn(`luna: onActivity failed: ${errorText(err)}`);
    }
  }

  attach(child: Session): void {
    this.child = child;
  }

  text(delta: string): void {
    if (!this.run || !delta) return;
    if (!this.reply) {
      this.reply = { role: "assistant", text: "" };
      this.chat.messages.push(this.reply);
    }
    this.reply.text += delta;
  }

  action(name: string): void {
    if (this.run) this.chat.messages.push({ role: "activity", text: name });
  }

  step(): void {
    delete this.reply;
    if (this.run) this.publish({ steps: this.run.steps + 1 });
  }

  finish(result: SubagentResult | undefined): void {
    if (!this.run) return;
    const status = result?.cancelled ? "cancelled" : result?.ok ? "done" : "error";
    this.publish({ status, endedAt: Date.now(), steps: result?.steps ?? this.run.steps });
  }
}

/** Что дал один дочерний ход (Python `_Outcome`). */
interface Outcome {
  ok: boolean;
  error: string;
  text: string;
  childId: string;
  steps: number;
  cost: number;
  hitMaxSteps: boolean;
  cancelled: boolean;
}

/** Python `asyncio.Semaphore`; ожидание снимается отменой. */
class Slots {
  private readonly waiters: Array<() => void> = [];

  constructor(private free: number) {}

  /** `false` — отменено во время ожидания, слот не занят. */
  async acquire(signal: AbortSignal | undefined): Promise<boolean> {
    if (signal?.aborted) return false;
    if (this.free > 0) {
      this.free--;
      return true;
    }
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const grant = () => resolve(true);
    const onAbort = () => {
      const k = this.waiters.indexOf(grant);
      if (k >= 0) this.waiters.splice(k, 1);
      resolve(false);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    this.waiters.push(grant);
    try {
      return await promise;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.free++;
  }
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Инструмент родителя меняет что-то (мутирующий или спрашивает подтверждение, как MCP). */
function mutating(parent: Agent, name: string): boolean {
  const tool = parent.tool(name);
  return tool !== undefined && (tool.mutating || tool.requiresApproval === true);
}

/**
 * Python `_child_tools`: (инструменты ребёнка, мутирующие инструменты, выброшенные без
 * `unsafe`). Только пересечение с инструментами родителя; встроенные пишущие
 * (`WRITE_TOOLS`) проверяют загрузчик и `resolveSpec`.
 */
function childTools(parent: Agent, spec: SubagentSpec): { kept: string[]; dropped: string[] } {
  const wanted = spec.tools.filter((t) => !CHILD_FORBIDDEN.has(t) && parent.toolMap.has(t));
  if (spec.unsafe) return { kept: wanted, dropped: [] };
  const dropped = wanted.filter((t) => !WRITE_TOOLS.includes(t) && mutating(parent, t));
  return { kept: wanted.filter((t) => !dropped.includes(t)), dropped };
}

const isRole = (model: string): model is Role => (ROLES as readonly string[]).includes(model);

const notice = (level: "dim" | "warn", text: string): TurnEvent => ({
  event: "notice",
  level,
  text,
});

/** Python `str(isolation tuple)`: `('auto', 'none', 'worktree')`. */
const ISOLATION_TEXT = `(${ISOLATION.map((m) => pyRepr(m)).join(", ")})`;

/** Запускает субагентов для инструмента `task`. */
export class SubagentRunner {
  readonly dynamic: DynamicSettings;
  private readonly opts: SubagentRunnerOptions;
  private readonly slots: Slots;
  private readonly writer = new Slots(1);
  private readonly usedAssignments = new WeakSet<NonNullable<AgentRun["assignment"]>>();
  /** Идущие дочерние сессии (и зарезервированные для resume). */
  private readonly running = new Set<string>();
  /** `subId` идущих worktree: уборка их не трогает. */
  private readonly activeSubIds = new Set<string>();
  private readonly repos = new Map<string, Promise<SubagentRepo>>();

  constructor(opts: SubagentRunnerOptions) {
    this.opts = opts;
    const dynamic = opts.dynamic ?? DEFAULT_DYNAMIC;
    this.dynamic = opts.allowDelegate
      ? { ...dynamic, enabled: false, allowWrite: false, models: [] }
      : dynamic;
    this.slots = new Slots(Math.max(1, opts.maxParallel ?? 4));
  }

  get restricted(): boolean {
    return this.opts.allowDelegate !== undefined;
  }

  /** Текущие профили. */
  specs(): Readonly<Record<string, SubagentSpec>> {
    const specs = this.opts.specs();
    const allow = this.opts.allowDelegate;
    const visible = (name: string) =>
      !name.startsWith(ASSIGNMENT_PREFIX) && !specs[name]?.name.startsWith(ASSIGNMENT_PREFIX);
    if (!allow && Object.keys(specs).every(visible)) return specs;
    return Object.fromEntries(
      Object.entries(specs).filter(([name]) => visible(name) && (!allow || allow(name))),
    );
  }

  /** Проверяем также готовый объект и сохранённую сборку resume. Допустимо снизить max_steps. */
  private permitted(spec: SubagentSpec, dynamic: boolean): boolean {
    const allow = this.opts.allowDelegate;
    if (!allow) return true;
    if (dynamic || !allow(spec.name)) return false;
    const specs = this.opts.specs();
    const base = Object.hasOwn(specs, spec.name) ? specs[spec.name] : undefined;
    if (!base || base.disabled || spec.maxSteps < 1 || spec.maxSteps > base.maxSteps) return false;
    return (
      spec === base ||
      JSON.stringify(specToDict(spec)) ===
        JSON.stringify(specToDict({ ...base, maxSteps: spec.maxSteps }))
    );
  }

  /** Установленные скилы, которые может назвать динамический вызов. */
  skillNames(): string[] {
    return [...(this.opts.skillNames?.() ?? [])];
  }

  /** Строки `- name: description` для описания инструмента. */
  describe(): string {
    return Object.values(this.specs())
      .map((s) => `- ${s.name}: ${s.description}`)
      .join("\n");
  }

  private model(parent: Agent, spec: SubagentSpec): { provider: Provider; model: string } {
    if (this.opts.modelFor) return this.opts.modelFor(spec);
    const { roles } = parent;
    if (spec.model !== null && isRole(spec.model)) {
      return roles !== undefined
        ? roles.get(spec.model, parent.provider, parent.model)
        : { provider: parent.provider, model: parent.model };
    }
    if (spec.model) return { provider: parent.provider, model: spec.model };
    return roles !== undefined
      ? roles.get("fast", parent.provider, parent.model)
      : { provider: parent.provider, model: parent.model };
  }

  private skillBodies(spec: SubagentSpec): Array<[string, string]> {
    if (spec.skills.length === 0) return [];
    const loader = this.opts.skillLoader;
    if (loader === undefined) throw new Error("skills are not available in this host");
    return spec.skills.map((name) => [name, loader(name)]);
  }

  /**
   * Профиль продолжаемого субагента, проверенный по сегодняшним `[subagents]`; результат-ошибка,
   * если продолжать нельзя (Python `_restore`).
   */
  private restore(
    parent: Agent,
    resumed: SessionInfo,
    label: string,
  ): SubagentSpec | SubagentResult {
    if (String(resumed.meta.agent ?? "").startsWith(ASSIGNMENT_PREFIX)) {
      return subagentResult(label, false, "", "a one-time assignment cannot be resumed");
    }
    const stored = resumed.meta.spec;
    let spec: SubagentSpec;
    if (stored !== undefined && stored !== null && stored !== "" && stored !== false) {
      try {
        if (typeof stored !== "object" || Array.isArray(stored)) throw new TypeError("not a table");
        spec = specFromDict(stored as Record<string, unknown>);
      } catch {
        return subagentResult(label, false, "", "stored subagent assembly is unreadable");
      }
    } else {
      const agent = String(resumed.meta.agent ?? "");
      const found = Object.hasOwn(this.specs(), agent) ? this.specs()[agent] : undefined;
      if (found === undefined) {
        return subagentResult(
          agent || label,
          false,
          "",
          `subagent profile '${agent}' no longer exists; it cannot be resumed`,
        );
      }
      spec = found;
    }
    if (spec.name.startsWith(ASSIGNMENT_PREFIX)) {
      return subagentResult(label, false, "", "a one-time assignment cannot be resumed");
    }
    if (!resumed.meta.dynamic) return spec;
    // динамическая сборка подчиняется сегодняшним [subagents], а не тем, с которыми собиралась
    const refuse = (error: string) =>
      subagentResult(spec.name, false, "", error, { dynamic: true, spec });
    if (!this.dynamic.enabled) {
      return refuse(
        "dynamic subagents are disabled ([subagents] dynamic = false); " +
          "this subagent cannot be resumed",
      );
    }
    if (
      !this.dynamic.allowWrite &&
      spec.tools.some((t) => WRITE_TOOLS.includes(t) || mutating(parent, t))
    ) {
      return refuse(
        "this subagent can change files or run commands, but [subagents] allow_write " +
          "is now false; it cannot be resumed",
      );
    }
    if (spec.model && !isRole(spec.model) && !this.dynamic.models.includes(spec.model)) {
      return refuse(
        `model ${pyRepr(spec.model)} is no longer allowed ([subagents] models); ` +
          "this subagent cannot be resumed",
      );
    }
    return Object.freeze({ ...spec, maxSteps: Math.min(spec.maxSteps, this.dynamic.maxSteps) });
  }

  /** Запустить субагента `spec` (готовый профиль или имя) на `task`. */
  async run(
    parent: Agent,
    session: Session,
    spec: string | SubagentSpec,
    task: string,
    opts: SubagentRunOptions = {},
  ): Promise<SubagentResult> {
    return this.startForeground(parent, session, spec, task, opts).running;
  }

  /** Таймер отмены task и дочерний ход слушают один и тот же сигнал. */
  startForeground(
    parent: Agent,
    session: Session,
    spec: string | SubagentSpec,
    task: string,
    opts: SubagentRunOptions,
  ) {
    const options = { ...opts };
    const state = new RunState(this.opts.onActivity, options, task);
    state.scope = session.turnScope;
    return {
      signal: state.signal,
      running: this.execute(parent, session, spec, task, options, state),
    };
  }

  /** Внешняя очередь BackgroundTasks может отменить задачу, даже не вызвав её фабрику. */
  prepareBackground(
    parent: Agent,
    session: Session,
    spec: SubagentSpec,
    task: string,
    opts: SubagentRunOptions,
    cancel: () => void,
  ) {
    if (opts.assignment || opts.validateAssignment || spec.name.startsWith(ASSIGNMENT_PREFIX)) {
      return {
        start: async (_signal: AbortSignal) =>
          subagentResult(spec.name, false, "", "assignments require a foreground run"),
        settled: () => {},
      };
    }
    const state = new RunState(this.opts.onActivity, opts, task);
    state.scope = session.turnScope;
    let pending = true;
    state.signal.addEventListener("abort", cancel, { once: true });
    // Пока нет слота, только читаем профиль. Право на resume проверяем заново в runInner.
    if (this.opts.onActivity && opts.resume) {
      const info = session.log.info(opts.resume);
      if (info?.parentId === session.id && info.meta.kind === "subagent") {
        const restored = this.restore(parent, info, spec.name);
        if (!("ok" in restored)) state.queue(session.id, restored, Boolean(info.meta.dynamic));
      }
    } else {
      state.queue(session.id, spec, opts.dynamic ?? false);
    }
    return {
      start: (signal: AbortSignal) => {
        pending = false;
        state.signal.removeEventListener("abort", cancel);
        state.signal = AbortSignal.any([state.signal, signal]);
        return this.execute(parent, session, spec, task, opts, state);
      },
      settled: () => {
        if (pending) state.finish(cancelledBeforeStart(spec.name, spec, opts.dynamic ?? false));
      },
    };
  }

  private async execute(
    parent: Agent,
    session: Session,
    spec: string | SubagentSpec,
    task: string,
    opts: SubagentRunOptions,
    state: RunState,
  ): Promise<SubagentResult> {
    let result: SubagentResult | undefined;
    try {
      result = await this.runInner(parent, session, spec, task, opts, state);
      if (!opts.assignment) this.journal(parent, session, task, result);
      return result;
    } finally {
      // зарезервированный id освобождает только тот, кто его зарезервировал
      if (state.reserved) this.running.delete(state.reserved);
      // Сначала публикуем итог, затем передаём слот следующему в очереди.
      state.finish(result);
      if (state.acquired) this.slots.release();
      if (state.writerAcquired) this.writer.release();
    }
  }

  /** Записать запуск, который начался; журнал никогда не ломает запуск. */
  private journal(parent: Agent, session: Session, task: string, result: SubagentResult): void {
    const { onRecorded } = this.opts;
    if (!this.opts.journal || !result.sessionId || result.spec === null) return;
    const spec = result.spec;
    let record: RunRecord;
    try {
      const journal =
        typeof this.opts.journal === "function" ? this.opts.journal() : this.opts.journal;
      if (journal === null) return;
      record = journal.record({
        workdir: session.workdir,
        parentSession: session.id,
        childSession: result.sessionId,
        baseProfile: spec.name,
        dynamic: result.dynamic,
        spec: specToDict(spec),
        task,
        ok: result.ok,
        cancelled: result.cancelled,
        hitMaxSteps: result.hitMaxSteps,
        steps: result.steps,
        cost: result.cost,
        mutating: spec.tools.filter((t) => WRITE_TOOLS.includes(t) || mutating(parent, t)),
      });
    } catch (err) {
      console.warn(`luna: subagent journal write failed: ${errorText(err)}`);
      return;
    }
    if (onRecorded === undefined) return;
    try {
      onRecorded(record, session);
    } catch (err) {
      console.warn(`luna: on_recorded failed: ${errorText(err)}`);
    }
  }

  private repo(root: AbsPath): Promise<SubagentRepo> {
    let repo = this.repos.get(root);
    if (repo === undefined) {
      const stateDir = this.opts.stateDir;
      repo = this.opts.repoFor
        ? this.opts.repoFor(root)
        : SubagentRepo.open(root, stateDir === undefined ? {} : { stateDir });
      repo.catch(() => this.repos.delete(root));
      this.repos.set(root, repo);
    }
    return repo;
  }

  private async runInner(
    parent: Agent,
    session: Session,
    requested: string | SubagentSpec,
    task: string,
    opts: SubagentRunOptions,
    state: RunState,
  ): Promise<SubagentResult> {
    const { resume, assignment, validateAssignment } = opts;
    const { signal } = state;
    const label = typeof requested === "string" ? requested : requested.name;
    if (state.scope && !state.scope.allowed())
      return subagentResult(label, false, "", "access_changed");
    if (assignment) {
      if (
        typeof requested === "string" ||
        !label.startsWith(ASSIGNMENT_PREFIX) ||
        !label.slice(ASSIGNMENT_PREFIX.length).trim() ||
        requested.disabled ||
        resume != null ||
        opts.dynamic ||
        opts.background ||
        this.usedAssignments.has(assignment)
      ) {
        return subagentResult(label, false, "", "invalid one-time assignment");
      }
    } else if (label.startsWith(ASSIGNMENT_PREFIX) || validateAssignment) {
      return subagentResult(label, false, "", "a host assignment is required");
    }
    let dynamic = opts.dynamic ?? false;
    let resumed: SessionInfo | null = null;
    let spec: SubagentSpec;
    if (resume) {
      // сборку решает сохранённая сессия; spec вызова — лишь метка
      resumed = session.log.info(resume);
      if (resumed === null || resumed.parentId !== session.id || resumed.meta.kind !== "subagent") {
        return subagentResult(
          label,
          false,
          "",
          `no subagent session ${pyRepr(resume)} of this session to resume`,
        );
      }
      if (this.running.has(resume)) {
        return subagentResult(
          label,
          false,
          "",
          `subagent session ${pyRepr(resume)} is still running`,
        );
      }
      // резерв до первого await: параллельное продолжение той же сессии получит отказ
      this.running.add(resume);
      state.reserved = resume;
      const restored = this.restore(parent, resumed, label);
      if ("ok" in restored) return restored;
      spec = restored;
      dynamic = Boolean(resumed.meta.dynamic);
    } else if (typeof requested === "string") {
      const specs = this.specs();
      const found = Object.hasOwn(specs, requested) ? specs[requested] : undefined;
      if (found === undefined) {
        return subagentResult(
          requested,
          false,
          "",
          `unknown subagent; available: ${Object.keys(specs).join(", ")}`,
        );
      }
      spec = found;
    } else {
      // Набор инструментов, определяющий изоляцию, не должен меняться в очереди.
      spec = assignment
        ? makeSpec(requested.name, requested.description, requested.prompt, requested)
        : requested;
    }
    const name = spec.name;
    const denied = () =>
      subagentResult(name, false, "", "subagent is not allowed by the current profile");
    const permitted = () => {
      if (!assignment) return this.permitted(spec, dynamic);
      try {
        return validateAssignment?.() === true;
      } catch {
        return false;
      }
    };
    if (!permitted()) return denied();
    if (assignment) this.usedAssignments.add(assignment);
    state.queue(session.id, spec, dynamic);
    if (signal.aborted) return cancelledBeforeStart(name, spec, dynamic);
    let skillBodies: Array<[string, string]>;
    try {
      skillBodies = this.skillBodies(spec);
    } catch (err) {
      return subagentResult(name, false, "", errorText(err), { dynamic, spec });
    }
    let mode: string;
    if (resumed !== null) {
      // продолжение сохраняет изоляцию первого запуска, что бы ни сказал вызов
      const stored = resumed.meta.isolation;
      mode =
        typeof stored === "string" && stored ? stored : resumed.meta.branch ? "worktree" : "none";
    } else {
      const isolation = opts.isolation ?? "auto";
      if (!(ISOLATION as readonly string[]).includes(isolation)) {
        return subagentResult(name, false, "", `isolation must be one of ${ISOLATION_TEXT}`, {
          spec,
        });
      }
      mode = isolation !== "auto" ? isolation : spec.isolation;
    }
    const emit = opts.emit ?? (() => {});
    const { maxCost } = parent;
    if (maxCost !== undefined && session.cost() >= maxCost) return overBudget(name, maxCost, spec);
    // мутирующие инструменты профиля без `unsafe` выбрасываются в `drive`
    const { kept } = childTools(parent, spec);
    const writes = specWrites(spec) || kept.some((t) => mutating(parent, t));
    const useWorktree = mode === "worktree" || writes;
    if (mode === "none" && writes) {
      emit(notice("dim", `${name}: subagents that change files always run in a git worktree`));
    }
    // Порядок один для task, resume, фона и delegate. Ожидающий автор не занимает
    // общий слот, поэтому параллельные читатели могут продолжать работу.
    if (writes) {
      if (!(await this.writer.acquire(signal))) return cancelledBeforeStart(name, spec, dynamic);
      state.writerAcquired = true;
    }
    const root = parent.workspace.root;
    const resumedBranch =
      resumed !== null && typeof resumed.meta.branch === "string" ? resumed.meta.branch : null;
    const resumedBase =
      resumed !== null && typeof resumed.meta.base === "string" ? resumed.meta.base : null;
    let repo: SubagentRepo | null = null;
    if (useWorktree) {
      try {
        repo = await this.repo(root);
      } catch (err) {
        return worktreeFailed(name, err, spec, dynamic);
      }
      if (resumedBranch !== null && (await repo.branchTip(resumedBranch)) === null) {
        return subagentResult(
          name,
          false,
          "",
          `subagent session ${pyRepr(resume ?? "")} is older than 14 days; its changes were ` +
            "cleaned up and it cannot be resumed",
          { dynamic, spec },
        );
      }
    }
    if (!(await this.slots.acquire(signal))) return cancelledBeforeStart(name, spec, dynamic);
    state.acquired = true;
    if (!permitted()) return denied();
    if (signal.aborted) return cancelledBeforeStart(name, spec, dynamic);
    state.publish({ status: "running", startedAt: Date.now() });
    if (signal.aborted) return cancelledBeforeStart(name, spec, dynamic);
    // соседи, которые шли, пока этот ждал слота, могли потратить бюджет
    if (maxCost !== undefined && session.cost() >= maxCost) {
      return overBudget(name, maxCost, spec);
    }
    const subId = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
    const message = `luna subagent ${name}: ${pySlice(task, 0, 60)}`;
    let worktree: Worktree | null = null;
    let prevTip: string | null = null;
    // Даже при full у родителя поручение ограничено корнем проекта или своей копией.
    let workspace = assignment && !useWorktree ? new Workspace(root) : parent.workspace;
    let out: Outcome;
    this.activeSubIds.add(subId);
    try {
      if (repo !== null) {
        try {
          worktree = await repo.create(subId, {
            branch: resumedBranch,
            base: resumedBase,
            active: { subIds: new Set(this.activeSubIds), sessions: new Set(this.running) },
          });
          workspace = worktreeWorkspace(repo, worktree);
        } catch (err) {
          if (worktree !== null) await finishQuietly(repo, worktree, message);
          return worktreeFailed(name, err, spec, dynamic);
        }
        if (resumedBranch !== null && resumedBranch === worktree.branch) {
          // продолжение существующей ветки: новая работа начинается с этой вершины
          prevTip = await repo.branchTip(worktree.branch);
        }
      }
      // Создание рабочей копии тоже асинхронно: согласование могло потерять силу.
      if (assignment && repo && worktree && !permitted()) {
        await finishQuietly(repo, worktree, message);
        return denied();
      }
      if (signal?.aborted) {
        if (repo !== null && worktree !== null) await finishQuietly(repo, worktree, message);
        return cancelledBeforeStart(name, spec, dynamic);
      }
      try {
        const hooks = useWorktree
          ? parent.hooks.forWorktree(parent.workspace, workspace, kept, resumedBranch !== null)
          : parent.hooks;
        if (typeof hooks === "string") {
          if (repo && worktree) await finishQuietly(repo, worktree, message);
          return subagentResult(name, false, "", hooks, { dynamic, spec });
        }
        out = await this.drive(parent, session, spec, task, workspace, useWorktree, {
          hooks,
          emit,
          state,
          skillBodies,
          dynamic,
          resume: resume ?? null,
          assigned: !!assignment,
        });
      } catch (err) {
        // упал: сделанное всё равно коммитится, worktree убирается; ошибка уборки не прячет
        // исходную
        if (repo !== null && worktree !== null) await finishQuietly(repo, worktree, message);
        throw err;
      }
    } finally {
      this.activeSubIds.delete(subId);
    }
    let { ok, error } = out;
    const extra: Partial<SubagentResult> = {};
    if (repo !== null && worktree !== null) {
      let diffstat = "";
      let diff = "";
      try {
        ({ diffstat, diff } = await repo.finish(worktree, message));
      } catch (err) {
        if (!(err instanceof WorktreeCommitError)) throw err;
        ok = false;
        error = err.message;
      }
      if (diffstat) {
        extra.branch = worktree.branch;
        extra.base = worktree.base;
        extra.diffstat = diffstat;
        extra.gitProject = hasGit(root);
        session.log.setMeta(out.childId, { branch: worktree.branch, base: worktree.base });
        try {
          extra.patch = await this.writePatch(parent, out.childId, "patch", diff);
          if (prevTip !== null) {
            extra.prevTip = prevTip;
            const fresh = await repo.diff(prevTip, worktree.branch);
            extra.newPatch = await this.writePatch(parent, out.childId, "new.patch", fresh);
          }
        } catch (err) {
          ok = false;
          error =
            `could not write the patch file (${errorText(err)}); the changes are kept on ` +
            `branch ${worktree.branch} in Luna's subagent repository`;
        }
      }
    }
    return subagentResult(name, ok, out.text, error, {
      ...extra,
      sessionId: out.childId,
      steps: out.steps,
      cost: out.cost,
      hitMaxSteps: out.hitMaxSteps,
      cancelled: out.cancelled,
      dynamic,
      spec,
    });
  }

  /** `<root>/.luna/worktrees/<session>.<suffix>` через `writeProjectFileAsync`; путь от корня. */
  private async writePatch(
    parent: Agent,
    sessionId: string,
    suffix: "patch" | "new.patch",
    text: string,
  ): Promise<string> {
    if (!SESSION_ID_RE.test(sessionId)) {
      throw new Error(`invalid subagent session id: ${JSON.stringify(sessionId)}`);
    }
    return writeProjectFileAsync(
      parent.workspace,
      WORKTREE_DIR,
      `${sessionId}.${suffix}`,
      text,
      "replace",
    );
  }

  /** Довести дочерний ход до конца и сказать, что вышло (Python `_drive`). */
  private async drive(
    parent: Agent,
    session: Session,
    spec: SubagentSpec,
    task: string,
    workspace: Workspace,
    useWorktree: boolean,
    opts: {
      hooks: Agent["hooks"];
      emit: (event: TurnEvent) => void;
      state: RunState;
      skillBodies: Array<[string, string]>;
      dynamic: boolean;
      resume: string | null;
      assigned: boolean;
    },
  ): Promise<Outcome> {
    const { emit, state, resume } = opts;
    const { signal } = state;
    const name = spec.name;
    const { provider, model } = opts.assigned ? parent : this.model(parent, spec);
    const wanted = spec.tools.filter((t) => !CHILD_FORBIDDEN.has(t));
    const missing = wanted.filter((t) => !parent.toolMap.has(t));
    if (missing.length > 0) {
      emit(notice("warn", `${name}: tools not available here: ${missing.join(", ")}`));
    }
    const { kept: allowed, dropped } = childTools(parent, spec);
    const blockedTools = new Map<string, string>();
    const tools: Tool[] = [];
    for (const key of allowed) {
      const inherited = parent.tool(key);
      const tool =
        useWorktree && inherited && inherited === this.opts.parentRemember ? remember : inherited;
      // LSP отвечает по дереву родителя.
      if (!tool || (useWorktree && LSP_TOOL_NAMES.includes(key))) continue;
      // Подтверждение не меняет каталог MCP-сервера. Имя может совпасть со встроенным.
      if (
        useWorktree &&
        (tool.requiresApproval || (tool.mutating && !WORKTREE_WRITERS.has(tool)))
      ) {
        const reason = `Инструмент ${key} может изменить исходный проект и недоступен в отдельной рабочей копии.`;
        blockedTools.set(key, reason);
        emit(notice("warn", `${name}: ${reason}`));
        continue;
      }
      tools.push(tool);
    }
    for (const tool of dropped) {
      emit(
        notice(
          "warn",
          `${name}: ${tool} changes things; add unsafe = true to the profile to allow it`,
        ),
      );
    }
    const approver = parent.approver;
    const child = new Agent({
      provider,
      model,
      tools,
      blockedTools,
      system: buildSystemPrompt(childPrompt(spec, opts.skillBodies), {
        root: workspace.root,
        memory: [],
      }),
      policy: parent.policy.child(workspace),
      workspace,
      sandbox: parent.sandbox,
      hooks: opts.hooks,
      maxSteps: spec.maxSteps,
      maxCost: spec.maxCost ?? undefined,
      locks: parent.locks,
      modelOverrides: parent.modelOverrides,
      name,
      ...(approver ? { approver } : {}),
    });
    let childSession: Session;
    if (resume) {
      childSession = Session.open(session.log, resume);
    } else {
      childSession = Session.create(session.log, workspace.root, {
        title: `${name}: ${pySlice(task, 0, 60)}`,
        parentId: session.id,
        meta: {
          kind: "subagent",
          agent: name,
          dynamic: opts.dynamic,
          ...(opts.assigned ? {} : { spec: specToDict(spec) }),
          // изоляция, которая реально использовалась; продолжение её сохраняет
          isolation: useWorktree ? "worktree" : "none",
        },
      });
    }
    const childId = childSession.id;
    // Как и при resume, держим резерв до записи ветки и патча в execute.
    if (!resume) {
      this.running.add(childId);
      state.reserved = childId;
    }
    let ok = true;
    let error = "";
    let hitMaxSteps = false;
    const approvals = new Map<string, string>();
    let cancelled = false;
    let before = 0;
    let costBefore = 0;
    try {
      before = childSession.messages().length;
      costBefore = childSession.cost();
      session.adopt(childSession);
      state.attach(childSession);
      if (!resume) state.publish({ childId });
      const scope = state.scope;
      const input = {
        text: task,
        steering: state.steering,
        ...(scope
          ? {
              scope: {
                allowed: scope.allowed,
                ...(scope.localToolApprovals && { localToolApprovals: true as const }),
                appendSystem: scope.appendSystem,
                ...(scope.dispatch ? { dispatch: scope.dispatch } : {}),
                ...(scope.suspend ? { suspend: scope.suspend } : {}),
                tools: (base: ReadonlyMap<string, Tool>) => {
                  const filtered = scope.tools(base);
                  return new Map([...filtered].filter(([name]) => base.has(name)));
                },
              },
            }
          : {}),
      };
      for await (const event of child.run(childSession, input, signal)) {
        switch (event.event) {
          case "approval_needed":
            for (const request of event.value.action_requests)
              approvals.set(request.call_id, request.name);
            // префикс: родитель и дети нумеруют вызовы одинаково
            emit({
              ...event,
              value: {
                ...event.value,
                action_requests: event.value.action_requests.map((r) => ({
                  ...r,
                  call_id: `${childId}:${r.call_id}`,
                  description: `${name} › ${r.description}`.trimEnd(),
                })),
              },
            });
            break;
          case "tool_finished":
            approvals.delete(event.call_id);
            break;
          case "tool_started":
            state.action(event.name);
            approvals.delete(event.call_id);
            emit(notice("dim", `${name} › ${event.name} ${event.args_preview}`.trimEnd()));
            break;
          case "turn_done":
            hitMaxSteps = event.stop_reason === "max_steps";
            break;
          case "error": {
            ok = false;
            // render() идёт в историю и контекст родителя. Ответ модели может содержать ключи.
            const http = /\bHTTP [1-5]\d{2}\b/.exec(event.message)?.[0];
            error =
              event.kind === "budget" || event.kind === "isolation"
                ? event.message
                : (http ?? `model request failed (${event.kind})`);
            break;
          }
          case "cancelled":
            ok = false;
            error = "cancelled";
            cancelled = true;
            break;
          case "usage_delta":
            state.step();
            break;
          case "text_delta":
            state.text(event.text);
            break;
          case "turn_started":
          case "thinking_delta":
          case "todos":
          case "notice":
          case "compacted":
          case "background_done":
          case "reload_requested":
            break;
          default:
            assertNever(event, "turn event");
        }
      }
    } finally {
      session.release(childSession);
      // При отмене до старта инструмента цикл не выдаёт tool_finished для его запроса.
      if (cancelled || signal.aborted) {
        for (const [id, name] of approvals) {
          emit({
            event: "tool_finished",
            call_id: `${childId}:${id}`,
            name,
            ok: false,
            detail: "cancelled",
            duration: 0,
          });
        }
      }
    }
    const messages = childSession.messages().slice(before);
    const answers = messages.filter((m) => m.role === "assistant" && messageText(m));
    const last = answers.at(-1);
    return {
      ok,
      error,
      text: last === undefined ? "" : messageText(last),
      childId,
      steps: messages.filter((m) => m.role === "assistant").length,
      cost: childSession.cost() - costBefore,
      hitMaxSteps,
      cancelled,
    };
  }
}

function overBudget(name: string, maxCost: number, spec: SubagentSpec): SubagentResult {
  return subagentResult(
    name,
    false,
    "",
    `budget reached (max_cost=$${pyFormatG(maxCost)}); no new subagent was started`,
    { spec },
  );
}

/** Отменён до начала дочернего хода: ничего не запускалось, журнал не пишется. */
function cancelledBeforeStart(name: string, spec: SubagentSpec, dynamic: boolean): SubagentResult {
  return subagentResult(name, false, "", "cancelled", { cancelled: true, dynamic, spec });
}

function worktreeFailed(
  name: string,
  err: unknown,
  spec: SubagentSpec,
  dynamic: boolean,
): SubagentResult {
  return subagentResult(
    name,
    false,
    "",
    `${name} needs a git worktree to change files, but it could not be created: ${errorText(err)}`,
    { spec, dynamic },
  );
}

/** Уборка после сбоя или отмены: её ошибка не должна спрятать исходную. */
async function finishQuietly(repo: SubagentRepo, wt: Worktree, message: string): Promise<void> {
  try {
    await repo.finish(wt, message);
  } catch (err) {
    console.warn(`luna: could not finish the subagent worktree ${wt.path}: ${errorText(err)}`);
  }
}

/**
 * Workspace ребёнка в worktree. Граница проверяется по realpath внутри worktree: каталог
 * обязан раскрываться ровно в `<realpath(root)>/.luna/worktrees/<subId>` (подменённый ссылкой
 * `.luna` увёл бы ребёнка из проекта), а относительные ссылки внутри разрешаются от него.
 */
function worktreeWorkspace(repo: SubagentRepo, wt: Worktree): Workspace {
  const expected = join(realpathSync.native(repo.root), ...WORKTREE_DIR, wt.subId);
  const actual = realpathSync.native(wt.path);
  if (actual !== expected) {
    throw new Error(`the worktree ${wt.path} resolves outside the project (${actual})`);
  }
  return new Workspace(actual);
}

function hasGit(root: string): boolean {
  try {
    realpathSync.native(join(root, ".git"));
    return true;
  } catch {
    return false;
  }
}
