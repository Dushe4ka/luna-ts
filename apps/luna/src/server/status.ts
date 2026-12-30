/**
 * Статусы задач для десктоп-клиента: `StatusHub` (статус каждой сессии по запускам
 * `AgentManager`, ожиданию слота модели и непросмотренному итогу), поток `GET /stream` (SSE)
 * и `POST /sessions/{id}/seen`.
 */

import type { AccessLevel } from "@luna/core";
import {
  type AgentManager,
  type EventLog,
  isConversation,
  type RunInfo,
  type SessionInfo,
} from "@luna/core";
import type { SessionStatusRow, StreamEvent, TaskStatus } from "@luna/protocol";
import type { Hono } from "hono";
import { type SSEStreamingApi, streamSSE } from "hono/streaming";
import { overviewAccess } from "../config/config.ts";
import type { RunNotice, StatusFields } from "../session-state.ts";
import type { ServerState } from "./app.ts";
import { taskTree } from "./review.ts";
import type { RuntimeRegistry } from "./runtime.ts";
import { expired, sessionThread } from "./session-threads.ts";
import { type TrustCheck, trustError } from "./trust.ts";

/** Текст ошибки запуска, который шёл, когда процесс сервера упал. */
export const INTERRUPTED = "interrupted by a restart";
/** Лимит чатов в снимке и в `GET /sessions?all=1` без корзины и живых запусков. */
export const ALL_LIMIT = 1000;
/**
 * Сколько событий может ждать в очереди потока, который не читает; больше — поток
 * закрывается (клиент переподключится и получит свежий снимок).
 */
export const STREAM_MAX_QUEUE = 1000;

export interface StatusHubDeps {
  log: EventLog;
  manager: AgentManager;
  runtimes: RuntimeRegistry;
  trustCheck: TrustCheck | null;
  /** Окружение сервера (пользовательский конфиг): уровень доступа папки для строк. */
  env?: Env;
}

type Env = Record<string, string | undefined>;

/** Не записываем заглушку в журнал: первый ход сам установит название задачи. */
export function sessionTitle(info: SessionInfo): string {
  return info.title || (taskTree(info) ? "Новая задача" : "(new session)");
}

/** В общем чате источник задаёт ход. Для расписания адресат и notify уже учтены в silent. */
function runNotice(run: RunInfo): RunNotice {
  const notice: RunNotice = { noticeRunId: run.runId };
  if (run.silent || (run.telegram && !run.scheduled)) notice.silent = true;
  else if (run.scheduled && run.status === "done" && run.finished !== null) {
    notice.noticeFinishedAt = run.finished;
    notice.scheduledTitle = run.label;
    if (run.scheduled === "reminder") notice.reminder = true;
  }
  return notice;
}

/** Строки статусов сессий и подписчики потока `/stream`. */
export class StatusHub {
  private readonly deps: StatusHubDeps;
  /** Последняя опубликованная строка каждой сессии. */
  private readonly rows = new Map<string, SessionStatusRow>();
  private readonly queueVersions = new Map<string, number>();
  queueChanged(id: string): void {
    this.queueVersions.set(id, (this.queueVersions.get(id) ?? 0) + 1);
    this.refresh(id);
  }
  /** Буфер AgentManager может пережить удаление и повторное использование того же id. */
  private readonly removedRuns = new WeakSet<RunInfo>();
  private readonly subscribers = new Set<(event: StreamEvent) => void>();
  /** Сессии, чьё начало запуска уже записано (`running_since`). */
  private readonly started = new Set<string>();
  /** Открытые потоки `/stream`. */
  private streams = 0;
  /** Сессии, в которых уже есть сообщение пользователя (журнал только растёт). */
  private readonly spoken = new Set<string>();
  /** Сервер останавливается: запуски, которые сейчас кончатся, прерваны остановкой. */
  private stopping = false;
  private readonly unsubscribeFork: () => void;
  /**
   * Уровень доступа папки из конфига (пользовательский `[agent] access`, `[access.projects]`,
   * `.luna.toml`) для строк без уровня сессии; сбрасывается на `settings_changed`,
   * `projects_changed` и смену `/access`.
   */
  private readonly folderAccess = new Map<string, AccessLevel>();

