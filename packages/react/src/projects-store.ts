/**
 * Проекты и статусы их сессий для боковой панели десктоп-клиента: держит поток `GET /stream`
 * с переподключением и список `GET /projects`.
 *
 * Хранилище совместимо с `useSyncExternalStore`, как {@link SessionsStore}: `getSnapshot`
 * отдаёт тот же замороженный объект, пока ничего не менялось, подписчики уведомляются через
 * {@link Scheduler} не чаще раза за «кадр». Без `node:*`: работает в Electron-рендерере и в
 * React Native.
 */

import { type LunaClient, type ProjectRow, ServerError, type SessionStatusRow } from "@luna/client";
import { readable } from "./errors.ts";
import { frameScheduler, type Scheduler } from "./scheduler.ts";

/** Паузы перед переподключением, мс; после последней повторяется она же. */
export const RECONNECT_DELAYS_MS: readonly number[] = Object.freeze([1000, 2000, 5000]);

/** Методы клиента, нужные хранилищу; тесты подставляют объект без HTTP. */
export type ProjectsClient = Pick<LunaClient, "listProjects" | "stream">;

/** Ждёт `ms` мс; `signal` прерывает ожидание (тогда обещание завершается досрочно). */
export type Delay = (ms: number, signal: AbortSignal) => Promise<void>;

export interface ProjectsStoreOptions {
  client: ProjectsClient;
  /** По умолчанию — таймер на ~33 мс ({@link frameScheduler}). */
  scheduler?: Scheduler;
  /** Пауза между переподключениями; тесты подставляют мгновенную. */
  delay?: Delay;
  /**
   * Сервер сообщил `settings_changed` (настройки или правила доступа изменил кто угодно, в
   * том числе другой клиент). Хранилище само ничего не перечитывает — только сообщает.
   */
  onPlannerChanged?: (finished?: string) => void;
  onSettingsChanged?: () => void;
}

/** Снимок для рендера. */
export interface ProjectsView {
  projects: readonly ProjectRow[];
  /** Сессии по папкам проектов, новые обновления первыми. */
  sessions: Readonly<Record<string, readonly SessionStatusRow[]>>;
  /** Поток сейчас открыт и снимок получен. */
  connected: boolean;
  error: string | null;
}

const defaultDelay: Delay = (ms, signal) =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });

function errorText(err: unknown): string {
  if (err instanceof ServerError) return readable(err);
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return String(err);
}

export class ProjectsStore {
  private readonly client: ProjectsClient;
  private readonly scheduler: Scheduler;
  private readonly delay: Delay;
  private readonly onPlannerChanged: ((finished?: string) => void) | undefined;
  private readonly onSettingsChanged: (() => void) | undefined;
  private readonly listeners = new Set<() => void>();

  private projects: ProjectRow[] = [];
  private rows = new Map<string, SessionStatusRow>();
  private connected = false;
  private error: string | null = null;
  /** Номер последнего `listProjects`; ответы прежних отбрасываются. */
  private generation = 0;
  private abort: AbortController | null = null;

  private snapshot: ProjectsView;
  private dirty = false;
  private framePending = false;
  private cancelFrame: (() => void) | null = null;

  constructor(opts: ProjectsStoreOptions) {
    this.client = opts.client;
    this.scheduler = opts.scheduler ?? frameScheduler;
    this.delay = opts.delay ?? defaultDelay;
    this.onPlannerChanged = opts.onPlannerChanged;
    this.onSettingsChanged = opts.onSettingsChanged;
    this.snapshot = this.build();
  }

  getSnapshot = (): ProjectsView => {
    if (this.dirty) {
      this.dirty = false;
      this.snapshot = this.build();
    }
    return this.snapshot;
  };

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  /** Открыть поток и держать его открытым; повторный вызов ничего не делает. */
  start(): void {
    if (this.abort !== null) return;
    const controller = new AbortController();
    this.abort = controller;
    void this.run(controller.signal);
  }

