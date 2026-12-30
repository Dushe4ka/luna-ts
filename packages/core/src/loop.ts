import { createHash } from "node:crypto";
import { relative, sep } from "node:path";
import type { AnswerSources } from "@luna/protocol";
import {
  type ApprovalRequest,
  addUsage,
  assistantMessage,
  CanvasFormat,
  CanvasId,
  emptyUsage,
  type ImageBlock,
  type Material,
  type Message,
  messageText,
  resultText,
  type ToolCallBlock,
  type ToolResultBlock,
  type TurnAuthor,
  type TurnEvent,
  text as textBlock,
  toolCalls,
  toolResultsMessage,
  type Usage,
  userMessage,
} from "@luna/protocol";
import type { BackgroundTasks } from "./background.ts";
import { sourceDetails } from "./citations.ts";
import {
  type CompactionHost,
  Compactor,
  estimateTokens,
  fitToolResults,
  knownWindow,
} from "./compaction.ts";
import { LunaError, ProviderError, ToolError } from "./errors.ts";
import { Hooks } from "./hooks.ts";
import { type CatalogEntries, cost, lookup } from "./models/catalog.ts";
import type { PricingCache } from "./models/pricing-cache.ts";
import {
  type ApprovalDecision,
  decisionFromWire,
  decisionToWire,
  type Policy,
} from "./policy/policy.ts";
import { pyFormatG, pyLen, pyRepr, pySlice, pyStr, splitlines } from "./policy/pystr.ts";
import { MUTATING_FILE_TOOLS, UnsafeRule } from "./policy/rules.ts";
import { splitCommand } from "./policy/shellsplit.ts";
import { cleanProviderCitations, ProviderTextFilter } from "./provider-citations.ts";
import { StreamAccumulator } from "./providers/accumulator.ts";
import { readableError } from "./providers/retry.ts";
import type { ModelRequest, Provider, StopReason } from "./providers/types.ts";
import type { ModelRoles, Role } from "./roles.ts";
import { LocalSandbox, type Sandbox } from "./sandbox.ts";
import type { Session } from "./session.ts";
import { SourceLedger } from "./sources.ts";
import { cancelledResult } from "./store/context.ts";
import { askUser } from "./tools/ask-user.ts";
import {
  argsPreview,
  fail,
  newToolState,
  type Tool,
  type ToolOutput,
  type ToolState,
} from "./tools/base.ts";
import { Channel } from "./util/channel.ts";
import { PathLocks } from "./util/pathlocks.ts";
import { writeProjectFileAsync } from "./util/projectwrite.ts";
import { BEGIN_TURN, END_TURN, WITHDRAW } from "./util/turnctl.ts";
import type { Workspace } from "./workspace.ts";

/**
 * Спрашивает человека о вызове, которому политика ответила `ask`. `signal` отменяется вместе с
 * ходом: ответ после отмены уже не нужен.
 */
export type Approver = (request: ApprovalRequest, signal: AbortSignal) => Promise<ApprovalDecision>;

/** Отклоняет любой запрос (`luna run` без `--yes`). */
export const rejectAll: Approver = async (request) => ({
  type: "reject",
  message: `${request.name} needs approval; rerun with --yes to allow changes`,
});

/** Одобряет любой запрос (тесты). */
export const approveAll: Approver = async () => ({ type: "approve" });

export interface AgentOptions {
  /** Удалённый ход в общей сессии со своей историей и состоянием инструментов. */
  telegram?: boolean;
  sourceLinks?: boolean;
  author?: TurnAuthor;
  provider: Provider;
  model: string;
  /**
   * Системный промпт; функция вызывается один раз за ход (Python `system(session)` — на
   * каждый запрос), после {@link Agent.invalidateSystem} — ещё раз перед следующим шагом, и
   * для отдельных запросов вне хода.
   */
  system: string | ((session: Session) => string);
  /** Только в запросах, где доступен интерактивный ask_user. */
  questionPrompt?: string;
  tools: Tool[];
  /** Несовместимые с окружением инструменты. Даже вызов из старой истории останавливает ход. */
  blockedTools?: ReadonlyMap<string, string>;
  workspace: Workspace;
  policy: Policy;
  /**
   * Кто отвечает на `ask`. Нет — решение приходит через `session.decide` (событие
   * `approval_needed` уходит в поток); `luna run` и тесты передают `rejectAll`/`approveAll`.
   * На пути через `session.decide` генератор хода ждёт решения внутри себя, и
   * `gen.return()` это ожидание не прерывает (вызов `return` встанет в очередь за ним):
   * отменять такой ход нужно через `session.cancelTurn()` (или сигнал `run`).
   */
  approver?: Approver;
  maxSteps?: number;
  /** Где идут команды `execute`; по умолчанию `LocalSandbox` без секретов в окружении. */
  sandbox?: Sandbox;
  /** Хуки `session_start` / `pre_tool` / `post_tool` / `turn_end`. */
  hooks?: Hooks | undefined;
  maxTokens?: number | undefined;
  temperature?: number | undefined;
  reasoning?: "low" | "medium" | "high" | undefined;
  /** Бюджет сессии в USD: ход останавливается перед вызовом модели сверх него. */
  maxCost?: number | undefined;
  /** Длиннее (в символах) вывод инструмента обрезается; полный текст — в `.luna/tool-output`. */
  toolOutputBudget?: number | undefined;
  /** Модели по ролям: картинки — vision, режим плана — plan. */
  roles?: ModelRoles | undefined;
  /** Пользовательские записи каталога моделей (окно, цены, vision). */
  modelOverrides?: CatalogEntries | undefined;
  /** Провайдер явно поддерживает изображения для моделей вне каталога. */
  providerVision?: (provider: Provider) => boolean;
  /** Цены из кэша OpenRouter (`luna models update`): между overrides и `models.toml`. */
  priceCache?: PricingCache | null | undefined;
  /** Сводка старой истории перед вызовом модели, когда контекст заполняется. */
  compactor?: Compactor | undefined;
  /** Фоновые задачи хоста (`task(background=true)`, `task_status`, `task_cancel`). */
  background?: BackgroundTasks | undefined;
  /** Блокировки путей; субагент делит их с родителем. По умолчанию — свои. */
  locks?: PathLocks | undefined;
  /** Имя агента (субагент — имя профиля). */
  name?: string | undefined;
}

export interface TurnInput {
  /** false для клиентов без ввода, true для явного диалога в процессе. */
  interactive?: boolean;
  /** Представление возможностей только этого хода. Живые инструменты берём после подготовки плагинов. */
  scope?: {
    tools: (base: ReadonlyMap<string, Tool>) => ReadonlyMap<string, Tool>;
    appendSystem: string;
    allowed: () => boolean;
    /** Preserve ordinary project decisions only for unchanged tools in a local turn. */
    localToolApprovals?: true;
    /** A durable host owns receipts and decisions. Null suspends after checkpoint. */
    dispatch?: (calls: ToolCallBlock[], usage: Usage) => Promise<ToolResultBlock[] | null>;
    restored?: readonly Message[];
    suspend?: (error: unknown) => boolean;
  };
  /** Явный запуск через /background, независимо от последующего отключения клиента. */
  background?: boolean;
  /** Служебное поручение от локального таймера, вне реплик человека. */
  scheduled?: boolean;
  /** Синхронно подтвердить событие планировщика в транзакции turn_started. @internal */
  acceptEvent?: () => void;
  text: string;
  /** Принимать уточнения до последнего доступного шага, даже при ответе без инструментов. */
  steering?: { canSend: boolean; pending: boolean };
  images?: ImageBlock[];
  submission?: {
    sources?: SourceLedger;
    turnId: string;
    originalText: string;
    /** Подготовленное сообщение доступно только шагам этого хода. */
    transientModelMessage?: boolean;
    materials: readonly Material[];
    accept: () => void;
  };
}

