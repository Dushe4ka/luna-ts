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
  type AgentManager,
  argsPreview,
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
  splitlines,
  strip,
  type TaskInfo,
} from "@luna/core";
import {
  AnswerSources,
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
  userMessage,
} from "@luna/protocol";
import type { Context, Hono } from "hono";
import { type SSEStreamingApi, streamSSE } from "hono/streaming";
import { ATTACHMENT_TEXT_LIMIT } from "../agent.ts";
import { LunaConfigError } from "../config/credentials.ts";
import { deliverNotices, openJournal } from "../extensions/autoprofiles.ts";
import { attachmentBudget } from "../materials/passages.ts";
import { discardStaleSearchCursor } from "../materials/search.ts";
import { beforeTurn, FINAL, prepareTurn } from "../turn/engine.ts";
import type { ServerState } from "./app.ts";
import { ocrContext } from "./ocr-input.ts";
import { restorePersonal } from "./personal.ts";
import { hasHistory } from "./profiles.ts";
import {
  attachmentContext,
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

type Started = { runtime: SessionRuntime; info: RunInfo };
/** Итог подготовки и старта: запуск, ответ-отказ или строка ошибки подготовки. */
type Launched = Started | Response | string;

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
    launch(state, runtime, body, images, sessionId, follower, origin, submission, scheduled),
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

/** Обычное сообщение автора чата. Нет запроса модели, подготовки MCP или чтения файлов. */
function deliverReminder(
  state: ServerState,
  runtime: SessionRuntime,
  task: ScheduledTask,
  body: string,
): Launched {
  const { session } = runtime;
  const turnId = randomUUID();
  const leader = runtime.binding()?.record;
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
    silent: !task.notify,
  });
  return { runtime, info };
}

