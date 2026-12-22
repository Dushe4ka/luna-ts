/**
 * Инструменты `task`, `task_status`, `task_cancel` (порт `luna_core.tools.tasks`).
 *
 * Отличия от Python (Решения задачи 5 фазы 6b):
 * - схема и описание `task` — геттеры: новый профиль из `subagents.toml` виден в запросе
 *   следующего шага без пересборки агента;
 * - `task` не обрывает ожидание по отмене хода (как `jsonTool`): раннер сам соблюдает сигнал и
 *   доводит уборку worktree, и ход родителя закрывается уже после неё;
 * - потолок фоновых задач сессии `MAX_SESSION_BACKGROUND` (в очереди и в работе).
 */
import { pyRepr, pySlice, pyStr, strip } from "../policy/pystr.ts";
import { ROLES } from "../roles.ts";
import type { Session } from "../session.ts";
import { fail, failure, ok, type Tool, type ToolContext, type ToolOutput } from "../tools/base.ts";
import { jsonTool } from "../tools/json.ts";
import {
  DYNAMIC_FIELDS,
  type DynamicSettings,
  resolveSpec,
  SubagentRequestError,
} from "./dynamic.ts";
import type { SubagentRunner } from "./runner.ts";
import { ISOLATION, renderResult, type SubagentSpec } from "./spec.ts";

/** Сколько фоновых задач сессии может стоять в очереди и идти одновременно (R2). */
export const MAX_SESSION_BACKGROUND = 16;
/**
 * Сколько `task` ждёт раннер после отмены хода: обычно раннер сам быстро доводит уборку
 * worktree; ребёнок, проигнорировавший сигнал, дальше доходит в фоне (`settled(owner)` его ждёт).
 */
export const TASK_CANCEL_GRACE_MS = 30_000;

/** Ждать `work`; после отмены `signal` — не дольше `graceMs`, затем `null`. */
function withinGrace<T>(work: Promise<T>, signal: AbortSignal, graceMs: number): Promise<T | null> {
  return new Promise<T | null>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      timer = setTimeout(() => resolve(null), graceMs);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    });
  });
}

/** Превью сводки фоновой задачи в `task_status`. */
const STATUS_SUMMARY_CHARS = 1500;

/** Python `str(x)` для аргумента вызова: `None` — пустая строка через `or`. */
const argStr = (value: unknown): string =>
  value === undefined || value === null || value === false || value === "" || value === 0
    ? ""
    : String(value);

/** Схема `task` по текущим профилям (Python `schema`, порядок свойств — тот же). */
function taskSchema(runner: SubagentRunner): Record<string, unknown> {
  const names = Object.keys(runner.specs());
  const schema = {
    type: "object",
    properties: {
      description: {
        type: "string",
        description: "The complete task for the subagent, with all context it needs.",
      },
      subagent_type: {
        type: "string",
        enum: names,
        ...(!runner.restricted || names.includes("general-purpose")
          ? { default: "general-purpose" }
          : {}),
      },
      background: {
        type: "boolean",
        default: false,
        description: "Return at once; the result arrives later.",
      },
      isolation: {
        type: "string",
        enum: [...ISOLATION],
        default: "auto",
        description: "worktree: work on a separate git branch.",
      },
      prompt: {
        type: "string",
        description: "System prompt for this subagent; replaces the profile's.",
      },
      tools: {
        type: "array",
        items: { type: "string" },
        description:
          "Subset of YOUR tools to give it (MCP and LSP tools too). " +
          "Never task/manage_*/save_skill.",
      },
      skills: {
        type: "array",
        items: { type: "string" },
        description: "Installed skills whose instructions go into its prompt.",
      },
      model: { type: "string", description: "A model role or an allowed model id." },
      max_steps: { type: "integer", minimum: 1 },
      context: {
        type: "string",
        description: "Facts it needs (paths, decisions); added to its prompt.",
      },
      resume: {
        type: "string",
        description:
          "Session id from an earlier result: continue that subagent " +
          "with its original assembly and isolation; isolation and the other fields " +
          "are ignored (background still applies).",
      },
    },
    required: ["description"],
    additionalProperties: false,
  };
  if (runner.restricted) {
    const properties: Record<string, unknown> = schema.properties;
    for (const field of DYNAMIC_FIELDS) delete properties[field];
  }
  return schema;
}