/** Параметры хода, определяющие доступные инструменты и инструкции. */
export type TurnCapabilities = Pick<
  TurnInput,
  "interactive" | "scheduled" | "background" | "scope"
>;

/** Ответ на побочный вопрос `/btw` (Python `SideAnswer`). */
export interface SideAnswer {
  text: string;
  usage: Usage;
  cost: number | null;
  /** Картинки ушли модели без vision, и роль vision не помогла. */
  notice: string;
}

/** Ключ `session.state` с состоянием инструментов (прочитанные файлы, план). */
const TOOL_STATE = "tool_state";

const DEFAULT_MAX_STEPS = 50;
const DEFAULT_TOOL_OUTPUT_BUDGET = 30_000;
const ANSWER_TOO_LARGE =
  "Ответ не помещается в контекст модели. Сократите ответ или начните новый чат.";
/** Python `output[:20_000]` в payload `post_tool`. */
const POST_TOOL_OUTPUT = 20_000;
/** Каталог полных выводов относительно корня проекта, по компонентам. */
const OVERFLOW_PARTS = [".luna", "tool-output"] as const;
/** Python `_GRACE`: сколько хуки `post_tool` ещё ждутся после отмены хода. */
const POST_TOOL_GRACE_MS = 2_000;
const newId = () => crypto.randomUUID().replaceAll("-", "").slice(0, 12);

interface Pending {
  calls: ToolCallBlock[];
  results: Map<string, ToolResultBlock>;
  /** Завершение всех запущенных задач инструментов. */
  done: Promise<void>;
}

interface TurnState {
  turnId?: string;
  suspended?: boolean;
  terminated: boolean;
  /** `endTurn` журнала /undo уже вызван (или журнала нет). */
  journalEnded: boolean;
  /** Ответ модели, который сейчас стримится. */
  acc: StreamAccumulator | null;
  /** Вызовы инструментов, у которых ещё нет записи tool_results. */
  pending: Pending | null;
}

/** Итог подготовки одного вызова (Python `_Outcome`). */
type Outcome =
  | { kind: "run"; args: Record<string, unknown>; operationRevision?: string | undefined }
  | { kind: "refuse"; text: string }
  | { kind: "fatal"; text: string }
  | { kind: "stop" };

/** Ответ на запрос подтверждения; `null` — ход отменён во время ожидания. */
type Answer = { decision: ApprovalDecision } | { failed: string } | null;

const TERMINAL: ReadonlySet<string> = new Set(["turn_done", "error", "cancelled"]);
const STOP = Symbol("stop");

const collect = (p: Pending): ToolResultBlock[] =>
  p.calls.map((c) => p.results.get(c.id) ?? cancelledResult(c));

const hasUserAnswer = (messages: readonly Message[]) =>
  messages.some(
    (m) =>
      m.role === "tool" &&
      m.content.some((b) => b.type === "tool_result" && b.name === askUser.name && !b.is_error),
  );

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Python `type(exc).__name__`. */
const errorName = (err: unknown): string =>
  err instanceof Error ? err.name || "Error" : typeof err === "object" ? "object" : typeof err;

/** Python `text.splitlines()[0][:120]` (пустой текст — пустая строка). */
const firstLine = (output: { content: ToolOutput["content"] }): string => {
  const head = output.content[0];
  const text = head?.type === "text" ? head.text : "";
  return (splitlines(text)[0] ?? "").slice(0, 120);
};

/** Хуки запускаются до проверки аргументов инструментом. Наружу отдаём только метаданные холста. */
function hookArgs(tool: string, args: Record<string, unknown>): Record<string, unknown> {
  if (tool !== "canvas") return args;
  const { action, id, format, version, offset } = args;
  const metadata: Record<string, unknown> = {};
  if (action === "list" || action === "read" || action === "create" || action === "suggest") {
    metadata.action = action;
  }
  if (CanvasId.safeParse(id).success) metadata.id = id;
  if (CanvasFormat.safeParse(format).success) metadata.format = format;
  if (Number.isSafeInteger(version)) metadata.version = version;
  if (Number.isSafeInteger(offset)) metadata.offset = offset;
  return metadata;
}

/** Python `args.get("file_path") or args.get("path")`, только если это непустая строка. */
function pathArg(args: Record<string, unknown>): string | null {
  const raw = args.file_path || args.path;
  return typeof raw === "string" && raw !== "" ? raw : null;
}

const warn = (text: string): TurnEvent => ({ event: "notice", level: "warn", text });
const info = (text: string): TurnEvent => ({ event: "notice", level: "info", text });

/** Python `"".join(p.text for p in output.content if isinstance(p, Text))`. */
const outputText = (output: ToolOutput): string =>
  output.content.map((p) => (p.type === "text" ? p.text : "")).join("");

/**
 * Имя файла из id вызова: id приходит от модели и не должен стать путём. Если id пришлось
 * очистить, добавляется короткий хеш исходного id (`a.b` и `a/b` не сталкиваются).
 */
function overflowName(callId: string): string {
  const clean = callId.replace(/[^A-Za-z0-9_-]/g, "_");
  if (clean === callId && clean !== "") return clean;
  return `${clean}-${createHash("sha256").update(callId).digest("hex").slice(0, 8)}`;
}