  constructor(deps: StatusHubDeps) {
    this.deps = deps;
    // один раз при старте сервера, до первого клиента: запуски, прерванные падением
    deps.runtimes.store.recoverInterrupted(INTERRUPTED);
    // После фиксации user черновик впервые виден, даже если статус ещё running.
    this.unsubscribeFork = deps.log.onForkAccepted((id) => this.refresh(id));
    deps.manager.onChange((info) => this.onRun(info));
    deps.runtimes.onLoaded((runtime) => {
      runtime.onModelWait(() => this.refresh(runtime.id));
    });
  }

  /** Можно ли показывать сессии папки (`cache` — проверки этого вызова). */
  private trusted(workdir: string, cache?: Map<string, boolean>): boolean {
    const check = this.deps.trustCheck;
    if (check === null) return true;
    const known = cache?.get(workdir);
    if (known !== undefined) return known;
    let ok: boolean;
    try {
      ok = check(workdir);
    } catch {
      ok = false;
    }
    cache?.set(workdir, ok);
    return ok;
  }

  /**
   * Статус сессии: живой запуск `waiting` → `waiting`; `queued` или ожидание слота модели →
   * `queued`; живой запуск → `running`; непросмотренная ошибка → `error`; непросмотренный
   * итог → `done`; иначе `idle`.
   */
  statusOf(sessionId: string, fields?: StatusFields | null): TaskStatus {
    const run = this.deps.manager.get(sessionId);
    const live = run !== null && run.finished === null;
    if (live && run.status === "waiting") return "waiting";
    if ((live && run.status === "queued") || this.deps.runtimes.peek(sessionId)?.modelWaiting) {
      return "queued";
    }
    if (live) return "running";
    const saved = fields === undefined ? this.deps.runtimes.store.status(sessionId) : fields;
    if (saved?.unread) return saved.outcome === "error" ? "error" : "done";
    return "idle";
  }

  /** Строка сессии `info` со статусом. */
  toRow(info: SessionInfo, fields: StatusFields | null): SessionStatusRow {
    const thread = sessionThread(info);
    const status = thread?.deletedAt === undefined ? this.statusOf(info.id, fields) : "idle";
    const row: SessionStatusRow = {
      id: info.id,
      workdir: info.workdir,
      title: sessionTitle(info),
      status,
      updated: info.updated,
    };
    const revision = this.queueVersions.get(info.id);
    if (revision) row.queueRevision = revision;
    if (status !== "idle") {
      const run = this.deps.manager.get(info.id);
      if (run?.telegram && !run.scheduled && run.finished === null && !this.removedRuns.has(run))
        row.activeChannel = "telegram";
      const notice = run && !this.removedRuns.has(run) ? runNotice(run) : fields?.notice;
      if (notice) Object.assign(row, notice);
    }
    if (thread) row.thread = thread;
    const tree = taskTree(info);
    if (tree) row.projectRoot = tree.projectRoot;
    if (status === "error") {
      row.error = fields?.error || this.deps.manager.get(info.id)?.error || "";
    }
    if (thread?.deletedAt === undefined && status === "idle" && fields?.error === INTERRUPTED)
      row.interrupted = true;
    row.access = fields?.access ?? this.accessOf(info.workdir);
    return row;
  }

  /** Уровень доступа папки из конфига (кэш); неверный конфиг — `ask` (fail closed). */
  accessOf(workdir: string): AccessLevel {
    const known = this.folderAccess.get(workdir);
    if (known !== undefined) return known;
    let level: AccessLevel = "ask";
    try {
      level = overviewAccess(workdir, this.deps.env ?? process.env);
    } catch {
      level = "ask";
    }
    this.folderAccess.set(workdir, level);
    return level;
  }

  /** Открытый проект уточняет значок в списке. Настройки отдельной сессии сюда не попадают. */
  rememberFolderAccess(workdir: string, level: AccessLevel): void {
    this.folderAccess.set(workdir, level);
  }

  /** Забыть уровни папок: конфиг доступа изменился. */
  forgetAccess(): void {
    this.folderAccess.clear();
  }

  /** Есть ли в сессии сообщение пользователя (как фильтр `conversations`). */
  private hasSpoken(sessionId: string): boolean {
    if (this.spoken.has(sessionId)) return true;
    if (!this.deps.log.hasConversation(sessionId)) return false;
    this.spoken.add(sessionId);
    return true;
  }

