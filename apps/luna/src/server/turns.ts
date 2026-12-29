/**
 * Маршруты хода: запуск в `AgentManager` и стриминг его событий (порт
 * `PY/luna/server/turns.py`).
 *
 * Каждый ход — стримящееся сообщение или фоновый запуск — стартует через
 * `AgentManager.start`. `POST /messages` только *подписывается* на этот запуск, поэтому
 * клиент, который отключился (TUI закрыли, сеть упала), просто отписывается: ход доходит до
 * конца, пишется в журнал, а его завершение выполняет `afterTurn`. Подтверждения — обычный
 * JSON-вызов (`POST /approve`); открытый поток продолжается.
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  type Agent,
  type AgentManager,
  argsPreview,
  askUser,
  cleanProviderCitations,
  decisionFromWire,
  EVENT_BUFFER,
  type EventRecord,
  type IndexedEvent,
  LunaError,
  MaterialStoreError,
  makeTitle,
  pySlice,
  pyTruthy,
  type RunInfo,
  type RunnableAgent,
  type Session,
  SourceLedger,
  sourceAccess,
  splitlines,
  strip,
  type TaskInfo,
  type Tool,
  type TurnInput,
} from "@luna/core";
import {
  AnswerSources,
  AutomationSuggestion,
  assistantMessage,
  emptyUsage,
  ImageBlock,
  type Material,
  type MaterialReading,
  MaterialSendFields,
  Message,
  messageText,
  outputDocumentPath,
  resultText,
  type ScheduledTask,
  TurnAuthor,
  type TurnEvent,
  text as textBlock,
  toolCalls,
  UserHistoryMessage,
  UserQuestion,
  userMessage,
} from "@luna/protocol";
import type { Context, Hono } from "hono";
import { type SSEStreamingApi, streamSSE } from "hono/streaming";
import { ATTACHMENT_TEXT_LIMIT } from "../agent.ts";
import { LunaConfigError } from "../config/credentials.ts";
import {
  AUTOMATION_PROMPT,
  automationChatGuide,
  automationTools,
} from "../extensions/automations.ts";
import { deliverNotices, openJournal } from "../extensions/autoprofiles.ts";
import { ScheduleDeliveryError, scheduleTool } from "../extensions/schedule.ts";
import { scheduleManagementTools } from "../extensions/schedule-management.ts";
import { attachmentBudget } from "../materials/passages.ts";
import { discardStaleSearchCursor } from "../materials/search.ts";
import { beforeTurn, FINAL, prepareTurn } from "../turn/engine.ts";
import type { ServerState } from "./app.ts";
import { channelAccess } from "./automation/suggestions.ts";
import { approvalCall, sessionEventSender } from "./channel-decisions.ts";
import { ocrContext } from "./ocr-input.ts";
import { personalKey, restorePersonal } from "./personal.ts";
import {
  type ChannelPlannerContext,
  localNotice,
  type PlannerResult,
  remoteSession,
  toTelegram,
} from "./planner-delivery.ts";
import { hasHistory } from "./profiles.ts";
import {
  attachmentContext,
  isChatSession,
  LIVE,
  relevel,
  runtimeFor,
  type SessionRuntime,
  trackRecipients,
} from "./runtime.ts";
import { jsonObject } from "./sessions.ts";
import { trustError } from "./trust.ts";

const MESSAGE_TYPES: ReadonlySet<string> = new Set(["user", "assistant", "tool_results"]);
/** Запись журнала, которую сервер пишет, когда запуск закончился без клиента. */
export const RUN_DONE = "run_done";
/** Уведомление истории о ходе, закончившемся отменой (тот же текст, что и вживую). */
export const CANCELLED_TEXT = "прервано";
/** Запись журнала об уведомлении Luna (автопрофили), выданном этой сессии. */
export const LUNA_NOTICE = "luna_notice";
/** Интервал keep-alive комментариев SSE, как у `sse_starlette` (15 с). */
export const PING_SECONDS = 15;

/**
 * Очередь потока, который не читает (клиент завис). Предел событий — не больше половины
 * буфера повтора `AgentManager` (см. {@link followerCap}): закрытый поток переподключается с
 * `after` без потерь, пока не опубликована ещё половина буфера.
 */
export const FOLLOWER_MAX_EVENTS = Math.floor(EVENT_BUFFER / 2);
/** То же в символах JSON событий (UTF-16 единицы `JSON.stringify(...).length`). */
export const FOLLOWER_MAX_CHARS = 32 * 1024 * 1024;

type NoticeLevel = "dim" | "info" | "ok" | "warn" | "error";

/**
 * Подменяемые зависимости хода (в Python — функции модулей, которые тесты подменяют через
 * `monkeypatch`).
 */
export interface TurnDeps {
  prepareTurn: typeof prepareTurn;
  beforeTurn: typeof beforeTurn;
  /**
   * Выдать накопленные уведомления Luna (Python `autoprofiles.deliver_notices`): каждое —
   * через `emit`. По умолчанию — очередь журнала сборок процесса (`openJournal(env)`).
   */
  deliverNotices: (emit: (level: NoticeLevel, text: string) => void) => void | Promise<void>;
  /** Интервал keep-alive комментариев SSE, мс. */
  pingMs: number;
  /**
   * Сколько событий может ждать в очереди одного потока, который не успевает читать; больше —
   * поток закрывается (клиент переподключается через `/events?after=`).
   */
  followerMaxEvents: number;
  /** То же в символах событий на проводе (длина JSON в UTF-16 единицах). */
  followerMaxChars: number;
}

export const defaultTurnDeps = (env: Record<string, string | undefined>): TurnDeps => ({
  prepareTurn,
  beforeTurn,
  deliverNotices: (emit) => {
    deliverNotices(openJournal(env), emit);
  },
  pingMs: PING_SECONDS * 1000,
  followerMaxEvents: FOLLOWER_MAX_EVENTS,
  followerMaxChars: FOLLOWER_MAX_CHARS,
});

/** Python `type(exc).__name__`. */
const errorName = (err: unknown): string =>
  err instanceof Error ? err.name || "Error" : typeof err === "object" ? "object" : typeof err;
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// -- запуск хода ------------------------------------------------------------------

/** Картинки из тела запроса или `null`, если поле не той формы. */
function bodyImages(raw: unknown): ImageBlock[] | null {
  if (!pyTruthy(raw)) return [];
  if (!Array.isArray(raw)) return null;
  const out: ImageBlock[] = [];
  for (const item of raw) {
    const parsed = ImageBlock.safeParse({ ...(item as object), type: "image" });
    if (typeof item !== "object" || item === null || !parsed.success) return null;
    out.push({ type: "image", media_type: parsed.data.media_type, data: parsed.data.data });
  }
  return out;
}

interface MaterialRequest {
  key: string;
  ids: string[];
  ocrIds: string[];
  readings: Readonly<Record<string, MaterialReading>>;
  fingerprint: string;
}

function materialRequest(
  body: Record<string, unknown>,
  images: ImageBlock[],
): MaterialRequest | Response | null {
  if (
    !(
      "material_ids" in body ||
      "client_message_id" in body ||
      "material_readings" in body ||
      "ocr_ids" in body
    )
  )
    return null;
  const parsed = MaterialSendFields.safeParse(body);
  if (!parsed.success || typeof body.content !== "string" || !parsed.data.client_message_id) {
    return Response.json({ error: "bad_request" }, { status: 400 });
  }
  const ids = (parsed.data.material_ids ?? []).map((id) => id.toLowerCase());
  const ocrIds = parsed.data.ocr_ids ?? [];
  if (!body.content.trim() && ids.length === 0 && images.length === 0 && !ocrIds.length) {
    return Response.json({ error: "bad_request" }, { status: 400 });
  }
  const readings = Object.fromEntries(
    Object.entries(parsed.data.material_readings ?? {}).map(([id, value]) => [
      id.toLowerCase(),
      value,
    ]),
  );
  // Порядок полей JSON не влияет на повтор. Без настроек байты отпечатка остаются прежними.
  const fields: unknown[] = [body.content, ids, images];
  if (Object.keys(readings).length) {
    fields.push(
      ids.map((id) => {
        const reading = readings[id];
        return reading ? [reading.encoding, reading.separator, reading.header] : null;
      }),
    );
  }
  if (ocrIds.length) fields.push({ ocrIds });
  if (body.literal_summary === true) fields.push("literal_summary");
  const fingerprint = createHash("sha256").update(JSON.stringify(fields)).digest("hex");
  return { key: parsed.data.client_message_id.toLowerCase(), ids, ocrIds, readings, fingerprint };
}