function dynamicNote(settings: DynamicSettings): string {
  if (!settings.enabled) {
    return "Only subagent_type is available (dynamic subagents are disabled).";
  }
  const models = [...ROLES, ...settings.models].join(", ");
  const access = settings.allowWrite
    ? "Tools that change files or run commands are allowed."
    : "Assembled subagents are read-only: no tools that change files or run commands.";
  return (
    "You may assemble a subagent for the job: prompt, tools (a subset of yours), " +
    `skills, model (${models}), max_steps (<= ${settings.maxSteps}), context. ${access}`
  );
}

function taskDescription(runner: SubagentRunner): string {
  return (
    "Delegate a self-contained task to a subagent. " +
    "Several task calls in one message run in parallel.\n" +
    `Subagents:\n${runner.describe()}\n${dynamicNote(runner.dynamic)}`
  );
}

/** Python `_detail`: строка для интерфейса. */
function detail(spec: SubagentSpec, dynamic: boolean, okay: boolean): string {
  const status = okay ? "done" : "failed";
  if (!dynamic) return `${spec.name}: ${status}`;
  return `${spec.name} (dyn): ${status} · ${spec.tools.join(", ")} · ${spec.model || "fast"}`;
}

/** Фоновые задачи этой сессии, которые ещё ждут слота или идут. */
const liveInSession = (ctx: ToolContext, session: Session): number =>
  (ctx.agent?.background?.list(session.id) ?? []).filter(
    (i) => i.status === "queued" || i.status === "running",
  ).length;

/** Инструмент `task`, связанный с `runner`. */
export function taskTool(
  runner: SubagentRunner,
  opts: { cancelGraceMs?: number; addressed?: () => boolean } = {},
): Tool & { readonly runner: SubagentRunner } {
  const graceMs = opts.cancelGraceMs ?? TASK_CANCEL_GRACE_MS;
  const assemble = (
    parent: NonNullable<ToolContext["agent"]>,
    args: Record<string, unknown>,
  ): { spec: SubagentSpec; dynamic: boolean } => {
    const name = argStr(args.subagent_type) || "general-purpose";
    const specs = runner.specs();
    const base = Object.hasOwn(specs, name) ? specs[name] : undefined;
    if (base === undefined) {
      throw new SubagentRequestError(
        `unknown subagent_type ${pyRepr(name)}; available: ${Object.keys(specs).join(", ")}`,
      );
    }
    return resolveSpec(base, args, {
      parentTools: parent.toolMap,
      skills: runner.skillNames(),
      settings: runner.dynamic,
    });
  };

  const run = async (ctx: ToolContext, args: Record<string, unknown>): Promise<ToolOutput> => {
    const parent = ctx.agent;
    const session = ctx.session;
    if (parent === undefined || session === undefined) {
      return fail("subagents are not available in this host");
    }
    const description = strip(pyStr(args.description ?? ""));
    if (!description) return fail("description is required");
    const resume = argStr(args.resume) || null;
    let spec: SubagentSpec;
    let dynamic: boolean;
    try {
      if (resume) {
        // сборку раннер возьмёт из сохранённой сессии; этот spec лишь подписывает фоновую задачу
        const specs = runner.specs();
        const label = specs["general-purpose"] ?? Object.values(specs)[0];
        if (label === undefined) throw new SubagentRequestError("no subagent profiles are defined");
        spec = label;
        dynamic = false;
      } else {
        ({ spec, dynamic } = assemble(parent, args));
      }
    } catch (err) {
      if (err instanceof SubagentRequestError) return fail(err.message);
      throw err;
    }
    const isolation = argStr(args.isolation) || "auto";
    const identity = {
      callId: ctx.callId,
      ...(ctx.runId === undefined ? {} : { runId: ctx.runId }),
    };
    if (args.background) {
      const background = parent.background;
      if (background === undefined) return fail("background tasks are not enabled in this host");
      if (liveInSession(ctx, session) >= MAX_SESSION_BACKGROUND) {
        return fail(
          `too many background tasks in this session (${MAX_SESSION_BACKGROUND} queued or ` +
            "running); wait for some to finish (task_status) or cancel them (task_cancel), " +
            "then try again",
        );
      }
      const handle = background.start(
        `${spec.name}: ${pySlice(description, 0, 60)}`,
        async (signal) => {
          const result = await queued.start(signal);
          if (result.cancelled) background.cancel(handle);
          return { ...result, render: () => renderResult(result) };
        },
        { session, owner: parent },
      );
      // Фабрика выполняется асинхронно, после получения фонового слота.
      const queued = runner.prepareBackground(
        parent,
        session,
        spec,
        description,
        {
          ...identity,
          background: true,
          isolation,
          emit: (event) => session.notify(event),
          dynamic,
          resume,
        },
        () => {
          background.cancel(handle);
        },
      );
      void background.wait(handle).then(queued.settled);
      return ok(
        `started background task ${handle}; its result arrives in a later message. ` +
          "Check it with task_status.",
        `background ${handle}`,
      );
    }
    const { running, signal } = runner.startForeground(parent, session, spec, description, {
      ...identity,
      background: false,
      isolation,
      emit: ctx.emit,
      signal: ctx.signal,
      ...(ctx.turnId === undefined ? {} : { turnId: ctx.turnId }),
      dynamic,
      resume,
    });
    const result = await withinGrace(running, signal, graceMs);
    if (result === null) {
      // ребёнок не уложился в отсрочку: ход родителя закрывается, уборка доходит в фоне
      running.catch(() => {});
      parent.background?.linger(parent, running);
      return fail("task cancelled by the user");
    }
    return {
      content: [{ type: "text", text: renderResult(result) }],
      isError: !result.ok,
      detail: detail(result.spec ?? spec, result.dynamic, result.ok),
    };
  };

  return {
    name: "task",
    get description() {
      return taskDescription(runner);
    },
    mutating: false,
    get spec() {
      return { name: "task", description: taskDescription(runner), parameters: taskSchema(runner) };
    },
    runner,
    describe: (args) => argStr(args.description).split("\n")[0] ?? "",
    async invoke(ctx, args) {
      if (ctx.signal.aborted) return fail("task cancelled by the user");
      if (opts.addressed?.())
        return fail("Исполнитель уже выбран через @. Используйте delegate с указанным ключом.");
      try {
        // как Python `raw=True`: аргументы разбирает сам инструмент
        return await run(ctx, args);
      } catch (err) {
        return failure("task", err);
      }
    },
  };
}