  /** Идёт ли запуск сессии (видна, даже если первое сообщение ещё не записано). */
  private live(sessionId: string): boolean {
    const run = this.deps.manager.get(sessionId);
    return run !== null && run.finished === null;
  }

  /**
   * Видна ли сессия в списке задач — одно правило для снимка, `?all=1` и `session_status`:
   * разговор доверенной папки с сообщением, запуском, worktree, холстом или связью
   * с веткой. Правка до принятия вопроса скрыта даже при наличии старых сообщений.
   */
  private shown(info: SessionInfo, cache?: Map<string, boolean>): boolean {
    const thread = sessionThread(info);
    return (
      isConversation(info) &&
      !info.meta.forkStatePending &&
      !thread?.editPending &&
      !expired(thread) &&
      this.trusted(info.workdir, cache) &&
      (thread !== undefined ||
        taskTree(info) !== undefined ||
        this.live(info.id) ||
        this.hasSpoken(info.id) ||
        this.deps.log.canvasStore().has(info.id))
    );
  }

  /** Строка сессии или `null`: нет такой или она не видна в списке задач. */
  row(sessionId: string): SessionStatusRow | null {
    const info = this.deps.log.info(sessionId);
    if (info === null || !this.shown(info)) return null;
    return this.toRow(info, this.deps.runtimes.store.status(sessionId));
  }

  /** Лимит не разделяет версии чата и не вытесняет старые ветки из корзины. */
  visible(): SessionInfo[] {
    const cache = new Map<string, boolean>();
    const out: SessionInfo[] = [];
    const chats = new Set<string>();
    const live = new Set(this.deps.manager.liveSessions());
    for (const info of this.deps.log.list(undefined, -1)) {
      const thread = sessionThread(info);
      const chat = thread?.chatId ?? info.id;
      const trash = thread?.deletedAt !== undefined;
      if (chats.size >= ALL_LIMIT && !chats.has(chat) && !trash && !live.has(info.id)) continue;
      if (!this.shown(info, cache)) continue;
      if (!trash) chats.add(chat);
      out.push(info);
    }
    return out;
  }

  /** Строки всех сессий доверенных папок (дочерние запуски пропускаются). */
  snapshot(): SessionStatusRow[] {
    const saved = this.deps.runtimes.store.statuses();
    return this.visible().map((info) => {
      const row = this.toRow(info, saved.get(info.id) ?? null);
      this.rows.set(info.id, row);
      return row;
    });
  }

  /** Получать события потока; возвращает отписку. */
  subscribe(fn: (event: StreamEvent) => void): () => void {
    this.subscribers.add(fn);
    return () => {
      this.subscribers.delete(fn);
    };
  }

  /** Разослать событие всем потокам `/stream`. */
  publish(event: StreamEvent): void {
    if (event.event === "settings_changed" || event.event === "projects_changed") {
      this.forgetAccess();
    }
    for (const fn of [...this.subscribers]) {
      try {
        fn(event);
      } catch {
        // сломанный поток не мешает остальным
      }
    }
  }

  /** Пересчитать строку сессии и опубликовать её, если она изменилась (или `force`). */
  refresh(sessionId: string, force = false): void {
    this.publishRow(sessionId, this.row(sessionId), force);
  }

  private publishRow(sessionId: string, row: SessionStatusRow | null, force = false): void {
    if (row === null) return;
    const previous = this.rows.get(sessionId);
    if (!force && previous !== undefined && JSON.stringify(previous) === JSON.stringify(row)) {
      return;
    }
    this.rows.set(sessionId, row);
    this.publish({ event: "session_status", session: row });
  }

  /** Смена статуса запуска: записать начало или итог, опубликовать строку. */
  private onRun(info: RunInfo): void {
    const id = info.sessionId;
    const session = this.deps.log.info(id);
    if (session) {
      const { workdir } = session;
      const store = this.deps.runtimes.store;
      if (info.finished !== null) {
        this.started.delete(id);
        const error = this.failure(info);
        store.markFinished(id, workdir, error === null ? "done" : "error", error, runNotice(info));
      } else if (!this.started.has(id)) {
        this.started.add(id);
        store.markStarted(id, workdir, info.started, runNotice(info));
      }
      if (this.shown(session)) this.publishRow(id, this.toRow(session, store.status(id)));
    }
  }