/** Тот же путь, что у обычного фона, без возможности подделать признаки расписания в JSON. */
export async function runScheduled(
  state: ServerState,
  task: ScheduledTask,
  workdir: string,
  timeout: number,
): Promise<{ status: "ok" | "error" | "skipped"; detail: string }> {
  const id = task.sessionId;
  const active = state.manager.get(id);
  if (active && active.finished === null) await state.manager.wait(id);
  const checked = await start(state, { workdir, content: task.text }, id, null, "background", task);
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
    if (started.info.status === "done") return { status: "ok", detail: "Ответ сохранён в чате." };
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
): Promise<Launched> {
  const deps = state.turnDeps;
  const store = state.materials;
  const turnId = randomUUID();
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
      return deliverReminder(state, runtime, scheduled, scheduled.text);
    runtime.beginTurn({ deferRecipients: true });
    if (runtime.extensionsPending && runtime.currentBundle) await runtime.rebuild();
    // имена `@name` — из живого каталога субагентов бандла (Python `subagent_summaries`)
    bundle = await runtime.bundle();
    let content = body.content;
    if (bundle.assignments) {
      try {
        const delegated = bundle.assignments.prepare(
          body.literal_summary === true ? "" : content,
          bundle.subagents.names(),
        );
        if (body.literal_summary !== true) content = delegated;
      } catch {
        return Response.json({ error: "profile_blocked" }, { status: 409 });
      }
    } else if (body.literal_summary !== true && /^@\[[^\n]*\]\(luna-agent:/.test(content)) {
      return Response.json({ error: "profile_blocked" }, { status: 409 });
    }
    prepared =
      body.literal_summary === true
        ? { text: body.content, images: [], titleLine: body.content }
        : bundle.assignments?.addressed()
          ? { text: content, images: [], titleLine: content.slice(content.indexOf("\n") + 1) }
          : deps.prepareTurn(runtime.state, content, {
              workdir: runtime.workdir,
              subagentNames: bundle.subagents.names(),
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
      prepared.text += attachments.text;
      if (submission.ocrIds.length) ocrBudget = budget - [...attachments.text].length;
      images.push(...attachments.images);
    }
    await deps.beforeTurn(runtime.state);
    if (submission?.ocrIds.length) {
      const pages = await state.ocr.evidence(state, sessionId, submission.ocrIds);
      prepared.text += ocrContext(pages, sessionId, turnId, sources, ocrBudget);
      if (!body.content.trim()) {
        const names = new Set(pages.map((page) => page.displayName));
        ocrCaption = `Распознано · ${[...names].join(", ")}`;
      }
    }
  } catch (err) {
    interrupt();
    const response = materialError(err);
    if (response !== null) return response;
    if (typeof body.expected_profile === "string" && err instanceof LunaConfigError)
      return Response.json({ error: "profile_blocked" }, { status: 409 });
    // сообщается пользователю, ход не начат
    console.error(`could not prepare a turn for ${sessionId}: ${errorName(err)}`);
    return `Не удалось подготовить ход: ${errorName(err)}: ${errorText(err)}`;
  }
  try {
    runtime.reloadAfterTurn = pyTruthy(body.reload_after);
    runtime.reloadRequested = false;
    const titleLine =
      submission !== null && !String(body.content).trim()
        ? (materials[0]?.displayName ?? ocrCaption ?? prepared.titleLine)
        : prepared.titleLine;
    const label = makeTitle(scheduled?.title ?? titleLine);
    if (!runtime.session.title) state.log.setTitle(sessionId, label);
    // Уведомления стримящего запуска; фон оставляет их следующему видимому ходу.
    const agent = new WithNotices(bundle.agent, origin === "message" ? deps : null);
    const submitted =
      submission === null
        ? agent
        : ({
            run(session, input, signal) {
              return agent.run(
                session,
                {
                  ...input,
                  submission: {
                    turnId,
                    sources,
                    originalText: ocrCaption ?? (body.content as string),
                    transientModelMessage: submission.ocrIds.length > 0,
                    materials: materials.map((item) => {
                      const reading = submission.readings[item.id];
                      return reading ? { ...item, reading } : item;
                    }),
                    accept: () =>
                      store.acceptSubmission(
                        sessionId,
                        submission.key,
                        turnId,
                        submission.readings,
                        ocrInputs,
                      ),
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
    const info = state.manager.start(submitted, runtime.session, prepared.text, {
      images: [...prepared.images, ...images],
      label,
      origin,
      ...(scheduled ? { scheduled: "agent" } : {}),
      ...(scheduled && !scheduled.notify ? { silent: true } : {}),
    });
    if (submission !== null) {
      // wait покрывает и отмену в очереди, когда Agent.run ещё не был вызван.
      void state.manager
        .wait(sessionId)
        .then(interrupt)
        .catch(() => {
          console.error(`could not finalize submission for ${sessionId}`);
        });
    }
    follower?.follow(info);
    return { runtime, info };
  } catch (err) {
    interrupt();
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
  ) {}

  async *run(
    session: Session,
    input: Parameters<RunnableAgent["run"]>[1],
    signal?: AbortSignal,
  ): AsyncGenerator<TurnEvent> {
    const confirm = trackRecipients(this.agent, session);
    for await (const event of this.agent.run(session, input, signal)) {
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
        discardStaleSearchCursor(sources?.coverage);
        entries.push({
          role: "assistant",
          ...(scheduledStart ? { scheduledStart: true } : {}),
          content: text,
          ...sources,
          ...(author ? { author } : {}),
        });
        scheduledStart = false;
      }
      for (const call of toolCalls(message))
        calls.set(call.id, { name: call.name, args: call.args });
      continue;
    }
    for (const result of message.content) {
      if (result.type !== "tool_result") continue;
      const call = calls.get(result.call_id) ?? {};
      const name = result.name || call.name || "";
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
        ...(path ? { document_path: path } : {}),
        args_preview: argsPreview(call.args ?? {}),
        ok: !result.is_error,
        detail: text ? pySlice(splitlines(text)[0] ?? "", 0, 120) : "",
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
          // запуск уже идёт (гонка со стартом вне этой блокировки)
          const answer = (await started.json()) as { error?: string };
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
        for (;;) {
          const item = await follower.next();
          if (item === null) return;
          await send(relevel(item.event));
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
    const backlog: IndexedEvent[] = manager.events(sessionId, after);
    const gap = manager.dropped(sessionId, after);
    const info = manager.get(sessionId);
    const live = info !== null && LIVE.has(info.status);
    const pending = runtime !== null ? runtime.pendingOutOfTurn() : [];
    if (live) follower.follow(info);
    if (c.req.raw.signal.aborted) follower.close();
    return sse(c, state.turnDeps.pingMs, follower, async (send) => {
      let last = after;
      if (gap !== null) {
        // часть запуска вытеснена из буфера: клиент узнаёт о пропуске, а не теряет его молча
        await send({ event: "notice", level: "warn", text: gapText(gap) });
      }
      for (const event of backlog) {
        last = event.index;
        await send(relevel(event));
        if (FINAL.has(event.event)) return;
      }
      for (const event of pending) await send(event);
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
        await send(relevel(event));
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
  app.post("/sessions/:id/cancel", (c) =>
    c.json({
      cancelled:
        state.runtimes.peek(c.req.param("id"))?.cancelPreparation() ||
        manager.cancel(c.req.param("id")),
    }),
  );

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