/** Сигнал, который отменяется через `ms` после отмены `signal` (Python watchdog `_GRACE`). */
function withGrace(signal: AbortSignal, ms: number): { signal: AbortSignal; dispose(): void } {
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onAbort = () => {
    timer = setTimeout(() => ac.abort(signal.reason), ms);
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  return {
    signal: ac.signal,
    dispose() {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    },
  };
}

const journalWarning = (what: string, err: unknown): TurnEvent =>
  warn(`undo journal: ${what} failed (${errorText(err)}); /undo may not cover this turn`);

export class Agent implements CompactionHost {
  private readonly tools: Map<string, Tool>;
  /** Растёт с каждым {@link invalidateSystem}: ход пересобирает промпт, увидев новое значение. */
  private systemGeneration = 0;
  private readonly pathLocks: PathLocks;
  private readonly maxSteps: number;
  private readonly toolOutputBudget: number;
  readonly sandbox: Sandbox;
  readonly hooks: Hooks;

  constructor(private readonly opts: AgentOptions) {
    this.tools = new Map(opts.tools.map((t) => [t.name, t]));
    this.maxSteps = opts.maxSteps ?? DEFAULT_MAX_STEPS;
    this.toolOutputBudget = opts.toolOutputBudget ?? DEFAULT_TOOL_OUTPUT_BUDGET;
    this.sandbox = opts.sandbox ?? new LocalSandbox();
    this.hooks = opts.hooks ?? new Hooks();
    this.pathLocks = opts.locks ?? new PathLocks();
  }

  get provider(): Provider {
    return this.opts.provider;
  }

  get model(): string {
    return this.opts.model;
  }

  get modelOverrides(): CatalogEntries | undefined {
    return this.opts.modelOverrides;
  }

  /** Инструмент по имени или `undefined`. */
  tool(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  /** Инструменты агента по именам (живое представление: горячие MCP видны сразу). */
  get toolMap(): ReadonlyMap<string, Tool> {
    return this.tools;
  }

  /** Кто отвечает на `ask` без клиента (`luna run --no-server`); нет — `session.decide`. */
  get approver(): Approver | undefined {
    return this.opts.approver;
  }

  /** Бюджет сессии в USD. */
  get maxCost(): number | undefined {
    return this.opts.maxCost;
  }

  /** Фоновые задачи хоста; нет — `task(background=true)` недоступен. */
  get background(): BackgroundTasks | undefined {
    return this.opts.background;
  }

  /** Блокировки путей (общие с субагентами). */
  get locks(): PathLocks {
    return this.pathLocks;
  }

  /** Имя агента (у субагента — имя профиля). */
  get name(): string | undefined {
    return this.opts.name;
  }

  /** Имена инструментов агента по порядку. */
  get toolNames(): string[] {
    return [...this.tools.keys()];
  }

  get policy(): Policy {
    return this.opts.policy;
  }

  get workspace(): Workspace {
    return this.opts.workspace;
  }

  get roles(): ModelRoles | undefined {
    return this.opts.roles;
  }

  /** Компактор истории (`/compact`); нет — ручная компакция недоступна. */
  get compactor(): Compactor | undefined {
    // Сводка и восстановление после переполнения работают со всей локальной историей.
    return this.opts.telegram ? undefined : this.opts.compactor;
  }

  /**
   * Добавить инструменты (горячее подключение MCP). Видны со следующего запроса к модели,
   * в том числе внутри текущего хода; уже отправленный запрос и его вызовы не затрагиваются.
   * Имя занято (или повторяется в `tools`) — `LunaError`, не добавляется ничего.
   */
  addTools(tools: readonly Tool[]): void {
    const seen = new Set<string>();
    for (const tool of tools) {
      if (this.tools.has(tool.name) || seen.has(tool.name)) {
        throw new LunaError(`a tool named ${pyRepr(tool.name)} already exists`);
      }
      seen.add(tool.name);
    }
    for (const tool of tools) this.tools.set(tool.name, tool);
  }

  /**
   * Убрать инструменты по именам (неизвестные пропускаются). Со следующего шага их нет в
   * запросе; вызов убранного инструмента — обычная ошибка `unknown tool`.
   */
  removeTools(names: readonly string[]): void {
    for (const name of names) this.tools.delete(name);
  }

  /**
   * Следующий шаг каждого идущего хода (и следующий ход) пересоберёт системный промпт:
   * новый скил или заметка памяти видны модели сразу, а не со следующего хода.
   */
  invalidateSystem(): void {
    this.systemGeneration++;
  }

  /** Системный промпт для запроса в сессии `session` (Python `Agent.system_prompt`). */
  systemPrompt(session: Session): string {
    const { system } = this.opts;
    return typeof system === "function" ? system(session) : system;
  }

  /**
   * Ход. Если потребитель закрыл генератор раньше времени (обрыв клиента), журнал
   * всё равно доводится до согласованного состояния: частичный ответ, результаты
   * инструментов и ровно одна запись `cancelled`. Журнал /undo закрывается до последнего
   * события хода (потребитель может сразу вызвать /undo) и в любом случае — в `finally`.
   */
  async *run(session: Session, input: TurnInput, signal?: AbortSignal): AsyncGenerator<TurnEvent> {
    // второй ход в занятой сессии — `LunaError` до любой записи
    const cancel = session[BEGIN_TURN](input.scope);
    const ac = new AbortController();
    const onCancel = () => ac.abort();
    const onCaller = () => ac.abort(signal?.reason);
    cancel.addEventListener("abort", onCancel, { once: true });
    if (signal?.aborted) onCaller();
    else signal?.addEventListener("abort", onCaller, { once: true });
    const st: TurnState = { terminated: false, journalEnded: false, acc: null, pending: null };
    try {
      for await (const event of this.turn(session, input, ac.signal, st)) {
        if (TERMINAL.has(event.event)) {
          const failure = await this.endJournal(session, st);
          if (failure !== null) yield journalWarning("recording the end of the turn", failure);
        }
        yield event;
      }
    } finally {
      cancel.removeEventListener("abort", onCancel);
      signal?.removeEventListener("abort", onCaller);
      try {
        if (!st.suspended && !st.terminated && st.turnId !== undefined) {
          ac.abort();
          await this.abandon(session, st);
        }
        await this.endJournal(session, st); // закрытый генератор: заметку уже некому показать
      } finally {
        session[END_TURN]();
      }
    }
  }

  /** `undo.endTurn` один раз за ход; ошибка возвращается, а не бросается. */
  private async endJournal(session: Session, st: TurnState): Promise<unknown> {
    const undo = session.undoJournal;
    if (st.journalEnded || undo === null || st.turnId === undefined) return null;
    st.journalEnded = true;
    try {
      await undo.endTurn(st.turnId);
      return null;
    } catch (err) {
      return err ?? new Error("unknown error");
    }
  }

  private async abandon(session: Session, st: TurnState): Promise<void> {
    if (st.acc) this.recordPartial(session, st.acc);
    if (st.pending) {
      await st.pending.done;
      session.append("tool_results", { message: toolResultsMessage(collect(st.pending)) });
      st.pending = null;
    }
    this.cancelled(session, st.turnId, st);
  }

  /**
   * Побочный вопрос (`/btw`) по текущему контексту: без инструментов и без записи в журнал
   * (Python `side_question`).
   */
  async sideQuestion(
    session: Session,
    text: string,
    opts: { images?: ImageBlock[]; signal?: AbortSignal } = {},
  ): Promise<SideAnswer> {
    const { roles, modelOverrides } = this.opts;
    const images = opts.images ?? [];
    let provider = this.opts.provider;
    let model = this.opts.model;
    let role: Role | null = null;
    if (roles !== undefined) {
      ({ provider, model, role } = roles.forTurn(provider, model, {
        images: images.length > 0,
        plan: this.opts.policy.planning,
        ...(modelOverrides === undefined ? {} : { overrides: modelOverrides }),
      }));
    }
    const modelInfo = lookup(model, modelOverrides, this.opts.priceCache ?? null, provider.name);
    const notice =
      images.length > 0 && role !== "vision" && !modelInfo.vision
        ? `${model} may not accept images; set a vision model in [roles] if it fails`
        : "";
    const request = this.request(session, {
      model,
      messages: [...this.history(session), userMessage(text, images)],
      tools: new Map(),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    const acc = new StreamAccumulator(provider.name);
    for await (const event of provider.stream(request)) acc.feed(event);
    return {
      text: cleanProviderCitations(messageText(acc.message())),
      usage: acc.usage,
      cost: cost(acc.usage, modelInfo),
      notice,
    };
  }

  private turnModel(images: boolean) {
    const { provider, model, roles, modelOverrides } = this.opts;
    return (
      roles?.forTurn(provider, model, {
        images,
        plan: this.opts.policy.planning,
        ...(modelOverrides === undefined ? {} : { overrides: modelOverrides }),
      }) ?? { provider, model, role: null }
    );
  }

  /** Возможность принимать изображения у модели, выбранной для этого хода. */
  supportsTurnImages(): boolean {
    const { provider, model, role } = this.turnModel(true);
    return this.modelAcceptsImages(provider, model, role);
  }

  private modelAcceptsImages(provider: Provider, model: string, role: Role | null): boolean {
    return (
      role === "vision" ||
      this.opts.providerVision?.(provider) === true ||
      lookup(model, this.opts.modelOverrides, this.opts.priceCache ?? null, provider.name).vision
    );
  }

  private async *turn(
    session: Session,
    input: TurnInput,
    signal: AbortSignal,
    st: TurnState,
  ): AsyncGenerator<TurnEvent> {
    const { modelOverrides, maxCost, telegram } = this.opts;
    const { scope } = input;
    const active = () => {
      if (!signal.aborted && scope && !scope.allowed()) session.cancelTurn();
      return !signal.aborted;
    };
    if (scope && !active()) {
      st.terminated = true;
      yield { event: "cancelled" };
      return;
    }
    const undo = session.undoJournal;
    const first = !telegram && !session.hasUserMessages;
    const steering = telegram ? undefined : input.steering;
    let toolState: ToolState | undefined;
    const { submission } = input;
    const turnId = submission?.turnId ?? newId();
    const sources = submission?.sources ?? (this.opts.sourceLinks ? new SourceLedger() : undefined);
    const groups: (AnswerSources & { index: number })[] = [];
    let replyIndex = 0;
    const evidence = sources
      ? {
          initial: new Set(sources.entries().map(([id]) => id)),
          userText: input.text,
          calls: new Set<string>(),
          citedFiles: new Set<string>(),
        }
      : undefined;
    const started = {
      turn_id: turnId,
      ...(input.scheduled ? { scheduled: true } : {}),
      ...(this.opts.author ? { author: this.opts.author } : {}),
    };
    const record = {
      ...started,
      ...(sources && { sourceLinks: true }),
      ...(input.background && { background: true }),
    };
    const { acceptEvent } = input;
    if (acceptEvent) {
      signal.throwIfAborted();
      session.log.transaction(() => {
        session.append("turn_started", record);
        acceptEvent();
      });
    } else session.append("turn_started", record);
    // До фиксации старта нечего отменять или закрывать в журнале /undo.
    st.turnId = turnId;
    yield { event: "turn_started", ...started };
    if (undo !== null) {
      try {
        await undo.beginTurn(turnId);
      } catch (err) {
        yield journalWarning("starting the turn", err);
      }
    }
    const images = input.images ?? [];
    const user = userMessage(input.text, images);
    if (first && (!scope || active())) {
      const outcome = await this.hooks.run(
        "session_start",
        {
          session_id: session.id,
          workdir: session.workdir,
        },
        { signal },
      );
      for (const note of outcome.notices) yield info(note);
      if (outcome.context) user.content.push(textBlock(`\n\n${outcome.context}`));
    }
    if (evidence) evidence.userText = messageText(user);
    const { provider, model, role } = this.turnModel(images.length > 0);
    if (role)
      yield { event: "notice", level: "dim", text: `${role} model for this turn: ${model}` };
    const modelInfo = lookup(model, modelOverrides, this.opts.priceCache ?? null, provider.name);
    if (images.length > 0 && !this.modelAcceptsImages(provider, model, role)) {
      yield warn(`${model} may not accept images; set a vision model in [roles] if it fails`);
    }
    if (submission !== undefined) {
      if (!active()) {
        yield this.cancelled(session, turnId, st);
        return;
      }
      session.appendSubmission(
        userMessage(submission.originalText),
        user,
        submission.materials,
        submission.accept,
        submission.transientModelMessage,
      );
    } else {
      if (input.scheduled) {
        user.content.unshift(
          textBlock(
            "[Luna scheduler: the saved task is due NOW. Execute it once and send the actual result directly to the user. For a reminder, tell them now in their language. Do not ask when, reschedule, or start another timer. This is an automatic trigger, not a new user message.]\n",
          ),
        );
        session.append("scheduled_input", { content: user.content });
      } else {
        session.append("user", { message: user });
      }
    }
    for (const message of scope?.restored ?? []) {
      if (message.role === "assistant")
        session.append("assistant", { message, usage: emptyUsage() });
      else session.append("tool_results", { message });
    }
    // AGENTS.md, память и скилы читаются один раз за ход: шаги хода видят один промпт
    // (и кэш промпта провайдера не сбрасывается), следующий ход — уже изменения;
    // `invalidateSystem` посреди хода — пересборка перед следующим шагом
    let system = this.systemPrompt(session);
    let systemGeneration = this.systemGeneration;

    let total = emptyUsage();
    let steps = 0;
    let lastCanvasFailure: string | undefined;
    let canvasFailures = 0;
    // Автосводка может уйти другой модели. Ей нельзя отдавать даже первый шаг
    // текущего хода. Не меняем общую политику агента и ручного /compact.
    const compactor = this.compactor;
    let automatic = compactor;
    let recoveryBudget: number | undefined;
    let stopReason: StopReason | "max_steps" = "end";
    for (;;) {
      if (!active()) {
        yield this.cancelled(session, turnId, st);
        return;
      }
      // сообщения, поставленные в очередь во время шага, приходят на его границе
      if (steering) {
        steering.canSend = steps + 1 < this.maxSteps;
        steering.pending = false;
      }
      if (!telegram) {
        for (const queued of session.drainQueue()) {
          lastCanvasFailure = undefined;
          session.append("user", { message: userMessage(queued) });
        }
      }
      if (systemGeneration !== this.systemGeneration) {
        systemGeneration = this.systemGeneration;
        system = this.systemPrompt(session);
      }
      // контекст шага собирается один раз: его оценивает компакция и он же уходит модели
      const tools = this.turnTools(input);
      let request = this.request(session, {
        model,
        signal,
        system,
        tools,
        turn: input,
        messages: telegram ? session.turnMessages() : session.messages({ currentTurn: true }),
      });
      let hasAnswer = hasUserAnswer(request.messages);
      if (automatic !== undefined) {
        if (automatic.keepTurns < 1 && (sources || submission || images.length || hasAnswer))
          automatic = Object.assign(new Compactor(), automatic, { keepTurns: 1 });
        let compacted = false;
        for await (const event of automatic.maybeCompact(this, session, {
          window: modelInfo.contextWindow,
          provider,
          signal,
          request,
        })) {
          if (event.event === "compacted") compacted = true;
          yield event;
        }
        if (signal.aborted) {
          yield this.cancelled(session, turnId, st);
          return;
        }
        if (compacted) {
          request = { ...request, messages: session.messages({ currentTurn: true }) };
          hasAnswer = hasUserAnswer(request.messages);
        }
      }
      if (steps >= this.maxSteps) {
        yield {
          event: "notice",
          level: "warn",
          text: `stopped after max_steps=${this.maxSteps} model calls`,
        };
        stopReason = "max_steps";
        break;
      }
      if (maxCost !== undefined && session.cost() + (cost(total, modelInfo) ?? 0) >= maxCost) {
        const message = `budget reached: max_cost=$${pyFormatG(maxCost)}`;
        session.append("turn_error", { turn_id: turnId, message, kind: "budget" });
        st.terminated = true;
        yield { event: "error", message, kind: "budget" };
        return;
      }
      steps++;
      const acc = new StreamAccumulator(provider.name);
      const window =
        hasAnswer || evidence?.calls.size
          ? knownWindow(session, provider, model, modelInfo.contextWindow)
          : Infinity;
      const inputBudget = (req: ModelRequest) =>
        Math.min(window - Math.max(0, req.maxTokens ?? 0), recoveryBudget ?? Infinity);
      const budget = inputBudget(request);
      if (Number.isFinite(budget)) request = fitToolResults(request, budget);
      // fitToolResults может уменьшить резерв генерации, но не сам вопрос или ответ.
      if (hasAnswer && estimateTokens(request) > inputBudget(request)) {
        const error = { message: ANSWER_TOO_LARGE, kind: "context_length" } as const;
        session.append("turn_error", { turn_id: turnId, ...error });
        st.terminated = true;
        yield { event: "error", ...error };
        return;
      }
      // Повторяем только запрос шага, максимум один раз за весь ход, до первого события.
      for (;;) {
        if (scope && (automatic || recoveryBudget !== undefined) && !active()) {
          yield this.cancelled(session, turnId, st);
          return;
        }
        st.acc = acc;
        let started = false;
        try {
          const filter = new ProviderTextFilter();
          for await (const event of provider.stream(request)) {
            started = true;
            if (event.type === "text_delta") {
              const text = filter.push(event.text);
              if (text) {
                acc.feed({ type: "text_delta", text });
                yield { event: "text_delta", text };
              }
              continue;
            }
            acc.feed(event);
            if (event.type === "thinking_delta" && event.text)
              yield { event: "thinking_delta", text: event.text };
          }
          const tail = filter.finish();
          if (tail) {
            acc.feed({ type: "text_delta", text: tail });
            yield { event: "text_delta", text: tail };
          }
          break;
        } catch (err) {
          st.acc = null;
          if (!started && scope?.suspend?.(err)) {
            st.suspended = true;
            throw err;
          }
          this.recordPartial(session, acc);
          const error =
            err instanceof ProviderError ? err : new ProviderError(String(err), "unknown");
          if (
            !started &&
            !signal.aborted &&
            recoveryBudget === undefined &&
            error.kind === "context_length" &&
            compactor
          ) {
            const retry = yield* compactor.recover(this, session, provider, request, error.message);
            if (retry && !signal.aborted) {
              recoveryBudget = retry.budget;
              request = retry.request;
              continue;
            }
          }
          if (signal.aborted) {
            yield this.cancelled(session, turnId, st);
            return;
          }
          const message =
            hasAnswer && error.kind === "context_length"
              ? ANSWER_TOO_LARGE
              : readableError(error, provider.name);
          session.append("turn_error", { turn_id: turnId, message, kind: error.kind });
          st.terminated = true;
          yield { event: "error", message, kind: error.kind };
          return;
        }
      }
      st.acc = null;
      const message = acc.message();
      const body = messageText(message);
      const calls = toolCalls(message);
      const details = sources
        ? sourceDetails(body, sources, request.messages, evidence, calls.length === 0)
        : {};
      session.append("assistant", { message, usage: acc.usage, ...details });
      if (body) {
        const { sources: _refs, ...group } = details;
        if (Object.keys(group).length) groups.push({ index: replyIndex, ...group });
        replyIndex++;
      }
      if (calls.length > 0) st.pending = { calls, results: new Map(), done: Promise.resolve() };
      total = addUsage(total, acc.usage);
      // Привязки уже записаны в журнал. Клиент может открыть источник до turn_done.
      yield {
        event: "usage_delta",
        usage: acc.usage,
        ...(calls.length && details.citations?.length ? { citations: details.citations } : {}),
      };
      if (calls.length === 0) {
        if (scope && !active()) {
          yield this.cancelled(session, turnId, st);
          return;
        }
        stopReason = acc.stopReason;
        if (stopReason === "max_tokens")
          yield { event: "notice", level: "warn", text: "the answer was cut off at max_tokens" };
        const outcome = await this.hooks.run(
          "turn_end",
          { session_id: session.id, turn_id: turnId, text: messageText(message) },
          { signal },
        );
        for (const note of outcome.notices) yield info(note);
        if (signal.aborted) {
          yield this.cancelled(session, turnId, st);
          return;
        }
        if (outcome.block && outcome.message && steps < this.maxSteps) {
          session.append("user", { message: userMessage(outcome.message) });
          continue;
        }
        if (steering?.pending && steps < this.maxSteps) continue;
        break;
      }
      const pending = st.pending as Pending;
      toolState ??= telegram ? newToolState() : this.stateFor(session);
      let blocked: string | null = null;
      if (scope?.dispatch) {
        if (
          !active() ||
          calls.some((call) => !tools.has(call.name) || this.opts.blockedTools?.has(call.name))
        )
          throw new LunaError("tool_denied");
        const receipts = await scope.dispatch(calls, acc.usage);
        if (!receipts) {
          st.suspended = true;
          return;
        }
        if (receipts.length !== calls.length || receipts.some((r, i) => r.call_id !== calls[i]?.id))
          throw new LunaError("invalid tool receipts");
        for (const receipt of receipts) pending.results.set(receipt.call_id, receipt);
      } else
        blocked = yield* this.runTools(
          session,
          turnId,
          pending,
          signal,
          toolState,
          sources,
          tools,
          scope ? active : undefined,
        );
      const results = collect(pending);
      if (evidence) for (const r of results) evidence.calls.add(r.call_id);
      session.append("tool_results", { message: toolResultsMessage(results) });
      st.pending = null;
      if (signal.aborted) {
        yield this.cancelled(session, turnId, st);
        return;
      }
      if (blocked) {
        session.append("turn_error", { turn_id: turnId, message: blocked, kind: "isolation" });
        st.terminated = true;
        yield { event: "error", message: blocked, kind: "isolation" };
        return;
      }
      // Считаем неудачные шаги, а не число вызовов в параллельной пачке.
      // Смена документа, ошибки или чтение заново дают шанс исправить запрос.
      const first = calls[0];
      const failure =
        first?.name === "canvas" &&
        first.args.action === "suggest" &&
        calls.every(
          (call, i) =>
            call.name === "canvas" &&
            call.args.action === "suggest" &&
            call.args.id === first.args.id &&
            results[i]?.is_error,
        ) &&
        results[0]
          ? JSON.stringify([first.args.id, resultText(results[0])])
          : undefined;
      canvasFailures = failure && failure === lastCanvasFailure ? canvasFailures + 1 : 1;
      lastCanvasFailure = failure;
      if (canvasFailures >= 3 && !steering?.pending) {
        const text =
          "Три попытки предложить правку на холсте завершились одной ошибкой. Повторы остановлены. Откройте актуальную версию, выделите нужный фрагмент и повторите запрос.";
        session.append("assistant", {
          message: assistantMessage([textBlock(text)]),
          usage: emptyUsage(),
        });
        yield { event: "text_delta", text };
        break;
      }
    }
    const price = cost(total, modelInfo);
    session.append("turn_done", {
      turn_id: turnId,
      usage: total,
      cost: price,
      stop_reason: stopReason,
    });
    st.terminated = true;
    yield {
      event: "turn_done",
      ...(groups.length ? { sources: groups } : {}),
      usage: total,
      cost: price,
      stop_reason: stopReason,
      // клиенту — откуда цена модели этого хода (роль могла сменить модель)
      ...(modelInfo.priceSource === null ? {} : { price_source: modelInfo.priceSource }),
    };
  }

  private history(session: Session): Message[] {
    return this.opts.telegram ? [] : session.messages({ sourceLinks: !!this.opts.sourceLinks });
  }

  /** Одна фильтрация для бюджета вложений, схем модели и выполнения вызовов. */
  private turnTools(input: TurnCapabilities): ReadonlyMap<string, Tool> {
    const tools = input.scope?.tools(this.tools) ?? this.tools;
    const interactive =
      input.interactive !== false &&
      !input.scheduled &&
      !input.background &&
      !input.scope?.dispatch;
    if (!tools.has(askUser.name) || (interactive && tools.get(askUser.name) === askUser))
      return tools;
    const filtered = new Map(tools);
    filtered.delete(askUser.name);
    return filtered;
  }

  /** Запрос модели по текущему контексту сессии (Python `Agent.request`). */
  request(
    session: Session,
    opts: {
      model?: string;
      messages?: Message[];
      signal?: AbortSignal;
      system?: string;
      tools?: ReadonlyMap<string, Tool>;
      turn?: TurnCapabilities;
    } = {},
  ): ModelRequest {
    const { maxTokens, temperature, reasoning, questionPrompt } = this.opts;
    const tools = opts.tools ?? this.turnTools(opts.turn ?? {});
    const extra = opts.turn?.scope?.appendSystem;
    // Предварительный расчёт вложений и реальный ход должны видеть одну инструкцию.
    const question = tools.get(askUser.name) === askUser ? questionPrompt : undefined;
    return {
      model: opts.model || this.opts.model,
      system:
        (opts.system ?? this.systemPrompt(session)) +
        (extra ? `\n\n${extra}` : "") +
        (question ?? ""),
      messages: opts.messages ?? this.history(session),
      tools: [...tools.values()].map((t) => t.spec),
      maxTokens,
      temperature,
      reasoning,
      cache: true,
      signal: opts.signal ?? new AbortController().signal,
    };
  }

  private async *runTools(
    session: Session,
    turnId: string,
    pending: Pending,
    signal: AbortSignal,
    state: ToolState,
    sources: SourceLedger | undefined,
    tools: ReadonlyMap<string, Tool>,
    active?: () => boolean,
  ): AsyncGenerator<TurnEvent, string | null> {
    const { calls, results } = pending;
    // ID модели связывает tool_call и tool_result и может повторяться на каждом шаге.
    // Для UI и Session у вопроса один собственный ID от старта до завершения.
    const ids = new Map<ToolCallBlock, string>();
    for (const call of calls) {
      if (call.name === askUser.name) ids.set(call, `question:${crypto.randomUUID()}`);
      else if (call.id.startsWith("question:")) ids.set(call, `action:${crypto.randomUUID()}`);
    }
    const eventId = (call: ToolCallBlock) => ids.get(call) ?? call.id;
    const refuse = (call: ToolCallBlock, text: string): TurnEvent => {
      results.set(call.id, {
        type: "tool_result",
        call_id: call.id,
        content: [{ type: "text", text }],
        is_error: true,
        name: call.name,
      });
      return {
        event: "tool_finished",
        call_id: eventId(call),
        name: call.name,
        ok: false,
        detail: (splitlines(text)[0] ?? "").slice(0, 120),
        duration: 0,
      };
    };

    // До любых подтверждений и хуков: не выполнять часть несовместимой пачки.
    if (this.opts.blockedTools?.size && !signal.aborted) {
      for (const call of calls) {
        const reason = this.opts.blockedTools.get(call.name);
        if (!reason) continue;
        for (const item of calls) yield refuse(item, reason);
        return reason;
      }
    }
    // Ни второму вопросу, ни действию из той же пачки нельзя опередить ответ.
    if (calls.length > 1 && calls.some((call) => call.name === askUser.name)) {
      for (const call of calls) yield refuse(call, "Call ask_user alone, one question per step.");
      return null;
    }
    // решения по всей пачке собираются до запуска любого вызова
    const approved: Array<{
      operationRevision?: string | undefined;
      call: ToolCallBlock;
      tool: Tool;
      args: Record<string, unknown>;
    }> = [];
    for (const call of calls) {
      if (signal.aborted || active?.() === false) break;
      const tool = tools.get(call.name);
      if (!tool) {
        yield refuse(call, `unknown tool: ${call.name}`);
        continue;
      }
      if ("__invalid_json__" in call.args) {
        yield refuse(
          call,
          `the arguments for ${call.name} were not valid JSON; send a JSON object`,
        );
        continue;
      }
      let outcome: Outcome;
      try {
        outcome = yield* this.prepare(session, call, eventId(call), tool, signal, active);
      } catch (err) {
        const kind = err instanceof Error ? err.name : "Error";
        outcome = { kind: "refuse", text: `${call.name} failed: ${kind}: ${errorText(err)}` };
      }
      if (outcome.kind === "stop") break;
      if (outcome.kind === "fatal") {
        for (const item of calls) {
          if (!results.has(item.id)) yield refuse(item, outcome.text);
        }
        return outcome.text;
      }
      if (outcome.kind === "refuse") {
        yield refuse(call, outcome.text);
        continue;
      }
      approved.push({
        call,
        tool,
        args: outcome.args,
        operationRevision: outcome.operationRevision,
      });
    }
    // отмена во время подтверждения: из этой пачки не запускается ничего
    if (signal.aborted) approved.length = 0;

    const channel = new Channel<TurnEvent>();
    const tasks = approved.map(({ call, tool, args, operationRevision }) =>
      this.pathLocks.hold(this.lockKeys(tool, args), async () => {
        if (signal.aborted) return;
        const callId = eventId(call);
        const runId =
          call.name === "task" || call.name === "delegate" ? crypto.randomUUID() : undefined;
        channel.push({
          event: "tool_started",
          ...(runId ? { run_id: runId } : {}),
          call_id: callId,
          name: call.name,
          args: args as Extract<TurnEvent, { event: "tool_started" }>["args"],
          args_preview: argsPreview(args),
        });
        const started = performance.now();
        const push = (event: TurnEvent) => channel.push(event);
        let output = fail("cancelled by the user");
        try {
          try {
            // как Python `_invoke`: сбой журнала /undo — ошибка этого вызова, инструмент не идёт
            await this.noteJournal(session, turnId, tool, args);
            if (active?.() === false) return;
            output = await tool.invoke(
              {
                workspace: this.opts.workspace,
                signal,
                sessionId: session.id,
                callId,
                operationRevision,
                ...(runId ? { runId } : {}),
                state,
                sandbox: this.sandbox,
                emit: push,
                agent: this,
                session,
                sources,
                turnId,
              },
              args,
            );
          } catch (err) {
            // сломанный журнал или инструмент, нарушивший контракт «не бросает» (MCP и т. п.)
            output = fail(`${tool.name} failed: ${errorName(err)}: ${errorText(err)}`);
          }
          output = await this.postProcess(session, call, args, output, state, push, signal);
        } finally {
          // результат и tool_finished — при любом исходе
          results.set(call.id, {
            type: "tool_result",
            call_id: call.id,
            ...(runId ? { run_id: runId } : {}),
            content: output.content,
            is_error: output.isError,
            name: call.name,
          });
          channel.push({
            event: "tool_finished",
            call_id: callId,
            name: call.name,
            ok: !output.isError,
            detail: output.detail || firstLine(output),
            duration: (performance.now() - started) / 1000,
          });
        }
      }),
    );
    pending.done = Promise.allSettled(tasks).then(() => channel.close());
    yield* channel;
    return null;
  }

  /**
   * Политика, подтверждение и хуки `pre_tool` для одного вызова (порт Python `_prepare`).
   * Бросает при сбое политики или реестра хуков — вызывающий превращает это в
   * результат-ошибку.
   */
  private async *prepare(
    session: Session,
    call: ToolCallBlock,
    callId: string,
    tool: Tool,
    signal: AbortSignal,
    active?: () => boolean,
  ): AsyncGenerator<TurnEvent, Outcome> {
    const { policy } = this.opts;
    let args: Record<string, unknown> = { ...call.args };
    const verdict = policy.check(tool, args);
    if (verdict.action === "deny") return { kind: "refuse", text: verdict.message };
    const review = tool.reviewOperation
      ? await tool.reviewOperation(session, args, signal)
      : undefined;
    if (signal.aborted) return { kind: "refuse", text: "Действие отменено." };
    if (review && active?.() === false) return { kind: "stop" };
    if (review && (verdict.action !== "ask" || this.opts.approver === approveAll))
      return { kind: "refuse", text: "Требуется разовое подтверждение действия плагина." };
    if (verdict.action === "ask" && tool !== askUser) {
      if (review) verdict.request.description = review.description;
      const local = session.turnScope?.localToolApprovals && this.tools.get(call.name) === tool;
      const asked = yield* this.ask(
        session,
        call,
        args,
        { ...verdict.request, call_id: callId },
        signal,
        !!review || (!!active && !local),
        active,
      );
      if (asked.kind !== "run") return asked;
      if (active?.() === false) return { kind: "stop" };
      args = asked.args;
    }
    const pre = await this.hooks.run(
      "pre_tool",
      { session_id: session.id, tool: call.name, args: hookArgs(call.name, args) },
      { tool: call.name, signal },
    );
    for (const note of pre.notices) yield info(note);
    if (pre.fatal) return { kind: "fatal", text: pre.message };
    if (pre.block)
      return { kind: "refuse", text: pre.message || `blocked by a hook (${call.name})` };
    // Метаданные не заменяют одобренный вызов. В частности, read нельзя превратить в create.
    if (review) return { kind: "run", args, operationRevision: review.revision };
    if (tool === askUser || call.name === "canvas" || call.name === "apply_assignment")
      return { kind: "run", args };
    return { kind: "run", args: pre.args !== undefined ? { ...pre.args } : args };
  }

  /** Подтверждение вызова, которому политика ответила `ask`. */
  private async *ask(
    session: Session,
    call: ToolCallBlock,
    callArgs: Record<string, unknown>,
    request: ApprovalRequest,
    signal: AbortSignal,
    once: boolean,
    active?: () => boolean,
  ): AsyncGenerator<TurnEvent, Outcome> {
    const { policy, approver } = this.opts;
    let args = callArgs;
    // как Python: ожидание регистрируется до события, чтобы `decide` сразу после него нашёл вызов
    const expected = approver === undefined ? session.expectDecision(request.call_id) : null;
    yield { event: "approval_needed", value: { action_requests: [request] } };
    let answer: Answer;
    try {
      answer = await this.awaitDecision(
        expected !== null ? () => expected : () => (approver as Approver)(request, signal),
        signal,
      );
    } finally {
      if (expected !== null) session[WITHDRAW](request.call_id);
    }
    if (answer === null || active?.() === false) return { kind: "stop" };
    if ("failed" in answer) {
      const message = `approval failed: ${answer.failed}`;
      session.append("approval", {
        call_id: call.id,
        decision: decisionToWire({ type: "reject", message }),
      });
      return { kind: "refuse", text: `${message}; the call was not run` };
    }
    const { decision } = answer;
    session.append("approval", { call_id: call.id, decision: decisionToWire(decision) });

    // отказ никогда не сохраняет правило (в Python reject+always молча сохранял allow-правило)
    if (once && decision.type === "edit")
      return { kind: "refuse", text: "Изменённые параметры нужно подтвердить заново." };
    if (!this.opts.telegram && !once && decision.type !== "reject" && decision.always) {
      // эхо `suggested_rule` значит «всегда разрешать этот вызов»: сохранить каждое его
      // правило (по одному на программу составной команды)
      const toSave =
        decision.always === request.suggested_rule && request.suggested_rules?.length
          ? [...request.suggested_rules]
          : [decision.always];
      for (const rule of toSave) {
        try {
          policy.rememberAlways(rule);
        } catch (err) {
          yield err instanceof UnsafeRule
            ? warn(`rule not saved: ${err.message}`)
            : warn(
                `could not save the rule ${pyRepr(rule)} (${errorText(err)}); ` +
                  "it applies for this session only",
              );
        }
      }
      if (call.name === "execute") {
        const command = Object.hasOwn(args, "command") ? args.command : "";
        const parts = splitCommand(pyStr(command), { platform: policy.platform });
        if (parts !== null && parts.elevated.length > 0) {
          yield {
            event: "notice",
            level: "info",
            text:
              "команды с sudo/env-префиксом или такими переменными " +
              "всегда спрашиваются, даже с правилом «всегда»",
          };
        }
      }
    }
    if (decision.type === "reject") {
      const suffix = decision.message ? `: ${decision.message}` : "";
      return { kind: "refuse", text: `rejected by the user${suffix}` };
    }
    if (decision.type === "edit") args = { ...decision.args };
    return { kind: "run", args };
  }

  /** Ждёт решения или отмены хода (Python `_await_decision`); решение проверяется. */
  private async awaitDecision(
    ask: () => Promise<ApprovalDecision>,
    signal: AbortSignal,
  ): Promise<Answer> {
    if (signal.aborted) return null;
    let onAbort = () => {};
    const aborted = new Promise<typeof STOP>((resolve) => {
      onAbort = () => resolve(STOP);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const asked = Promise.resolve().then(ask);
    asked.catch(() => {}); // ответ после отмены никому не нужен
    try {
      const raw = await Promise.race([asked, aborted]);
      if (raw === STOP || signal.aborted) return null;
      return { decision: decisionFromWire(raw) };
    } catch (err) {
      if (signal.aborted) return null;
      return { failed: errorText(err) };
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  /**
   * После инструмента (Python `_post_process`): хуки `post_tool`, обрезка, учёт политики,
   * запись плана. Сбой хуков или учёта — уведомление, результат инструмента не теряется.
   */
  private async postProcess(
    session: Session,
    call: ToolCallBlock,
    args: Record<string, unknown>,
    output: ToolOutput,
    state: ToolState,
    push: (event: TurnEvent) => void,
    signal: AbortSignal,
  ): Promise<ToolOutput> {
    let out = output;
    const privateOutput =
      call.name === askUser.name ||
      call.name === "read_attachment" ||
      call.name === "search_documents" ||
      call.name === "canvas";
    // В detail ошибки canvas может оказаться текст запроса, например имя неизвестного поля.
    const summary = call.name === "canvas" && out.isError ? "" : out.detail;
    // после отмены хуки ждутся не дольше `_GRACE`: закрытие генератора ждёт всех вызовов
    const grace = withGrace(signal, POST_TOOL_GRACE_MS);
    try {
      const post = await this.hooks.run(
        "post_tool",
        {
          session_id: session.id,
          tool: call.name,
          args: hookArgs(call.name, args),
          ok: !out.isError,
          output:
            privateOutput ||
            (this.opts.sourceLinks && (call.name === "read_file" || call.name === "grep"))
              ? summary
              : pySlice(outputText(out), 0, POST_TOOL_OUTPUT),
        },
        { tool: call.name, signal: grace.signal },
      );
      for (const note of post.notices) push(info(note));
      if (post.context || post.block) {
        out = {
          content: [...out.content, textBlock(`\n\n${post.message || post.context}`)],
          isError: out.isError || post.block,
          detail: out.detail,
        };
      }
    } catch (err) {
      push(warn(`post_tool hooks for ${call.name} failed: ${errorText(err)}`));
    } finally {
      grace.dispose();
    }
    // Вложения и холсты ограничивают выдачу сами. Их содержимое остаётся в сессии.
    if (!privateOutput) out = await this.clip(out, call.id);
    try {
      this.opts.policy.after(call.name, args, !out.isError);
      if (!this.opts.telegram && call.name === "write_todos" && !out.isError) {
        session.append("todos", { todos: state.todos ?? [] });
      }
    } catch (err) {
      push(warn(`bookkeeping after ${call.name} failed: ${errorText(err)}`));
    }
    return out;
  }

  /**
   * Длинный вывод (Python `_clip`): голова и хвост, полный текст — в
   * `.luna/tool-output/<call_id>.txt`. Сбой записи не отменяет обрезку.
   */
  private async clip(output: ToolOutput, callId: string): Promise<ToolOutput> {
    const full = outputText(output);
    const length = pyLen(full);
    const budget = this.toolOutputBudget;
    if (length <= budget) return output;
    const name = `${overflowName(callId)}.txt`;
    let where: string;
    try {
      const rel = await this.saveOverflow(name, full);
      where = `full output saved to ${rel} — read it with read_file`;
    } catch (err) {
      where = `the full output could not be saved (${errorText(err)})`;
    }
    const half = Math.floor(budget / 2) - 200;
    const omitted = length - 2 * half;
    const clipped =
      `${pySlice(full, undefined, half)}\n\n… [${omitted} characters omitted; ${where}] …` +
      `\n\n${pySlice(full, -half)}`;
    const images = output.content.filter((p) => p.type === "image");
    return {
      content: [textBlock(clipped), ...images],
      isError: output.isError,
      detail: output.detail,
    };
  }

  /** Запись через `writeProjectFileAsync`: ссылки, FIFO и жёсткие ссылки не пропускаются. */
  private saveOverflow(name: string, text: string): Promise<string> {
    return writeProjectFileAsync(this.opts.workspace, OVERFLOW_PARTS, name, text, "replace");
  }

  /** Отметка в журнале /undo перед вызовом; ошибку журнала бросает вызывающему. */
  private async noteJournal(
    session: Session,
    turnId: string,
    tool: Tool,
    args: Record<string, unknown>,
  ): Promise<void> {
    const undo = session.undoJournal;
    if (undo === null) return;
    if (MUTATING_FILE_TOOLS.has(tool.name)) {
      const raw = pathArg(args);
      if (raw === null) return; // без строкового пути инструмент сам вернёт ошибку
      let rel: string | null;
      try {
        rel = this.targetRel(tool, raw);
      } catch {
        rel = null; // путь вне проекта или неверный: инструмент сам вернёт ошибку
      }
      if (rel !== null) await undo.beforeWrite(turnId, rel);
    } else if (tool.name === "execute" || tool.mutating) {
      // команда (или мутирующий инструмент расширения) может изменить любой файл
      await undo.noteCommand(turnId);
    }
  }

  /**
   * Путь относительно проекта, который тронет инструмент. `delete` удаляет сам симлинк, а не
   * его цель (`resolveEntry`, как инструмент delete), поэтому последний компонент не
   * раскрывается: `Workspace.rel` раскрыл бы ссылку. Путь вне проекта (уровень `full`) —
   * исключение, как у `Workspace.rel`: /undo охватывает только файлы проекта.
   */
  private targetRel(tool: Tool, raw: string): string {
    const { workspace } = this.opts;
    if (tool.name !== "delete") return workspace.rel(workspace.resolve(raw));
    const entry = workspace.resolveEntry(raw);
    if (!workspace.contains(entry)) {
      throw new ToolError(`outside the project: ${raw}`, "outside_workspace");
    }
    return relative(workspace.root, entry).split(sep).join("/") || ".";
  }

  private lockKeys(tool: Tool, args: Record<string, unknown>): string[] {
    const root = this.opts.workspace.root;
    if (tool.name === "execute") return [`${root}:shell`];
    if (!tool.mutating) return [];
    const raw = pathArg(args);
    if (raw === null) return [`${root}:*`];
    try {
      return [`${root}:${this.targetRel(tool, raw)}`];
    } catch (err) {
      if (err instanceof ToolError) return [`${root}:${raw}`];
      return [`${root}:*`];
    }
  }

  /** Состояние инструментов живёт в `session.state` (Python `state=session.state`). */
  private stateFor(session: Session): ToolState {
    let state = session.state.get(TOOL_STATE) as ToolState | undefined;
    if (!state) {
      state = newToolState();
      session.state.set(TOOL_STATE, state);
    }
    return state;
  }

  /** Уже показанный пользователю текст сохраняем; незавершённые tool calls — нет. */
  private recordPartial(session: Session, acc: StreamAccumulator): void {
    const kept = acc.message().content.filter((b) => b.type !== "tool_call");
    if (kept.some((b) => b.type === "text" && b.text)) {
      session.append("assistant", {
        message: { v: 1, role: "assistant", content: kept },
        usage: acc.usage,
      });
    }
  }

  private cancelled(session: Session, turnId: string | undefined, st: TurnState): TurnEvent {
    session.append("cancelled", { turn_id: turnId });
    st.terminated = true;
    return { event: "cancelled" };
  }
}