  /**
   * Текст ошибки законченного запуска или `null` — запуск кончился успешно. Прерванная работа
   * не выглядит успешной: остановка сервера — `INTERRUPTED`, отмена по сроку неотвеченного
   * подтверждения — текст `AgentManager`; отмена пользователем (`/cancel`, Esc) — успех.
   */
  private failure(info: RunInfo): string | null {
    if (info.status === "failed") return info.error;
    if (info.status !== "cancelled") return null;
    if (this.stopping) return INTERRUPTED;
    return info.error || null;
  }

  /**
   * Сервер останавливается (до отмены запусков в `shutdown`): запуски, которые кончатся
   * дальше, записываются как прерванные — ошибка `INTERRUPTED`.
   */
  stop(): void {
    this.stopping = true;
    this.unsubscribeFork();
  }

  /** Итог сессии просмотрен: `unread = 0`, строка публикуется. */
  seen(sessionId: string): void {
    this.deps.runtimes.store.markSeen(sessionId);
    this.refresh(sessionId, true);
  }

  blockReplay(ids: readonly string[]): void {
    for (const id of ids) {
      const run = this.deps.manager.get(id);
      if (run) this.removedRuns.add(run);
    }
  }

  replayBlocked(id: string): boolean {
    const run = this.deps.manager.get(id);
    return run !== null && this.removedRuns.has(run);
  }

  /** Сессия удалена. */
  removed(sessionId: string): void {
    this.queueVersions.delete(sessionId);
    this.rows.delete(sessionId);
    this.started.delete(sessionId);
    this.spoken.delete(sessionId);
    this.publish({ event: "session_removed", id: sessionId });
  }

  /**
   * Открылся поток `/stream`: пока открыт хоть один, ждущее подтверждение не отменяется.
   * Возвращает закрытие (вызывать ровно один раз).
   */
  watch(): () => void {
    this.streams += 1;
    this.deps.manager.setWatchers(this.streams);
    return () => {
      this.streams -= 1;
      this.deps.manager.setWatchers(this.streams);
    };
  }
}

/** `GET /stream` и `POST /sessions/{id}/seen`. */
export function statusRoutes(app: Hono, state: ServerState): void {
  const hub = state.status;

  /**
   * Статусы всех сессий: первым — снимок, дальше `session_status`, `session_removed`,
   * `projects_changed`, `settings_changed`; keep-alive комментарий каждые `pingMs`.
   */
  app.get("/stream", (c) => {
    c.header("X-Accel-Buffering", "no");
    return streamSSE(c, async (stream: SSEStreamingApi) => {
      const queue: StreamEvent[] = [];
      let wake: (() => void) | null = null;
      let closed = false;
      const stop = () => {
        closed = true;
        wake?.();
      };
      stream.onAbort(stop);
      c.req.raw.signal.addEventListener("abort", stop, { once: true });
      // подписка до снимка: ни одна смена статуса между ними не теряется
      const unsubscribe = hub.subscribe((event) => {
        queue.push(event);
        // клиент не читает: закрыть поток, переподключение получит свежий снимок
        if (queue.length > STREAM_MAX_QUEUE) closed = true;
        wake?.();
      });
      const release = hub.watch();
      const ping = setInterval(() => {
        void stream.write(": ping\n\n");
      }, state.turnDeps.pingMs);
      try {
        if (c.req.raw.signal.aborted) return;
        const snapshot: StreamEvent = { event: "snapshot", sessions: hub.snapshot() };
        await stream.writeSSE({ data: JSON.stringify(snapshot) });
        while (!closed) {
          const event = queue.shift();
          if (event !== undefined) {
            await stream.writeSSE({ data: JSON.stringify(event) });
            continue;
          }
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = null;
        }
      } finally {
        clearInterval(ping);
        c.req.raw.signal.removeEventListener("abort", stop);
        unsubscribe();
        release();
      }
    });
  });

  /** Итог последнего запуска просмотрен: статус `done`/`error` становится `idle`. */
  app.post("/sessions/:id/seen", (c) => {
    const sessionId = c.req.param("id");
    const info = state.log.info(sessionId);
    if (info === null) return c.json({ error: "not_found" }, 404);
    const error = trustError(state.trustCheck, info.workdir);
    if (error !== null) return error;
    hub.seen(sessionId);
    return c.json({ ok: true });
  });
}