function materialError(err: unknown): Response | null {
  return err instanceof MaterialStoreError
    ? Response.json({ error: err.code }, { status: err.status })
    : null;
}

function submissionReplay(
  { materials }: ServerState,
  sessionId: string,
  request: MaterialRequest,
): Response | null {
  const previous = materials.getSubmission(sessionId, request.key);
  if (previous === null || previous.status === "interrupted") return null;
  // Повтор проверяет отпечаток. Вложения этого хода могут быть уже привязаны.
  materials.reserveSubmission(sessionId, request.key, request.fingerprint, request.ids);
  return Response.json({ error: "submission_exists", submission: previous }, { status: 409 });
}

type Started = { runtime: SessionRuntime; info: RunInfo; report?: { text: string } };
/** Итог подготовки и старта: запуск, ответ-отказ или строка ошибки подготовки. */
type Launched = Started | Response | string;

// runtime.lock допускает одну подготовку. Сигнал runtime.cancelPreparation()
// действует только до конца bundle(), здесь же ждём ещё вложения, beforeTurn и OCR.
const preparing = new WeakMap<SessionRuntime, AbortController>();

/** До manager.start ручная остановка и «Сейчас» прерывают одну и ту же подготовку. */
export function interruptPreparation(runtime: SessionRuntime): boolean {
  const preparation = preparing.get(runtime);
  if (!preparation || preparation.signal.aborted) return false;
  preparation.abort();
  runtime.cancelPreparation();
  return true;
}

interface ChannelTurn {
  state: ServerState;
  runtime: SessionRuntime;
  content: string;
  turnId: string;
  materialIds: string[];
  allowed: () => boolean;
  onEvent: (event: TurnEvent) => void;
  extraTools: Tool[];
  appendSystem: string;
  access: "ask" | "full" | "session";
  onAccept: () => void;
  threadId?: number | undefined;
  historyVersion?: string | undefined;
  readOnly?: boolean | undefined;
  personal?: boolean | undefined;
  plannerContext?: ChannelPlannerContext | undefined;
}

type ChannelLaunch = ChannelTurn & { personal: boolean; shared: boolean };
const channelRuns = new WeakSet<RunInfo>();

/** Изолированные запуски Telegram не используют бандл локальной сессии. */
export function usesSessionAgent(info: RunInfo): boolean {
  return !info.telegram || channelRuns.has(info);
}

const scheduleNames = new Set(["schedule_task", "list_schedules", "change_schedule"]);
const sendTools = new Set(["send_file", "send_text_file"]);
const readTools = new Set([
  "ls",
  "glob",
  "grep",
  "read_file",
  "read_attachment",
  "search_documents",
]);

/** Только на один ход. Фильтр применяется и к схемам модели, и к фактическим вызовам. */
function channelScope(channel: ChannelLaunch, agent: Agent): NonNullable<TurnInput["scope"]> {
  const { state, runtime, personal, shared, readOnly, historyVersion, threadId } = channel;
  const profile = runtime.binding()?.record.ref;
  const main = !profile || (profile.scope === "builtin" && profile.id === "main");
  const extra = new Map<string, Tool>();
  for (const tool of channel.extraTools) {
    if (agent.tool(tool.name) || scheduleNames.has(tool.name) || extra.has(tool.name))
      throw new LunaError("channel_tool_conflict");
    if (runtime.state.plan && (tool.mutating || tool.requiresApproval)) continue;
    if (personal && tool.name !== "send_text_file") continue;
    const sending = sendTools.has(tool.name);
    if (readOnly && !personal && !sending) continue;
    if (
      sending &&
      (!tool.reviewOperation || (tool.name === "send_file" && !agent.tool("read_file")))
    )
      continue;
    if (tool.name === "save_attachment") {
      if (
        !channel.materialIds.length ||
        !agent.tool("read_attachment") ||
        !agent.tool("write_file") ||
        !tool.mutating ||
        !tool.reviewOperation
      )
        continue;
    } else if (!main && !(agent.tool("publish_file") && sending)) continue;
    extra.set(
      tool.name,
      tool.mutating && !tool.reviewOperation ? { ...tool, requiresApproval: true } : tool,
    );
  }
  // Локальные замыкания планировщика не знают тему и версию разрешения на историю.
  // Без адресата не оставляем запасного пути к локальному расписанию.
  if (agent.tool("schedule_task") && !runtime.state.plan && (personal || !readOnly)) {
    try {
      const host = state.planner.telegram(
        state,
        runtime.session,
        shared,
        historyVersion ? { historyVersion } : undefined,
        threadId,
      );
      const management = scheduleManagementTools(host.scheduleManagement, agent.policy);
      for (const tool of [scheduleTool(host.scheduleTask), ...management.tools]) {
        if (agent.tool(tool.name)) extra.set(tool.name, tool);
      }
    } catch (err) {
      if (!(err instanceof ScheduleDeliveryError)) throw err;
    }
  }
  const ctx = channel.plannerContext;
  const grant = ctx && main && extra.has("schedule_task") ? channelAccess(ctx) : null;
  if (ctx && grant?.editable) {
    for (const tool of automationTools(
      { state, sessionId: runtime.id, allowed: channel.allowed, channel: ctx, grantKey: grant.key },
      runtime.session,
    ))
      extra.set(tool.name, tool);
  }
  return {
    allowed: channel.allowed,
    appendSystem:
      channel.appendSystem +
      (extra.has("inspect_automation")
        ? `${AUTOMATION_PROMPT} Use /automations for activation or manual run in Telegram.`
        : ""),
    tools(base) {
      const tools = new Map<string, Tool>();
      for (const [name, tool] of base) {
        if (scheduleNames.has(name)) continue;
        if (
          personal
            ? name !== "read_attachment" && name !== "canvas"
            : readOnly && !readTools.has(name)
        )
          continue;
        tools.set(name, tool);
      }
      for (const [name, tool] of extra) {
        if (!base.has(name) || scheduleNames.has(name)) tools.set(name, tool);
      }
      // Уточнение доступно и ведущим без файловых прав. Интерактивность проверяет ядро.
      tools.set(askUser.name, askUser);
      return tools;
    },
  };
}

/** Шлюз уже держит runtime.lock. Возвращаем запуск, не дожидаясь ответа или подтверждений. */
export async function startChannelTurn(options: ChannelTurn): Promise<RunInfo> {
  const { state, runtime, content, turnId, materialIds } = options;
  const id = runtime.id;
  const info = state.log.info(id);
  if (!info || !isChatSession(info) || state.runtimes.peek(id) !== runtime)
    throw new LunaError("session_unavailable");
  if (
    state.reviewing.has(runtime.workdir) ||
    state.runtimes.running(id) ||
    state.runtimes.finishing.has(id)
  )
    throw new LunaError("session_busy");
  const profile = runtime.binding()?.reviewId;
  const allowed = () => {
    try {
      return (
        options.allowed() &&
        !trustError(state.trustCheck, runtime.workdir) &&
        runtime.binding()?.reviewId === profile
      );
    } catch {
      return false;
    }
  };
  if (!allowed()) throw new LunaError("access_changed");
  const shared = !remoteSession(info);
  const personal = !!options.personal || runtime.workdir === personalKey(state.env);
  const source = info.meta.telegram as { binding: string; version: string } | undefined;
  const historyVersion =
    !shared && source
      ? (options.historyVersion ??
        state.channels.delivery.historyVersion?.({ id: source.binding, version: source.version }))
      : undefined;
  if (!shared && !historyVersion) throw new LunaError("history_unavailable");
  const ctx = options.plannerContext;
  if (
    ctx &&
    (ctx.state !== state ||
      ctx.sessionId !== id ||
      ctx.control !== options.access ||
      (options.threadId !== undefined && ctx.threadId !== options.threadId))
  )
    throw new LunaError("channel_context_changed");
  const channel = {
    ...options,
    shared,
    personal,
    historyVersion,
    allowed,
    threadId: options.threadId ?? ctx?.threadId,
  };
  // Ключи HTTP — UUID. У канала собственное пространство стабильных ключей bot:update.
  const body = { content, material_ids: materialIds, client_message_id: randomUUID() };
  const submission = materialRequest(body, []);
  if (!turnId || !submission || submission instanceof Response) throw new LunaError("bad_request");
  submission.key = `telegram:${turnId}`;
  const launched = await runtime.withChannelAccess(options.access, () =>
    launch(state, runtime, body, [], id, null, "message", submission, undefined, channel),
  );
  if (launched instanceof Response) {
    const { error } = (await launched.json()) as { error: string };
    throw new LunaError(error);
  }
  if (typeof launched === "string") throw new LunaError("channel_preparation_failed");
  return launched.info;
}