  /** Прервать поток и отложенное переподключение; уведомления прекращаются. */
  stop(): void {
    this.abort?.abort();
    this.abort = null;
    this.generation += 1;
    this.cancelFrame?.();
    this.cancelFrame = null;
    this.framePending = false;
    this.connected = false;
    this.dirty = true;
  }

  private async run(signal: AbortSignal): Promise<void> {
    let attempt = 0;
    while (!signal.aborted) {
      try {
        for await (const event of this.client.stream(signal)) {
          if (signal.aborted) return;
          if (event.event === "snapshot") {
            attempt = 0;
            // каждый (пере)подключённый снимок заменяет все строки
            this.rows = new Map(event.sessions.map((row) => [row.id, row]));
            this.connected = true;
            this.error = null;
            this.changed();
            void this.refreshProjects();
          } else if (event.event === "session_status") {
            this.rows.set(event.session.id, event.session);
            this.changed();
          } else if (event.event === "session_removed") {
            if (this.rows.delete(event.id)) this.changed();
          } else if (event.event === "projects_changed") {
            void this.refreshProjects();
          } else if (event.event === "planner_changed") {
            this.onPlannerChanged?.(event.finished);
          } else if (event.event === "settings_changed") {
            try {
              this.onSettingsChanged?.();
            } catch {
              // ошибка подписчика не обрывает поток
            }
          }
        }
      } catch (err) {
        if (signal.aborted) return;
        this.error = errorText(err);
      }
      if (signal.aborted) return;
      this.connected = false;
      this.changed();
      const pause = RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)] ?? 5000;
      attempt += 1;
      await this.delay(pause, signal);
    }
  }

  /** Перечитать проекты; побеждает последний вызов. Ошибка — в `error`, список остаётся. */
  private async refreshProjects(): Promise<void> {
    const generation = ++this.generation;
    try {
      const projects = await this.client.listProjects();
      if (generation !== this.generation) return;
      this.projects = projects;
    } catch (err) {
      if (generation !== this.generation) return;
      this.error = errorText(err);
    }
    this.changed();
  }

  private changed(): void {
    this.dirty = true;
    if (this.abort === null || this.framePending) return;
    this.framePending = true;
    const cancel = this.scheduler.schedule(() => {
      this.framePending = false;
      this.cancelFrame = null;
      for (const fn of [...this.listeners]) fn();
    });
    if (this.framePending) this.cancelFrame = cancel;
  }

  private build(): ProjectsView {
    const grouped: Record<string, SessionStatusRow[]> = {};
    for (const row of this.rows.values()) {
      const root = row.projectRoot ?? row.workdir;
      const list = grouped[root] ?? [];
      list.push(row);
      grouped[root] = list;
    }
    const sessions: Record<string, readonly SessionStatusRow[]> = {};
    for (const [workdir, list] of Object.entries(grouped)) {
      sessions[workdir] = Object.freeze(
        list.sort((a, b) => b.updated - a.updated).map((row) => Object.freeze({ ...row })),
      );
    }
    // счётчики считаем по своим строкам: сервер шлёт `projects_changed` не на смену статуса.
    // После снимка — всегда по своим (нет строк — нули); счётчики сервера — только до него
    const projects = this.projects.map((p) => {
      const rows = grouped[p.workdir] ?? (this.connected ? [] : undefined);
      if (rows === undefined) return Object.freeze({ ...p });
      const counts = { running: 0, queued: 0, waiting: 0, done: 0, error: 0 };
      for (const row of rows) {
        if (row.status !== "idle") counts[row.status] += 1;
      }
      return Object.freeze({ ...p, counts: Object.freeze(counts) });
    });
    return Object.freeze({
      projects: Object.freeze(projects),
      sessions: Object.freeze(sessions),
      connected: this.connected,
      error: this.error,
    });
  }
}
