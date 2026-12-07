/**
 * Статусы задач для десктоп-клиента: `StatusHub` (статус каждой сессии по запускам
 * `AgentManager`, ожиданию слота модели и непросмотренному итогу), поток `GET /stream` (SSE)
 * и `POST /sessions/{id}/seen`.
 */
import {
  type AgentManager,
  conversations,
  type EventLog,
  isConversation,
  type RunInfo,
  type SessionInfo,
} from "@luna/core";
import type { SessionStatusRow, StreamEvent, TaskStatus } from "@luna/protocol";
import type { Hono } from "hono";
import { type SSEStreamingApi, streamSSE } from "hono/streaming";
import type { StatusFields } from "../session-state.ts";
import type { ServerState } from "./app.ts";
import type { RuntimeRegistry } from "./runtime.ts";
import { type TrustCheck, trustError } from "./trust.ts";

/** Текст ошибки запуска, который шёл, когда процесс сервера упал. */
export const INTERRUPTED = "interrupted by a restart";
/** Сколько сессий входит в снимок и в `GET /sessions?all=1`. */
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
}

/** Строки статусов сессий и подписчики потока `/stream`. */
export class StatusHub {
  private readonly deps: StatusHubDeps;
  /** Последняя опубликованная строка каждой сессии. */
  private readonly rows = new Map<string, SessionStatusRow>();
  private readonly subscribers = new Set<(event: StreamEvent) => void>();
  /** Сессии, чьё начало запуска уже записано (`running_since`). */
  private readonly started = new Set<string>();
  /** Открытые потоки `/stream`. */
  private streams = 0;

  constructor(deps: StatusHubDeps) {
    this.deps = deps;
    // один раз при старте сервера, до первого клиента: запуски, прерванные падением
    deps.runtimes.store.recoverInterrupted(INTERRUPTED);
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
  private toRow(info: SessionInfo, fields: StatusFields | null): SessionStatusRow {
    const status = this.statusOf(info.id, fields);
    const row: SessionStatusRow = {
      id: info.id,
      workdir: info.workdir,
      title: info.title || "(new session)",
      status,
      updated: info.updated,
    };
    if (status === "error") {
      row.error = fields?.error || this.deps.manager.get(info.id)?.error || "";
    }
    if (fields?.access) row.access = fields.access;
    return row;
  }

  /** Строка сессии или `null`: нет такой, дочерний запуск, папка не доверена. */
  row(sessionId: string): SessionStatusRow | null {
    const info = this.deps.log.info(sessionId);
    if (info === null || !isConversation(info) || !this.trusted(info.workdir)) return null;
    return this.toRow(info, this.deps.runtimes.store.status(sessionId));
  }

  /** Разговоры всех доверенных папок, новые первыми, как `GET /sessions`. */
  visible(): SessionInfo[] {
    const cache = new Map<string, boolean>();
    return conversations(this.deps.log, undefined, ALL_LIMIT).filter((info) =>
      this.trusted(info.workdir, cache),
    );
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
    const row = this.row(sessionId);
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
    const workdir = this.deps.log.info(id)?.workdir;
    if (workdir !== undefined) {
      const store = this.deps.runtimes.store;
      if (info.finished !== null) {
        this.started.delete(id);
        // отмена — обычный конец хода, ошибкой не считается
        const failed = info.status === "failed";
        store.markFinished(id, workdir, failed ? "error" : "done", failed ? info.error : null);
      } else if (!this.started.has(id)) {
        this.started.add(id);
        store.markStarted(id, workdir, info.started);
      }
    }
    this.refresh(id);
  }

  /** Итог сессии просмотрен: `unread = 0`, строка публикуется. */
  seen(sessionId: string): void {
    this.deps.runtimes.store.markSeen(sessionId);
    this.refresh(sessionId, true);
  }

  /** Сессия удалена. */
  removed(sessionId: string): void {
    this.rows.delete(sessionId);
    this.started.delete(sessionId);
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