/**
 * Запуск хода: общая часть `/messages` и `/background`. Проверки запроса (доверие, тело,
 * папка сессии, занятость) идут сразу; их отказ — ответ-ошибка, поток ещё не открыт. Если
 * проверки прошли, блокировка сессии уже взята (синхронно с проверкой занятости), а
 * `launched` — подготовка и старт под ней: запуск, отказ или строка ошибки подготовки.
 * `follower` получает события сессии вне хода ещё до начала запуска.
 */
async function start(
  state: ServerState,
  body: Record<string, unknown>,
  sessionId: string,
  follower: Follower | null,
  origin: "message" | "background",
  scheduled?: ScheduledTask,
  queueGuard?: () => boolean,
  accept?: () => void,
): Promise<Response | { launched: Promise<Launched> }> {
  const error = trustError(state.trustCheck, body.workdir);
  if (error !== null) return error;
  const images = bodyImages(body.images);
  if (images === null) return Response.json({ error: "bad_request" }, { status: 400 });
  const submission = materialRequest(body, images);
  if (submission instanceof Response) return submission;
  if (submission?.ocrIds.length && (images.length || origin !== "message" || body.literal_summary))
    return Response.json({ error: "bad_request" }, { status: 400 });
  if (submission !== null && state.log.info(sessionId) === null) {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
  const workdir = typeof body.workdir === "string" ? body.workdir : ".";
  // Продолжение из уже открытого окна может прийти без нового GET /projects.
  if (!existsSync(workdir)) {
    const saved = state.log.info(sessionId);
    if (saved?.workdir === workdir && restorePersonal(state.env, saved.workdir)) {
      state.status.publish({ event: "projects_changed" });
    }
  }
  const runtime = await runtimeFor(state.runtimes, sessionId, workdir);
  if (runtime instanceof Response) return runtime;
  if ("expected_profile" in body) {
    try {
      if (body.expected_profile !== (runtime.binding()?.reviewId ?? null))
        return Response.json({ error: "profile_conflict" }, { status: 409 });
    } catch {
      return Response.json({ error: "profile_blocked" }, { status: 409 });
    }
  }
  if (
    "literal_summary" in body &&
    (body.literal_summary !== true ||
      typeof body.content !== "string" ||
      body.content.length > 8000 ||
      !body.content.trim() ||
      images.length ||
      submission?.ids.length ||
      origin !== "message" ||
      !submission)
  ) {
    return Response.json({ error: "bad_request" }, { status: 400 });
  }
  follower?.attach(runtime);
  if (
    state.reviewing.has(runtime.workdir) ||
    runtime.lock.locked ||
    (!queueGuard && !scheduled && state.messageQueue.hasPending(sessionId)) ||
    state.runtimes.running(sessionId)
  ) {
    if (submission !== null) {
      try {
        const replay = submissionReplay(state, sessionId, submission);
        if (replay !== null) return replay;
      } catch (err) {
        const response = materialError(err);
        if (response !== null) return response;
        throw err;
      }
    }
    return Response.json({ error: "session_busy" }, { status: 409 });
  }
  // свободная блокировка берётся синхронно, без уступки циклу событий: нет TOCTOU
  const launched = runtime.lock.run(() =>
    launch(
      state,
      runtime,
      body,
      images,
      sessionId,
      follower,
      origin,
      submission,
      scheduled,
      undefined,
      queueGuard,
      accept,
    ),
  );
  if (
    submission !== null ||
    typeof body.expected_profile === "string" ||
    (typeof body.content === "string" && body.content.startsWith("@"))
  ) {
    // Отказ при проверке профиля или вложений должен дойти до клиента до открытия SSE.
    const result = await launched;
    if (result instanceof Response) return result;
  }
  return { launched };
}

/** Check the same wire format before a pending message can interrupt a live turn. */
export function validatePending(
  state: ServerState,
  id: string,
  body: Record<string, unknown>,
): boolean {
  const images = bodyImages(body.images);
  if (!images || typeof body.content !== "string" || "literal_summary" in body) return false;
  const request = materialRequest(body, images);
  if (request instanceof Response) return false;
  if (request) {
    if (request.ocrIds.length && images.length) return false;
    if (request.ids.length) state.materials.resolveAttachments(id, request.ids);
    if (request.ocrIds.length) state.ocr.inputs(id, request.ocrIds);
  }
  return !!(body.content.trim() || images.length || request?.ids.length || request?.ocrIds.length);
}

export async function startQueued(
  state: ServerState,
  id: string,
  body: Record<string, unknown>,
  guard: () => boolean,
): Promise<boolean> {
  const checked = await start(state, body, id, null, "message", undefined, guard);
  if (checked instanceof Response) return false;
  const result = await checked.launched;
  return typeof result !== "string" && !(result instanceof Response);
}

/** Обычное сообщение автора чата. Нет запроса модели, подготовки MCP или чтения файлов. */
function deliverReminder(
  state: ServerState,
  runtime: SessionRuntime,
  task: ScheduledTask,
  body: string,
  accept?: () => void,
): Launched {
  const { session } = runtime;
  const turnId = randomUUID();
  const leader = task.origin === "telegram" ? null : runtime.binding()?.record;
  const author: TurnAuthor = leader
    ? { ref: leader.ref, name: leader.spec.name, avatar: leader.spec.avatar }
    : { ref: { scope: "builtin", id: "main" }, name: "Основной" };
  const label = makeTitle(task.title);
  const runner: RunnableAgent = {
    async *run(current, _input, signal): AsyncGenerator<TurnEvent> {
      signal?.throwIfAborted();
      if (
        !state.planner.canStart(state, runtime, task) ||
        trustError(state.trustCheck, runtime.workdir)
      ) {
        throw new LunaError("Запуск напоминания недоступен.");
      }
      const started = { turn_id: turnId, author };
      const done = { usage: emptyUsage(), cost: 0, stop_reason: "end_turn" };
      current.log.transaction(() => {
        accept?.();
        if (!current.title) current.log.setTitle(current.id, label);
        current.append("turn_started", { ...started, scheduled: true });
        current.append("assistant", {
          message: assistantMessage([textBlock(body)]),
          usage: done.usage,
        });
        current.append("turn_done", { turn_id: turnId, ...done });
      });
      yield { event: "turn_started", ...started };
      yield { event: "text_delta", text: body };
      yield { event: "turn_done", ...done };
    },
  };
  const info = state.manager.start(runner, session, "", {
    label,
    origin: "background",
    scheduled: "reminder",
    ...(task.origin === "telegram" ? { telegram: true } : {}),
    silent: !localNotice(task),
  });
  return { runtime, info };
}

/** Тот же путь, что у обычного фона, без возможности подделать признаки расписания в JSON. */
export async function runScheduled(
  state: ServerState,
  task: ScheduledTask,
  workdir: string,
  timeout: number,
  accept?: () => void,
): Promise<PlannerResult> {
  const id = task.sessionId;
  // Не строим локальный bundle даже при прямом вызове или старой записи без origin.
  const source = state.log.info(id);
  if (
    !source ||
    (task.kind !== "reminder" &&
      (task.origin === "telegram" || task.access === "telegram" || remoteSession(source)))
  )
    return { status: "skipped", detail: "Для задачи Telegram нужен ограниченный агент." };
  const active = state.manager.get(id);
  if (active && active.finished === null) await state.manager.wait(id);
  const checked = await start(
    state,
    { workdir, content: task.text },
    id,
    null,
    "background",
    task,
    undefined,
    accept,
  );
  const started = checked instanceof Response ? checked : await checked.launched;
  if (started instanceof Response) {
    if (started.status === 409)
      return { status: "skipped", detail: "Чат занят или изменились настройки профиля и доступа." };
    return { status: "error", detail: "Проверьте доступ к проекту и настройки чата." };
  }
  if (typeof started === "string")
    return {
      status: "error",
      detail: "Не удалось подготовить запуск. Проверьте настройки модели.",
    };
  const timer = setTimeout(() => {
    if (state.manager.get(id) === started.info) state.manager.cancel(id);
  }, timeout);
  try {
    await state.manager.wait(id);
    if (started.info.status === "done") {
      const text = task.kind === "reminder" ? task.text : started.report?.text;
      return { status: "ok", detail: "Ответ сохранён в чате.", ...(text ? { text } : {}) };
    }
    return {
      status: "error",
      detail:
        started.info.status === "cancelled"
          ? "Выполнение остановлено."
          : "Не удалось выполнить задачу. Подробности в чате.",
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Подготовить и стартовать ход под блокировкой сессии (см. {@link start}). */
async function launch(
  state: ServerState,
  runtime: SessionRuntime,
  body: Record<string, unknown>,
  images: ImageBlock[],
  sessionId: string,
  follower: Follower | null,
  origin: "message" | "background",
  submission: MaterialRequest | null,
  scheduled?: ScheduledTask,
  channel?: ChannelLaunch,
  queueGuard?: () => boolean,
  accept?: () => void,
): Promise<Launched> {
  const deps = state.turnDeps;
  const store = state.materials;
  const turnId = channel?.turnId ?? randomUUID();
  const sources = new SourceLedger();
  let materials: Material[] = [];
  let ocrBudget = 0;
  let ocrCaption: string | undefined;
  let ocrInputs: string[] = [];
  let reserved = false;
  const interrupt = () => {
    if (submission !== null && reserved)
      store.interruptSubmission(sessionId, submission.key, turnId);
  };
  let prepared: ReturnType<typeof prepareTurn>;
  let bundle: Awaited<ReturnType<SessionRuntime["bundle"]>>;
  let scope: TurnInput["scope"];
  let releasePlanner: (() => void) | undefined;
  const preparation = new AbortController();
  try {
    if (!("content" in body)) {
      throw Object.assign(new Error("'content'"), { name: "KeyError" });
    }
    if (typeof body.content !== "string") {
      throw new TypeError("content must be a string");
    }
    if (submission !== null) {
      const replay = submissionReplay(state, sessionId, submission);
      if (replay !== null) return replay;
      if (
        body.literal_summary === true &&
        (runtime.hasPendingContext || hasHistory(state, sessionId))
      )
        return Response.json({ error: "profile_conflict" }, { status: 409 });
      if (submission.ocrIds.length) {
        ocrInputs = state.ocr.inputs(sessionId, submission.ocrIds);
        // Выбор распознавания заменяет отправку скана даже при наличии его в черновике.
        submission.ids = submission.ids.filter((id) => !ocrInputs.includes(id));
      }
      materials = store.resolveAttachments(sessionId, submission.ids);
      for (const { id, mediaType } of materials) {
        if (
          submission.readings[id] &&
          mediaType !== "text/csv" &&
          mediaType !== "text/tab-separated-values"
        ) {
          throw new MaterialStoreError(400, "bad_request");
        }
      }
    }
    // неверный проектный конфиг — отказ хода (fail closed, как `luna run`), даже если агент
    // уже собран с прежним; уровень доступа из конфига закрепляется на этот ход
    if (scheduled && !state.planner.canStart(state, runtime, scheduled))
      return Response.json({ error: "schedule_conflict" }, { status: 409 });
    if (scheduled?.kind === "reminder")
      return deliverReminder(state, runtime, scheduled, scheduled.text, accept);
    preparing.set(runtime, preparation);
    runtime.beginTurn({ deferRecipients: true });
    if (runtime.extensionsPending && runtime.currentBundle) await runtime.rebuild();
    // имена `@name` — из живого каталога субагентов бандла (Python `subagent_summaries`)
    bundle = await runtime.bundle();
    preparation.signal.throwIfAborted();
    if (channel) {
      if (!channel.allowed()) throw new LunaError("access_changed");
      scope = channelScope(channel, bundle.agent);
    } else if (
      state.automations &&
      origin === "message" &&
      !scheduled &&
      !runtime.state.plan &&
      bundle.agent.tool("schedule_task")
    ) {
      const info = state.log.info(sessionId);
      const profile = runtime.binding()?.record.ref;
      if (
        info &&
        !remoteSession(info) &&
        (!profile || (profile.scope === "builtin" && profile.id === "main"))
      ) {
        const allowed = () =>
          !state.runtimes.deleting.has(sessionId) && !trustError(state.trustCheck, runtime.workdir);
        const cards = typeof body.automation_suggestions === "boolean" && !body.literal_summary;
        const extra = automationTools({ state, sessionId, allowed }, runtime.session, cards);
        scope = {
          allowed,
          appendSystem:
            AUTOMATION_PROMPT +
            (cards ? automationChatGuide(body.automation_suggestions === true) : ""),
          tools(base) {
            const tools = new Map(base);
            for (const tool of extra) if (!tools.has(tool.name)) tools.set(tool.name, tool);
            return tools;
          },
        };
      }
    }
    let content = body.content;
    // Не раскрывать @путь, закреплённые файлы и диагностику в ходе без доступа к диску.
    // Имена файлов и заголовки из событий не могут сами раскрыть @файл или выбрать профиль.
    const literal =
      scheduled?.rule.type === "event" ||
      body.literal_summary === true ||
      (channel && (channel.personal || !bundle.agent.tool("read_file")));
    if (bundle.assignments) {
      try {
        const delegated = bundle.assignments.prepare(
          literal ? "" : content,
          bundle.subagents.names(),
        );
        if (!literal) content = delegated;
      } catch {
        return Response.json({ error: "profile_blocked" }, { status: 409 });
      }
    } else if (!literal && /^@\[[^\n]*\]\(luna-agent:/.test(content)) {
      return Response.json({ error: "profile_blocked" }, { status: 409 });
    }
    const { agent: host } = bundle;
    let current: ReturnType<typeof sourceAccess>;
    prepared = literal
      ? { text: body.content, images: [], titleLine: body.content }
      : bundle.assignments?.addressed()
        ? { text: content, images: [], titleLine: content.slice(content.indexOf("\n") + 1) }
        : deps.prepareTurn(runtime.state, content, {
            workdir: runtime.workdir,
            subagentNames: bundle.subagents.names(),
            canRead(file_path) {
              const read = host.tool("read_file");
              current ??= sourceAccess(host.workspace);
              return (
                !!read &&
                (!current || current("read_file", file_path)) &&
                host.policy.check(read, { file_path }).action === "allow"
              );
            },
          });
    if (submission !== null) {
      if (
        submission.ocrIds.length &&
        (bundle.assignments?.addressed() ||
          prepared.images.length ||
          materials.some((item) => item.mediaType.startsWith("image/")))
      )
        return Response.json({ error: "bad_request" }, { status: 400 });
      if (
        (materials.some((item) => item.mediaType.startsWith("image/")) ||
          images.length > 0 ||
          prepared.images.length > 0) &&
        !bundle.agent.supportsTurnImages()
      )
        return Response.json({ error: "vision_required" }, { status: 422 });
      const reservation = store.reserveSubmission(
        sessionId,
        submission.key,
        submission.fingerprint,
        submission.ids,
        turnId,
      );
      if (!reservation.created) {
        return Response.json(
          { error: "submission_exists", submission: reservation.submission },
          { status: 409 },
        );
      }
      reserved = true;
      const limit =
        submission.ocrIds.length || materials.some((item) => !item.mediaType.startsWith("image/"))
          ? attachmentBudget(
              bundle.agent,
              runtime.session,
              userMessage(prepared.text, [
                ...prepared.images,
                ...images,
                ...materials
                  .filter((item) => item.mediaType.startsWith("image/"))
                  .map(
                    (item): ImageBlock => ({ type: "image", media_type: item.mediaType, data: "" }),
                  ),
              ]),
              {
                interactive: body.interactive !== false,
                background: origin === "background",
                scheduled: !!scheduled,
                ...(scope && { scope }),
              },
            )
          : undefined;
      const budget = Math.min(limit ?? ATTACHMENT_TEXT_LIMIT, ATTACHMENT_TEXT_LIMIT);
      const attachments = await attachmentContext(
        store,
        sessionId,
        materials,
        submission.readings,
        {
          sources,
          turnId,
          limit: submission.ocrIds.length ? Math.floor(budget / 2) : limit,
        },
      ).catch((err: unknown) => {
        if (err instanceof MaterialStoreError && err.status === 413) throw err;
        throw new MaterialStoreError(500, "material_read_failed");
      });
      preparation.signal.throwIfAborted();
      prepared.text += attachments.text;
      if (submission.ocrIds.length) ocrBudget = budget - [...attachments.text].length;
      images.push(...attachments.images);
    }
    if (channel && materials.length && !channel.allowed()) throw new LunaError("access_changed");
    await deps.beforeTurn(runtime.state);
    preparation.signal.throwIfAborted();
    if (submission?.ocrIds.length) {
      const pages = await state.ocr.evidence(state, sessionId, submission.ocrIds);
      preparation.signal.throwIfAborted();
      prepared.text += ocrContext(pages, sessionId, turnId, sources, ocrBudget);
      if (!body.content.trim()) {
        const names = new Set(pages.map((page) => page.displayName));
        ocrCaption = `Распознано · ${[...names].join(", ")}`;
      }
    }
  } catch (err) {
    interrupt();
    if (preparation.signal.aborted) return Response.json({ error: "cancelled" }, { status: 409 });
    if (channel && err instanceof LunaError) throw err;
    const response = materialError(err);
    if (response !== null) return response;
    if (typeof body.expected_profile === "string" && err instanceof LunaConfigError)
      return Response.json({ error: "profile_blocked" }, { status: 409 });
    // сообщается пользователю, ход не начат
    console.error(`could not prepare a turn for ${sessionId}: ${errorName(err)}`);
    return `Не удалось подготовить ход: ${errorName(err)}: ${errorText(err)}`;
  } finally {
    // Дальше до manager.start нет await. После старта отменой владеет менеджер.
    preparing.delete(runtime);
  }
  try {
    if (channel && !channel.allowed()) throw new LunaError("access_changed");
    runtime.reloadAfterTurn = pyTruthy(body.reload_after);
    runtime.reloadRequested = false;
    const titleLine =
      submission !== null && !String(body.content).trim()
        ? (materials[0]?.displayName ?? ocrCaption ?? prepared.titleLine)
        : prepared.titleLine;
    const label = makeTitle(scheduled?.title ?? titleLine);
    if (!runtime.session.title) state.log.setTitle(sessionId, label);
    // Уведомления стримящего запуска; фон оставляет их следующему видимому ходу.
    const report =
      scheduled && (toTelegram(scheduled.delivery) || scheduled.delivery === "journal")
        ? { text: "" }
        : undefined;
    const agent = new WithNotices(
      bundle.agent,
      origin === "message" && !channel ? deps : null,
      report,
    );
    const submitted =
      submission === null
        ? scope
          ? ({
              run(session, input, signal) {
                return agent.run(session, { ...input, scope }, signal);
              },
            } satisfies RunnableAgent)
          : agent
        : ({
            run(session, input, signal) {
              if (channel && !channel.allowed()) throw new LunaError("access_changed");
              return agent.run(
                session,
                {
                  ...input,
                  ...(scope && { scope }),
                  submission: {
                    turnId,
                    sources,
                    originalText: ocrCaption ?? (body.content as string),
                    transientModelMessage: submission.ocrIds.length > 0,
                    materials: materials.map((item) => {
                      const reading = submission.readings[item.id];
                      return reading ? { ...item, reading } : item;
                    }),
                    accept: () => {
                      store.acceptSubmission(
                        sessionId,
                        submission.key,
                        turnId,
                        submission.readings,
                        ocrInputs,
                      );
                      channel?.onAccept();
                    },
                  },
                },
                signal,
              );
            },
          } satisfies RunnableAgent);
    if (
      scheduled &&
      (!state.planner.canStart(state, runtime, scheduled) ||
        trustError(state.trustCheck, runtime.workdir) ||
        runtime.turnAccess() !== scheduled.access)
    )
      return Response.json({ error: "schedule_conflict" }, { status: 409 });
    if (queueGuard && !queueGuard()) throw new LunaError("queue_changed");
    if (channel?.plannerContext && !runtime.state.plan && (channel.personal || !channel.readOnly))
      releasePlanner = state.planner.channelTurn(channel.plannerContext);
    // В очереди менеджера ход ещё может быть отменён без вызова агента.
    const runnable: RunnableAgent = accept
      ? {
          run(session, input, signal) {
            signal?.throwIfAborted();
            return submitted.run(session, { ...input, acceptEvent: accept }, signal);
          },
        }
      : submitted;
    const info = state.manager.start(runnable, runtime.session, prepared.text, {
      interactive: body.interactive !== false,
      images: [...prepared.images, ...images],
      label,
      origin,
      ...(channel && { telegram: true, silent: true }),
      ...(scheduled ? { scheduled: "agent" } : {}),
      ...(scheduled && !localNotice(scheduled) ? { silent: true } : {}),
    });
    if (channel) channelRuns.add(info);
    if (submission !== null) {
      const unsubscribe = channel && state.manager.subscribe(sessionId, channel.onEvent);
      // wait покрывает и отмену в очереди, когда Agent.run ещё не был вызван.
      void state.manager
        .wait(sessionId)
        .finally(() => {
          releasePlanner?.();
          unsubscribe?.();
          interrupt();
        })
        .catch(() => {
          console.error(`could not finalize submission for ${sessionId}`);
        });
    }
    follower?.follow(info);
    return { runtime, info, ...(report ? { report } : {}) };
  } catch (err) {
    releasePlanner?.();
    interrupt();
    if (channel) throw err;
    if (err instanceof LunaError) return Response.json({ error: "session_busy" }, { status: 409 });
    throw err;
  }
}

/**
 * Перенести накопленные уведомления Luna в журнал сессии и вернуть их событиями. Уведомление
 * уходит из очереди только после записи в журнал, поэтому не теряется: живой поток его
 * показывает, а история покажет снова, когда сессию откроют.
 */
async function takeNotices(
  session: Session,
  deps: Pick<TurnDeps, "deliverNotices">,
): Promise<TurnEvent[]> {
  const taken: TurnEvent[] = [];
  const emit = (level: NoticeLevel, text: string) => {
    session.append(LUNA_NOTICE, { level, text });
    taken.push({ event: "notice", level, text });
  };
  try {
    await deps.deliverNotices(emit);
  } catch (err) {
    // уведомления никогда не ломают ход
    console.error(`delivering notices failed: ${errorName(err)}`);
  }
  return taken;
}

/**
 * Агент, чьи стримящиеся ходы кончаются накопленными уведомлениями Luna. Уведомления идут
 * *перед* последним событием хода, поэтому поток клиента (он кончается на этом событии) их
 * ещё показывает. Его же использует ACP-агент (`acp/agent.ts`).
 */
export class WithNotices implements RunnableAgent {
  constructor(
    private readonly agent: RunnableAgent,
    private readonly deps: Pick<TurnDeps, "deliverNotices"> | null,
    private readonly report?: { text: string },
  ) {}

  async *run(
    session: Session,
    input: Parameters<RunnableAgent["run"]>[1],
    signal?: AbortSignal,
  ): AsyncGenerator<TurnEvent> {
    const confirm = trackRecipients(this.agent, session);
    let step = "";
    for await (const event of this.agent.run(session, input, signal)) {
      // RunInfo.text объединяет все шаги. Во внешний отчёт идёт только последний ответ модели.
      if (this.report) {
        if (event.event === "text_delta" && step.length < 4096)
          step += event.text.slice(0, 4096 - step.length);
        if (event.event === "usage_delta") {
          this.report.text = step;
          step = "";
        }
      }
      if (event.event === "turn_done") confirm?.();
      if (this.deps && (event.event === "turn_done" || event.event === "error")) {
        for (const notice of await takeNotices(session, this.deps)) yield notice;
      }
      yield event;
    }
  }
}

/** Последнее событие для запуска, закончившегося без него (неожиданное исключение). */
export function closingEvent(info: RunInfo, events: readonly TurnEvent[]): TurnEvent | null {
  const last = events.at(-1);
  if (last !== undefined && FINAL.has(last.event)) return null;
  if (info.status === "failed") {
    return { event: "error", message: info.error || "the turn failed", kind: "error" };
  }
  return { event: "cancelled" };
}

// -- подписчики --------------------------------------------------------------------

/**
 * Предел событий в очереди одного потока: заданный, но не больше половины буфера повтора, —
 * иначе закрытый поток не смог бы повторить пропущенное через `/events?after=`.
 */
export function followerCap(state: ServerState): number {
  return Math.max(
    1,
    Math.min(state.turnDeps.followerMaxEvents, Math.floor(state.manager.bufferLimit / 2)),
  );
}

/** Элемент очереди: событие запуска (`run`) или событие сессии вне хода. */
interface Item {
  run: boolean;
  event: TurnEvent;
  /** Размер события на проводе (для предела очереди). */
  size: number;
}

/**
 * Взгляд одного клиента на сессию: события запуска и события вне хода. Поток кончается на
 * последнем событии своего запуска, на конце запуска (`end`, даже если события не было:
 * отменённый в очереди запуск не публикует ничего) или при отключении клиента (`close`).
 */
export class Follower {
  private readonly items: Item[] = [];
  private waiter: ((item: Item | null) => void) | null = null;
  private readonly unsubscribe: Array<() => void> = [];
  private closed = false;
  private ended = false;
  /** Запуск, за которым следит поток (`null` — ещё не начат или не известен). */
  private run: RunInfo | null = null;
  /** Символов JSON событий в очереди. */
  private queued = 0;

  constructor(
    private readonly state: ServerState,
    private readonly sessionId: string,
  ) {
    let set = state.followers.get(sessionId);
    if (set === undefined) {
      set = new Set();
      state.followers.set(sessionId, set);
    }
    set.add(this);
    this.unsubscribe.push(state.manager.subscribe(sessionId, (event) => this.runEvent(event)));
  }

  private push(run: boolean, event: TurnEvent): void {
    if (this.closed) return;
    const waiter = this.waiter;
    if (waiter !== null) {
      this.waiter = null;
      waiter({ run, event, size: 0 });
      return;
    }
    const size = JSON.stringify(event).length;
    if (
      this.items.length + 1 > followerCap(this.state) ||
      this.queued + size > this.state.turnDeps.followerMaxChars
    ) {
      // клиент не читает: поток закрывается, а не копит память сервера; ход идёт дальше,
      // клиент повторит пропущенное через `/events?after=`
      console.error(`a stream of ${this.sessionId} fell behind; closing it`);
      this.close();
      return;
    }
    this.queued += size;
    this.items.push({ run, event, size });
  }

  /** Событие запуска сессии. */
  runEvent(event: TurnEvent): void {
    this.push(true, event);
  }

  /** Получать и события сессии вне хода. */
  attach(runtime: SessionRuntime): void {
    if (this.closed) return;
    this.unsubscribe.push(runtime.listen((event) => this.push(false, event)));
  }

  /**
   * Следить за запуском `info`. События запуска, пришедшие раньше, — от прежнего запуска
   * этой сессии (он закончился, пока загружался runtime); они отбрасываются.
   */
  follow(info: RunInfo): void {
    this.run = info;
    for (let k = this.items.length - 1; k >= 0; k--) {
      const item = this.items[k] as Item;
      if (item.run) {
        this.queued -= item.size;
        this.items.splice(k, 1);
      }
    }
  }

  /** Запуск `info` закончился: `closing` (если нужно), затем конец потока. */
  finish(info: RunInfo, closing: TurnEvent | null): void {
    if (this.run !== info) return;
    if (closing !== null) this.runEvent(closing);
    this.ended = true;
    if (this.waiter !== null && this.items.length === 0) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter(null);
    }
  }

  /** Следующий элемент; `null` — поток кончился. */
  next(): Promise<Item | null> {
    const item = this.items.shift();
    if (item !== undefined) {
      this.queued -= item.size;
      return Promise.resolve(item);
    }
    if (this.closed || this.ended) return Promise.resolve(null);
    return new Promise((resolve) => {
      this.waiter = resolve;
    });
  }

  /** Перестать получать (сам запуск идёт дальше); можно звать много раз. */
  close(): void {
    for (const unsubscribe of this.unsubscribe.splice(0)) unsubscribe();
    const set = this.state.followers.get(this.sessionId);
    if (set !== undefined) {
      set.delete(this);
      if (set.size === 0) this.state.followers.delete(this.sessionId);
    }
    this.closed = true;
    this.items.length = 0;
    this.queued = 0;
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.(null);
  }
}

/** Закрыть потоки запуска `info`: последнее событие, если его не было, и конец потока. */
export function endFollowers(state: ServerState, info: RunInfo, events: readonly TurnEvent[]) {
  const closing = closingEvent(info, events);
  for (const follower of [...(state.followers.get(info.sessionId) ?? [])]) {
    follower.finish(info, closing);
  }
}

// -- SSE ---------------------------------------------------------------------------

/** Время для ping-комментария в духе Python `datetime.now(timezone.utc)`. */
const pingStamp = () => `${new Date().toISOString().replace("T", " ").replace("Z", "000+00:00")}`;

/**
 * Поток SSE: `body` пишет события; отключение клиента закрывает `follower` (подписки
 * снимаются, ход идёт дальше). Каждые `pingMs` — keep-alive комментарий, как у `sse_starlette`.
 * `flush` — сразу ping-комментарий: Bun отправляет заголовки только с первым байтом тела, а
 * клиент должен получить их до долгой подготовки хода.
 */
function sse(
  c: Context,
  pingMs: number,
  follower: Follower | null,
  body: (send: (event: TurnEvent) => Promise<void>) => Promise<void>,
  flush = false,
): Response {
  c.header("X-Accel-Buffering", "no");
  return streamSSE(c, async (stream: SSEStreamingApi) => {
    const gone = () => follower?.close();
    stream.onAbort(gone);
    c.req.raw.signal.addEventListener("abort", gone, { once: true });
    const ping = setInterval(() => {
      void stream.write(`: ping - ${pingStamp()}\n\n`);
    }, pingMs);
    try {
      if (c.req.raw.signal.aborted) return;
      if (flush) await stream.write(`: ping - ${pingStamp()}\n\n`);
      await body((event) => stream.writeSSE({ data: JSON.stringify(event) }));
    } finally {
      clearInterval(ping);
      c.req.raw.signal.removeEventListener("abort", gone);
      follower?.close();
    }
  });
}

// -- маршруты ----------------------------------------------------------------------

/** Сведения о запуске на проводе (Python `dataclasses.asdict(RunInfo)`). */
export function runInfoWire(info: RunInfo): Record<string, unknown> {
  return {
    session_id: info.sessionId,
    label: info.label,
    status: info.status,
    started: info.started,
    finished: info.finished,
    error: info.error,
    cost: info.cost,
    text: info.text,
    origin: info.origin,
  };
}

/** Сведения о фоновой задаче на проводе (Python `dataclasses.asdict(TaskInfo)`). */
export function taskInfoWire(info: TaskInfo): Record<string, unknown> {
  return {
    handle: info.handle,
    label: info.label,
    session_id: info.sessionId,
    status: info.status,
    started: info.started,
    finished: info.finished,
    ok: info.ok,
    summary: info.summary,
  };
}

/** Уведомление `/events` о событиях, которых в буфере повтора уже нет. */
export function gapText([from, to]: [number, number]): string {
  const range = from === to ? `event ${from}` : `events ${from}–${to}`;
  return `${range} of this run are no longer in the server's replay buffer`;
}

/** Python `int(text)` для строки запроса: `null`, если это не целое. */
function pyInt(text: string): number | null {
  const clean = strip(text).replaceAll(/(?<=\d)_(?=\d)/g, "");
  return /^[+-]?\d+$/.test(clean) ? Number.parseInt(clean, 10) : null;
}

function hiddenTurns(records: readonly EventRecord[]): Set<string> {
  const hidden = new Set<string>();
  for (const rec of records) {
    if (rec.type === "rewound") hidden.add(rec.payload.turn_id as string);
    else if (rec.type === "restored") hidden.delete(rec.payload.turn_id as string);
  }
  return hidden;
}

export type HistoryEntry =
  | UserHistoryMessage
  | ({
      role: "assistant";
      content: string;
      author?: TurnAuthor;
      scheduledStart?: boolean;
    } & AnswerSources)
  | {
      role: "tool";
      author?: TurnAuthor;
      scheduledStart?: boolean;
      name: string;
      call_id?: string;
      run_id?: string;
      question?: string;
      suggestion?: AutomationSuggestion;
      document_path?: string;
      args_preview: string;
      ok: boolean;
      detail: string;
    }
  | { role: "notice"; level: string; text: string };

const isCancelledNotice = (e: HistoryEntry | undefined) =>
  e !== undefined && e.role === "notice" && e.level === "dim" && e.text === CANCELLED_TEXT;

/**
 * Транскрипт, который TUI показывает по журналу сессии: текст пользователя и ассистента,
 * строка на каждый законченный вызов инструмента и уведомление о конце запуска, который
 * закончился без клиента. Показывается весь разговор (компакция укорачивает только контекст
 * модели); отменённые ходы — нет.
 */
export function historyEntries(
  records: readonly EventRecord[],
  includeTurnIds = false,
): HistoryEntry[] {
  const hidden = hiddenTurns(records);
  const calls = new Map<string, { name?: string; args?: Record<string, unknown> }>();
  const entries: HistoryEntry[] = [];
  let author: TurnAuthor | undefined;
  let scheduledStart = false;
  let turn: string | null = null;
  for (const rec of records) {
    if (rec.type === "turn_started") {
      turn = rec.payload.turn_id as string;
      scheduledStart = rec.payload.scheduled === true;
      author = rec.payload.author ? TurnAuthor.safeParse(rec.payload.author).data : undefined;
    }
    if (rec.type === LUNA_NOTICE) {
      // показывается, даже если его ход отменён
      entries.push({
        role: "notice",
        level: rec.payload.level as string,
        text: rec.payload.text as string,
      });
      continue;
    }
    if (turn !== null && hidden.has(turn)) continue;
    if (rec.type === "approval") {
      const raw = rec.payload.decision;
      const decision = (typeof raw === "object" && raw !== null ? raw : {}) as Record<
        string,
        unknown
      >;
      if (decision.type === "edit" && decision.args !== undefined && decision.args !== null) {
        const callId = rec.payload.call_id as string;
        const call = calls.get(callId) ?? {};
        call.args = decision.args as Record<string, unknown>; // что выполнилось, а не что предложили
        calls.set(callId, call);
      }
      continue;
    }
    if (rec.type === "cancelled") {
      entries.push({ role: "notice", level: "dim", text: CANCELLED_TEXT });
      continue;
    }
    if (rec.type === RUN_DONE) {
      if (isCancelledNotice(entries.at(-1))) entries.pop(); // итог запуска говорит то же, с меткой
      entries.push({
        role: "notice",
        level: rec.payload.level as string,
        text: rec.payload.text as string,
      });
      continue;
    }
    if (!MESSAGE_TYPES.has(rec.type)) continue;
    const message = Message.parse(rec.payload.message);
    if (message.role === "user" || message.role === "assistant") {
      const text = messageText(message);
      if (message.role === "user") {
        const parsed = UserHistoryMessage.safeParse({
          role: "user",
          ...(includeTurnIds && turn ? { turnId: turn } : {}),
          content: text,
          ...(rec.payload.materials === undefined ? {} : { materials: rec.payload.materials }),
        });
        if (parsed.success && (text || parsed.data.materials?.length)) entries.push(parsed.data);
        else if (text) entries.push({ role: "user", content: text });
      } else if (text) {
        const sources = AnswerSources.safeParse(rec.payload).data;
        const content = cleanProviderCitations(text, sources);
        discardStaleSearchCursor(sources?.coverage);
        if (content.trim()) {
          entries.push({
            role: "assistant",
            ...(scheduledStart ? { scheduledStart: true } : {}),
            content,
            ...sources,
            ...(author ? { author } : {}),
          });
          scheduledStart = false;
        }
      }
      for (const call of toolCalls(message))
        calls.set(call.id, { name: call.name, args: call.args });
      continue;
    }
    for (const result of message.content) {
      if (result.type !== "tool_result") continue;
      const call = calls.get(result.call_id) ?? {};
      const name = result.name || call.name || "";
      const question =
        name === "ask_user" ? UserQuestion.safeParse(call.args).data?.question : undefined;
      // Ответ — полный JSON первого блока. Контекст post_tool из следующих блоков в UI не идёт.
      const answer = question && !result.is_error ? result.content[0] : undefined;
      const suggestion =
        !result.is_error && name === "suggest_automation"
          ? AutomationSuggestion.safeParse(call.args).data
          : undefined;
      const path = result.is_error ? undefined : outputDocumentPath(name, call.args ?? {});
      const text =
        name === "search_documents"
          ? "поиск в документах"
          : name === "read_file"
            ? "прочитан файл"
            : name === "grep"
              ? "поиск в файлах"
              : name === "read_attachment"
                ? !result.is_error
                  ? "прочитано вложение"
                  : resultText(result) === "attachment not found"
                    ? "attachment not found"
                    : "не удалось прочитать вложение"
                : strip(resultText(result));
      entries.push({
        role: "tool",
        ...(scheduledStart ? { scheduledStart: true } : {}),
        ...(author ? { author } : {}),
        name,
        ...(name === "task" || name === "delegate"
          ? {
              call_id: result.call_id,
              ...(result.run_id !== undefined ? { run_id: result.run_id } : {}),
            }
          : {}),
        ...(suggestion ? { suggestion, call_id: result.call_id } : {}),
        ...(question ? { question } : {}),
        ...(path ? { document_path: path } : {}),
        args_preview: argsPreview(call.args ?? {}),
        ok: !result.is_error,
        detail: answer?.type === "text" ? answer.text : pySlice(splitlines(text)[0] ?? "", 0, 120),
      });
      scheduledStart = false;
    }
  }
  return entries;
}

/** `[level, text]` о законченном запуске (показывается, когда сессию откроют). */
export function completionNotice(info: RunInfo): [NoticeLevel, string] {
  const label = info.label || "без названия";
  if (info.status === "done") return ["ok", `фоновая сессия «${label}» завершена`];
  if (info.status === "failed")
    return ["error", `фоновая сессия «${label}» — ошибка: ${info.error}`];
  return ["dim", `фоновая сессия «${label}» прервана`];
}

/** Маршруты хода, истории, подтверждений, отмены, фона, `/events`, `/agents`. */
export function turnRoutes(app: Hono, state: ServerState): void {
  const manager: AgentManager = state.manager;

  /** Ход со стримингом (ход идёт дальше, если клиент отключился). */
  app.post("/sessions/:id/messages", async (c) => {
    const sessionId = c.req.param("id");
    const body = await jsonObject(c.req.raw);
    if (body === null) return c.json({ error: "bad_request" }, 400);
    if (c.req.header("X-Luna-Interactive") === "false") body.interactive = false;
    // подписка до начала запуска: ни одно событие не теряется
    const follower = new Follower(state, sessionId);
    const gone = () => follower.close();
    c.req.raw.signal.addEventListener("abort", gone, { once: true });
    let checked: Awaited<ReturnType<typeof start>>;
    try {
      checked = await start(state, body, sessionId, follower, "message");
    } catch (err) {
      follower.close();
      throw err;
    } finally {
      c.req.raw.signal.removeEventListener("abort", gone);
    }
    if (checked instanceof Response) {
      follower.close();
      return checked;
    }
    // поток открывается до подготовки хода (git status, сборка агента): клиент получает
    // заголовки сразу, а ошибка подготовки приходит событием `error` этого потока
    const { launched } = checked;
    launched.catch(() => {}); // ход идёт и без клиента; ошибку разбирает поток ниже
    if (c.req.raw.signal.aborted) follower.close();
    return sse(
      c,
      state.turnDeps.pingMs,
      follower,
      async (send) => {
        let started: Launched;
        try {
          started = await launched;
        } catch (err) {
          console.error(`could not start a turn for ${sessionId}: ${errorName(err)}`);
          await send({ event: "error", message: "internal_error", kind: "error" });
          return;
        }
        if (started instanceof Response) {
          const answer = (await started.json()) as { error?: string };
          if (answer.error === "cancelled") {
            await send({ event: "cancelled" });
            return;
          }
          await send({ event: "error", message: answer.error ?? "session_busy", kind: "error" });
          return;
        }
        if (typeof started === "string") {
          await send({ event: "error", message: started, kind: "error" });
          return;
        }
        // журнал /undo выключен: клиент узнаёт об этом в начале первого хода сессии
        const undoOff = started.runtime.takeUndoNotice();
        if (undoOff !== null) await send({ event: "notice", level: "warn", text: undoOff });
        const sendEvent = sessionEventSender(send, started.runtime.session, started.info.runId);
        for (;;) {
          const item = await follower.next();
          if (item === null) return;
          await sendEvent(relevel(item.event));
          if (item.run && FINAL.has(item.event.event)) return;
        }
      },
      true,
    );
  });

  /** Ход, не привязанный ни к какому клиенту. */
  app.post("/sessions/:id/background", async (c) => {
    const sessionId = c.req.param("id");
    const body = await jsonObject(c.req.raw);
    if (body === null) return c.json({ error: "bad_request" }, 400);
    const checked = await start(state, body, sessionId, null, "background");
    if (checked instanceof Response) return checked;
    const started = await checked.launched;
    if (started instanceof Response) return started;
    if (typeof started === "string") return c.json({ error: started }, 500);
    return c.json(runInfoWire(started.info));
  });

  /**
   * Повторить события запуска из буфера, затем следить за ним вживую. После повтора идут
   * подтверждения вне хода, всё ещё ждущие решения (фоновые субагенты); пока запуск жив,
   * события вне хода пересылаются по мере появления. У них нет `index`.
   */
  app.get("/sessions/:id/events", (c) => {
    const sessionId = c.req.param("id");
    const raw = c.req.query("after");
    const after = raw === undefined ? -1 : pyInt(raw);
    if (after === null) return c.json({ error: "after must be an integer" }, 400);
    const follower = new Follower(state, sessionId);
    const runtime = state.runtimes.peek(sessionId);
    if (runtime !== null) follower.attach(runtime);
    // один синхронный снимок: буфер и был ли запуск жив *тогда*
    const backlog: IndexedEvent[] = manager.events(sessionId);
    const prefix = backlog.splice(0, backlog.findLastIndex((event) => event.index <= after) + 1);
    const gap = manager.dropped(sessionId, after);
    const info = manager.get(sessionId);
    const live = info !== null && LIVE.has(info.status);
    const pending = runtime !== null ? runtime.pendingOutOfTurn() : [];
    if (live) follower.follow(info);
    if (c.req.raw.signal.aborted) follower.close();
    return sse(c, state.turnDeps.pingMs, follower, async (send) => {
      const sendEvent = sessionEventSender(send, runtime?.session ?? null, info?.runId, prefix);
      let last = after;
      if (gap !== null) {
        // часть запуска вытеснена из буфера: клиент узнаёт о пропуске, а не теряет его молча
        await send({ event: "notice", level: "warn", text: gapText(gap) });
      }
      for (const event of backlog) {
        last = event.index;
        await sendEvent(relevel(event));
        if (FINAL.has(event.event)) return;
      }
      for (const event of pending) await sendEvent(event);
      if (info === null) return;
      if (!live) {
        const closing = backlog.length > 0 ? closingEvent(info, backlog) : null;
        if (closing !== null) await send(closing);
        return;
      }
      // жив на момент снимка: всё, что после него, — в очереди подписчика
      for (;;) {
        const item = await follower.next();
        if (item === null) return;
        const { run, event } = item;
        if (run && "index" in event && typeof event.index === "number") {
          if (event.index <= last) continue;
          last = event.index;
        }
        await sendEvent(relevel(event));
        if (run && FINAL.has(event.event)) return;
      }
    });
  });

  /** Ответ на ожидающее подтверждение; открытый поток продолжается. */
  app.post("/sessions/:id/approve", async (c) => {
    const sessionId = c.req.param("id");
    const body = (await jsonObject(c.req.raw)) ?? {};
    const runtime = state.runtimes.peek(sessionId);
    if (runtime === null) return c.json({ error: "no running turn" }, 404);
    let callId: string;
    try {
      if (!("call_id" in body)) throw new LunaError("'call_id'");
      if (typeof body.call_id !== "string") throw new LunaError("call_id must be a string");
      callId = body.call_id;
      if (!("decision" in body)) throw new LunaError("'decision'");
      decisionFromWire(body.decision);
    } catch (err) {
      return c.json({ error: `bad decision: ${errorText(err)}` }, 400);
    }
    try {
      const call = approvalCall(state, runtime.session, callId);
      if (!call) return c.json({ error: "approval expired" }, 404);
      callId = call;
      runtime.session.decide(callId, body.decision);
    } catch (err) {
      // ничего не ждёт решения по этому вызову (неизвестный, уже решённый, ход отменён)
      if (err instanceof LunaError) return c.json({ error: errorText(err) }, 404);
      throw err;
    }
    runtime.answered(callId);
    return c.json({ ok: true });
  });

  /** Отменить идущий ход. */
  app.post("/sessions/:id/cancel", (c) => {
    const id = c.req.param("id");
    const expected = c.req.query("expected_run");
    if (expected !== undefined)
      return c.json({ cancelled: manager.get(id)?.runId === expected && manager.cancel(id) });
    const runtime = state.runtimes.peek(id);
    if (runtime && interruptPreparation(runtime)) {
      // Только явный /cancel. При замене через «Сейчас» очередь сама сохраняет приоритет.
      state.messageQueue.cancelPreparing(id);
      return c.json({ cancelled: true });
    }
    return c.json({ cancelled: manager.cancel(id) });
  });

  /** Транскрипт сессии, старые первыми. */
  app.get("/sessions/:id/messages", async (c) => {
    const sessionId = c.req.param("id");
    const workdir = c.req.query("workdir");
    const error = trustError(state.trustCheck, workdir);
    if (error !== null) return error;
    const runtime = await runtimeFor(state.runtimes, sessionId, workdir || ".");
    if (runtime instanceof Response) return runtime;
    return c.json({
      messages: historyEntries(runtime.session.records(), c.req.query("turnIds") === "1"),
    });
  });

  // Папку берём только из журнала. Чтение истории не должно запускать MCP и модель.
  async function activityRuntime(sessionId: string): Promise<SessionRuntime | Response> {
    const session = state.log.info(sessionId);
    if (!session) return Response.json({ error: "session_not_found" }, { status: 404 });
    const error = trustError(state.trustCheck, session.workdir);
    if (error) return error;
    return runtimeFor(state.runtimes, sessionId, session.workdir);
  }

  async function activity(sessionId: string, stopId?: string): Promise<Response> {
    const runtime = await activityRuntime(sessionId);
    if (runtime instanceof Response) return runtime;
    if (stopId !== undefined && !runtime.activity.stop(stopId)) {
      return Response.json({ error: "agent_not_found" }, { status: 404 });
    }
    return Response.json({
      runs: runtime.activity.snapshot(),
      maxParallel: runtime.currentBundle?.maxParallel ?? runtime.displayConfig().maxParallel,
    });
  }

  async function agentChat(sessionId: string, runId: string, text?: string): Promise<Response> {
    const runtime = await activityRuntime(sessionId);
    if (runtime instanceof Response) return runtime;
    const chat = runtime.activity.chat(runId, text);
    if (!chat) return Response.json({ error: "agent_not_found" }, { status: 404 });
    if (chat === "read_only") {
      return Response.json({ error: "agent_read_only" }, { status: 409 });
    }
    return Response.json(chat, { headers: { "Cache-Control": "no-store" } });
  }

  app.get("/sessions/:id/agents/:runId/chat", (c) =>
    agentChat(c.req.param("id"), c.req.param("runId")),
  );
  app.post("/sessions/:id/agents/:runId/chat", async (c) => {
    const body = await jsonObject(c.req.raw);
    if (typeof body?.text !== "string" || !body.text.trim()) {
      return c.json({ error: "invalid_message" }, 400);
    }
    return agentChat(c.req.param("id"), c.req.param("runId"), body.text);
  });

  app.get("/sessions/:id/agents", (c) => activity(c.req.param("id")));
  app.post("/sessions/:id/agents/:runId/stop", (c) =>
    activity(c.req.param("id"), c.req.param("runId")),
  );

  /** Фоновые запуски и фоновые задачи загруженных сессий. */
  app.get("/agents", (c) =>
    c.json({
      runs: manager.list().map(runInfoWire),
      tasks: state.runtimes.all().flatMap((r) => r.background.list().map(taskInfoWire)),
    }),
  );
}

/** Check at dispatch and again after waiting for capacity. No chat turn is created. */
export function automationBusy(runtime: SessionRuntime, sessionId: string) {
  return runtime.id !== sessionId || runtime.automationBusy;
}