/** `task_status`: фоновые задачи этой сессии и их итоги. */
export function taskStatusTool(): Tool {
  return jsonTool({
    name: "task_status",
    description: "Show background tasks and their results.",
    properties: { handle: { type: "string", description: "Empty for all tasks." } },
    mutating: false,
    describe: (args) => argStr(args.handle),
    async run(args, ctx) {
      const background = ctx.agent?.background;
      if (background === undefined) return fail("background tasks are not enabled in this host");
      const handle = argStr(args.handle);
      const found = handle ? [background.get(handle)] : background.list(ctx.sessionId);
      // общий хост ведёт много сессий: чужие задачи не показываются никогда
      const infos = found.filter((i) => i !== null && i.sessionId === ctx.sessionId);
      if (infos.length === 0) return ok(handle ? `no task ${handle}` : "no background tasks");
      const lines = infos.map(
        (i) =>
          `${i?.handle} · ${i?.label} · ${i?.status}` +
          (i?.summary ? `\n${pySlice(i.summary, 0, STATUS_SUMMARY_CHARS)}` : ""),
      );
      return ok(lines.join("\n\n"), `${infos.length} tasks`);
    },
  });
}

/** `task_cancel`: остановить фоновую задачу этой сессии. */
export function taskCancelTool(): Tool {
  return jsonTool({
    name: "task_cancel",
    description: "Cancel a running background task.",
    properties: { handle: { type: "string" } },
    required: ["handle"],
    mutating: false,
    describe: (args) => argStr(args.handle),
    async run(args, ctx) {
      const background = ctx.agent?.background;
      if (background === undefined) return fail("background tasks are not enabled in this host");
      const handle = typeof args.handle === "string" ? args.handle : argStr(args.handle);
      const info = background.get(handle);
      if (info !== null && info.sessionId === ctx.sessionId && background.cancel(handle)) {
        return ok(`cancelled ${handle}`);
      }
      return fail(`${handle} is not running`);
    },
  });
}
