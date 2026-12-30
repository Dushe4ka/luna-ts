/**
 * Фоновая работа: задачи субагентов внутри сессии и целые отсоединённые ходы сессий.
 * Перенос `PY/packages/luna-core/src/luna_core/background.py`.
 */
import type { ImageBlock, TurnEvent } from "@luna/protocol";
import { LunaError } from "./errors.ts";
import type { Agent } from "./loop.ts";
import { pySlice, pyStr } from "./policy/pystr.ts";
import type { Session } from "./session.ts";

/** Сколько законченных задач / запусков хранится для статуса и повтора событий. */
export const KEEP_FINISHED = 200;

const now = (): number => Date.now() / 1000;

/** Python `type(exc).__name__`. */
const errorName = (err: unknown): string =>
  err instanceof Error ? err.name || "Error" : typeof err === "object" ? "object" : typeof err;
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
/** Python `f"{type(exc).__name__}: {exc}"`. */
const describeError = (err: unknown): string => `${errorName(err)}: ${errorText(err)}`;

/** Отмена задачи до или во время её работы (Python `asyncio.CancelledError`). */
class Cancelled extends Error {
  override name = "CancelledError";
}

/** Python `asyncio.Semaphore` с отменой ожидания. */
class Semaphore {
  private readonly waiters: Array<() => void> = [];

  constructor(private free: number) {}

  /** Занять слот; отмена `signal` во время ожидания — `Cancelled`, слот не занят. */
  async acquire(signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw new Cancelled();
    if (this.free > 0) {
      this.free--;
      return;
    }
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const onAbort = () => {
      const k = this.waiters.indexOf(resolve);
      if (k >= 0) this.waiters.splice(k, 1);
      reject(new Cancelled());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    this.waiters.push(resolve);
    try {
      await promise;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.free++;
  }
}

/** Ждать `promise`, пока не отменён `signal` (тогда — `Cancelled`). */
function untilCancelled<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  promise.catch(() => {}); // результат брошенной работы уже никому не нужен
  if (signal.aborted) return Promise.reject(new Cancelled());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Cancelled());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Последние `limit` событий (Python `deque(maxlen=limit)`). Вытеснение — сдвиг начала,
 * массив уплотняется раз в `limit` вытеснений: амортизированно O(1) на событие.
 */
class EventBuffer {
  private items: IndexedEvent[] = [];
  private head = 0;
  /** `index` первого события запуска (`null` — событий ещё не было). */
  private first: number | null = null;

  constructor(private readonly limit: number) {}

  push(event: IndexedEvent): void {
    if (this.first === null) this.first = event.index;
    this.items.push(event);
    if (this.items.length - this.head > this.limit) this.head++;
    if (this.head >= this.limit) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
  }

  /**
   * Вытесненные из буфера события этого запуска с `index > after`: `[первый, последний]`
   * или `null`, если повтор с `after` ничего не теряет.
   */
  dropped(after: number): [number, number] | null {
    const oldest = this.items[this.head];
    if (this.first === null || oldest === undefined) return null;
    const from = Math.max(this.first, after + 1);
    const to = oldest.index - 1;
    return from <= to ? [from, to] : null;
  }

  /** События с `index > after`, старые первыми. */
  after(after: number): IndexedEvent[] {
    const out: IndexedEvent[] = [];
    for (let k = this.head; k < this.items.length; k++) {
      const e = this.items[k] as IndexedEvent;
      if (e.index > after) out.push(e);
    }
    return out;
  }
}

/** Python `OrderedDict` законченных id: отметить `id`, вернуть вытесненные (старые первыми). */
function markDone(done: Map<string, null>, id: string): string[] {
  done.delete(id);
  done.set(id, null);
  const evicted: string[] = [];
  for (const old of done.keys()) {
    if (done.size <= KEEP_FINISHED) break;
    done.delete(old);
    evicted.push(old);
  }
  return evicted;
}

// -- задачи внутри сессии -------------------------------------------------------

export type TaskStatus = "queued" | "running" | "done" | "failed" | "cancelled";

/** Фоновая задача внутри сессии (Python `TaskInfo`). */
export interface TaskInfo {
  handle: string;
  label: string;
  sessionId: string;
  status: TaskStatus;
  /** Секунды эпохи (Python `time.time()`). */
  started: number;
  finished: number | null;
  ok: boolean | null;
  summary: string;
}

/**
 * Работа задачи; `signal` отменяется `cancel` / `shutdown`. Работа обязана его соблюдать:
 * отменённая задача сразу освобождает слот, и работа, которая игнорирует сигнал, продолжает
 * идти сверх `maxParallel` (её результат отбрасывается).
 */
export type TaskFactory = (signal: AbortSignal) => Promise<unknown>;

interface LiveTask {
  done: Promise<void>;
  cancel: AbortController;
  /** Сама работа `factory`: после отмены она ещё доводит уборку (worktree субагента). */
  work: Promise<unknown> | null;
}

/** Python `bool(getattr(result, "ok", True))`. */
function resultOk(result: unknown): boolean {
  if (typeof result === "object" && result !== null && "ok" in result) {
    return Boolean((result as { ok: unknown }).ok);
  }
  return true;
}

/** Python `result.render() if hasattr(result, "render") else str(result)`. */
function resultSummary(result: unknown): string {
  if (typeof result === "object" && result !== null && "render" in result) {
    const render = (result as { render: unknown }).render;
    if (typeof render === "function") return String(render.call(result));
  }
  return pyStr(result);
}

/** Выполняет работу `task(background=true)` и доставляет результат родительской сессии. */
export class BackgroundTasks {
  private readonly semaphore: Semaphore;
  private readonly infos = new Map<string, TaskInfo>();
  /** Только живые задачи. */
  private readonly tasks = new Map<string, LiveTask>();
  /** Законченные handle, старые первыми. */
  private readonly done = new Map<string, null>();
  /** Незавершённая работа по владельцам (`start(..., { owner })`) — для `settled`. */
  private readonly owned = new Map<object, Set<Promise<void>>>();

  constructor(maxParallel = 4) {
    this.semaphore = new Semaphore(maxParallel);
  }

  /**
   * Запустить `factory(signal)` в фоне; возвращает handle задачи. `factory` должна соблюдать
   * `signal`: после отмены слот уже свободен, и проигнорировавшая сигнал работа превысит
   * `maxParallel`.
   */
  start(
    label: string,
    factory: TaskFactory,
    opts: { session: Session; owner?: object | undefined },
  ): string {
    const { session, owner } = opts;
    const handle = `bg-${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    const info: TaskInfo = {
      handle,
      label,
      sessionId: session.id,
      status: "queued",
      started: now(),
      finished: null,
      ok: null,
      summary: "",
    };
    this.infos.set(handle, info);
    const cancel = new AbortController();
    const live: LiveTask = { done: Promise.resolve(), cancel, work: null };
    this.tasks.set(handle, live);
    live.done = this.run(info, factory, session, live);
    if (owner !== undefined) this.track(owner, live);
    return handle;
  }

  /** Работа владельца считается законченной, когда доставлен итог и вернулась сама `factory`. */
  private track(owner: object, live: LiveTask): void {
    this.linger(
      owner,
      live.done.then(() => live.work),
    );
  }

  /**
   * Учесть работу `owner`, которая доходит уже вне задачи (например, уборка субагента,
   * брошенного после отмены хода): `settled(owner)` ждёт и её.
   */
  linger(owner: object, work: Promise<unknown>): void {
    let set = this.owned.get(owner);
    if (set === undefined) {
      set = new Set();
      this.owned.set(owner, set);
    }
    const mine = set;
    const finished: Promise<void> = work
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        mine.delete(finished);
        if (mine.size === 0 && this.owned.get(owner) === mine) this.owned.delete(owner);
      });
    mine.add(finished);
  }

  /**
   * Резолвится, когда у `owner` не осталось живых задач: итог доставлен и работа `factory`
   * вернулась (отменённая задача ещё может доводить уборку). Задачи, начатые во время
   * ожидания, тоже ждутся.
   */
  async settled(owner: object): Promise<void> {
    for (;;) {
      const set = this.owned.get(owner);
      if (set === undefined || set.size === 0) return;
      await Promise.all([...set]);
    }
  }

  /** Есть ли у `owner` живая работа — то, чего ждёт {@link settled} (без ожидания). */
  busy(owner: object): boolean {
    return (this.owned.get(owner)?.size ?? 0) > 0;
  }

  private async run(
    info: TaskInfo,
    factory: TaskFactory,
    session: Session,
    live: LiveTask,
  ): Promise<void> {
    const { signal } = live.cancel;
    try {
      await this.semaphore.acquire(signal);
      let result: unknown;
      try {
        signal.throwIfAborted();
        info.status = "running";
        const work = Promise.resolve().then(() => factory(signal));
        live.work = work;
        result = await untilCancelled(work, signal);
      } finally {
        this.semaphore.release();
      }
      info.ok = resultOk(result);
      info.summary = resultSummary(result);
      info.status = info.ok ? "done" : "failed";
    } catch (err) {
      if (err instanceof Cancelled || signal.aborted) {
        info.status = "cancelled";
        info.ok = false;
        info.summary = "cancelled";
      } else {
        info.status = "failed";
        info.ok = false;
        info.summary = describeError(err);
      }
    } finally {
      this.deliver(info, session);
    }
  }

  /** Записать в журнал, поставить в очередь и оповестить — ровно один раз на задачу. */
  private deliver(info: TaskInfo, session: Session): void {
    if (info.finished !== null) return;
    const { handle } = info;
    if (info.status === "queued" || info.status === "running") {
      info.status = "cancelled";
      info.ok = false;
      info.summary = "cancelled";
    }
    info.finished = now();
    const ok = Boolean(info.ok);
    try {
      session.append("background_done", { handle, ok, summary: info.summary });
    } catch (err) {
      // закрытый журнал не должен терять доставку
      console.warn(`could not log background task ${handle}: ${describeError(err)}`);
    }
    session.queue(`[background task ${handle} · ${info.label} · ${info.status}]\n${info.summary}`);
    session.notify(backgroundDone(handle, ok, pySlice(info.summary, 0, 2000)));
    this.tasks.delete(handle);
    for (const old of markDone(this.done, handle)) this.infos.delete(old);
  }

  /** Задача по handle. */
  get(handle: string): TaskInfo | null {
    return this.infos.get(handle) ?? null;
  }

  /** Задачи (одной сессии), старые первыми. */
  list(sessionId?: string): TaskInfo[] {
    return [...this.infos.values()].filter(
      (i) => sessionId === undefined || i.sessionId === sessionId,
    );
  }

  /** Сколько задач ещё идёт или ждёт слота. */
  get liveCount(): number {
    return this.tasks.size;
  }

  /** Отменить идущую или ждущую задачу. */
  cancel(handle: string): boolean {
    const live = this.tasks.get(handle);
    if (live === undefined) return false;
    live.cancel.abort();
    return true;
  }

  /**
   * Дождаться конца задачи. Неизвестный handle или вытесненный после `KEEP_FINISHED`
   * более новых законченных задач — `LunaError`.
   */
  async wait(handle: string): Promise<TaskInfo> {
    const info = this.infos.get(handle);
    if (info === undefined) throw new LunaError(`no task ${handle}`);
    await this.tasks.get(handle)?.done;
    return info;
  }

  /** Отменить всё. */
  async shutdown(): Promise<void> {
    const live = [...this.tasks.values()];
    for (const task of live) task.cancel.abort();
    await Promise.all(live.map((t) => t.done));
  }
}

/** Событие протокола `background_done`. */
function backgroundDone(handle: string, ok: boolean, summary: string): TurnEvent {
  return { event: "background_done", handle, ok, summary };
}

// -- отсоединённые ходы сессий -----------------------------------------------------

export type RunStatus = "queued" | "running" | "waiting" | "done" | "failed" | "cancelled";

/** Ход сессии, отсоединённый от клиентов (Python `RunInfo`). */
export interface RunInfo {
  /** Идентификатор конкретного запуска для условной отмены. */
  runId?: string;
  /** Канал конкретного хода, даже если сама сессия локальная. */
  telegram?: boolean;
  scheduled?: "agent" | "reminder";
  silent?: boolean;
  sessionId: string;
  label: string;
  status: RunStatus;
  /** Секунды эпохи (Python `time.time()`). */
  started: number;
  finished: number | null;
  error: string;
  cost: number;
  text: string;
  /** `"message"` — ход, который стримил клиент (`POST /messages`); `"background"` — `POST /background`. */
  origin: string;
}

/** Событие хода на проводе с номером `index` (монотонным в сессии, через все её запуски). */
export type IndexedEvent = TurnEvent & { index: number };

export type RunListener = (event: IndexedEvent) => void;

/** То, что умеет запускать `AgentManager`: агент или обёртка над его `run`. */
export type RunnableAgent = Pick<Agent, "run">;

/** Сколько последних событий хода `AgentManager` хранит для повтора по умолчанию. */
export const EVENT_BUFFER = 5000;

/**
 * Сколько запуск может ждать подтверждения, пока за ним не следит ни один клиент, прежде чем
 * его отменят (в Python такой константы нет: там ждущий ход держит слот бесконечно), мс.
 */
export const UNATTENDED_APPROVAL_MS = 30 * 60_000;

export interface AgentManagerOptions {
  maxParallel?: number;
  /** Срок неотвеченного подтверждения без клиентов (по умолчанию `UNATTENDED_APPROVAL_MS`). */
  unattendedMs?: number;
  /** Вызывается один раз, когда запуск закончился (любым образом). */
  onDone?: ((info: RunInfo) => void) | undefined;
  /** Сколько последних событий хода хранится для повтора. */
  buffer?: number;
}

export interface RunStartOptions {
  /** Клиент может отвечать на вопросы этого хода. */
  interactive?: boolean;
  telegram?: boolean;
  scheduled?: "agent" | "reminder";
  silent?: boolean;
  images?: ImageBlock[];
  label?: string;
  origin?: string;
}

interface LiveRun {
  steering: { canSend: boolean; pending: boolean };
  done: Promise<void>;
  cancel: AbortController;
  session: Session;
}

/** Владеет отсоединёнными ходами сессий (сервер); клиенты подписываются и отписываются свободно. */
export class AgentManager {
  private readonly semaphore: Semaphore;
  private readonly onDone: ((info: RunInfo) => void) | undefined;
  private readonly limit: number;
  private readonly runs = new Map<string, RunInfo>();
  /** Только живые запуски. */
  private readonly live = new Map<string, LiveRun>();
  private readonly buffers = new Map<string, EventBuffer>();
  /** Монотонно в сессии, через все её запуски. */
  private readonly nextIndex = new Map<string, number>();
  private readonly listeners = new Map<string, RunListener[]>();
  /** Законченные id сессий, старые первыми. */
  private readonly done = new Map<string, null>();
  private readonly unattendedMs: number;
  /** Таймеры отмены запусков, ждущих подтверждения без клиентов. */
  private readonly unattended = new Map<string, ReturnType<typeof setTimeout>>();
  /** Слушатели смены статуса запусков (поток статусов сервера). */
  private readonly changeListeners = new Set<(info: RunInfo) => void>();
  /** Сколько клиентов следят за всеми сессиями сразу (`GET /stream`). */
  private watchers = 0;

  constructor(opts: AgentManagerOptions = {}) {
    this.semaphore = new Semaphore(opts.maxParallel ?? 4);
    this.onDone = opts.onDone;
    this.limit = opts.buffer ?? EVENT_BUFFER;
    this.unattendedMs = opts.unattendedMs ?? UNATTENDED_APPROVAL_MS;
  }

  /**
   * Запуск ждёт подтверждения, а клиентов нет: через `unattendedMs` он отменяется (слот
   * освобождается), иначе забытый фоновый ход держал бы его вечно. Клиент подписался или
   * решение принято — таймер снимается.
   */
  private watchUnattended(sessionId: string): void {
    const info = this.runs.get(sessionId);
    const waiting = this.live.has(sessionId) && info?.status === "waiting";
    if (!waiting || this.watched(sessionId)) {
      this.stopWatching(sessionId);
      return;
    }
    if (this.unattended.has(sessionId)) return;
    const timer = setTimeout(() => {
      this.unattended.delete(sessionId);
      if (this.runs.get(sessionId) !== info || info.finished !== null) return;
      // решение могло прийти только что, а ход ещё не увидел его: статус ещё «waiting»,
      // но ждущих подтверждений уже нет — такой ход не отменяется
      const live = this.live.get(sessionId);
      if (live === undefined || live.session.pendingApprovals().length === 0) return;
      if (this.watched(sessionId)) return;
      const minutes = Math.max(1, Math.round(this.unattendedMs / 60_000));
      info.error =
        `cancelled: an approval waited ${minutes} minute${minutes === 1 ? "" : "s"} ` +
        "with no client watching";
      this.publish(sessionId, { event: "notice", level: "warn", text: info.error });
      this.cancel(sessionId);
    }, this.unattendedMs);
    // таймер не держит процесс живым
    (timer as { unref?: () => void }).unref?.();
    this.unattended.set(sessionId, timer);
  }

  /** За сессией следит клиент её хода или клиент потока всех сессий. */
  private watched(sessionId: string): boolean {
    return this.hasListeners(sessionId) || this.watchers > 0;
  }

  /**
   * Сколько клиентов следят за всеми сессиями (`GET /stream`). Пока `n > 0`, неотвеченное
   * подтверждение не отменяется: человек видит его в общем списке задач.
   */
  setWatchers(n: number): void {
    this.watchers = Math.max(0, n);
    for (const sessionId of [...this.live.keys()]) this.watchUnattended(sessionId);
  }

  /**
   * Получать каждую смену `status` запуска (старт, `waiting`, решение, конец); возвращает
   * отписку. Исключения слушателя глотаются.
   */
  onChange(listener: (info: RunInfo) => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private changed(info: RunInfo): void {
    for (const fn of [...this.changeListeners]) {
      try {
        fn(info);
      } catch (err) {
        // сломанный слушатель не должен останавливать ход
        console.warn(`run change listener for ${info.sessionId} failed: ${describeError(err)}`);
      }
    }
  }

  private stopWatching(sessionId: string): void {
    const timer = this.unattended.get(sessionId);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.unattended.delete(sessionId);
  }

  /** Запустить один ход `session`, не привязанный ни к какому клиенту. */
  start(agent: RunnableAgent, session: Session, text: string, opts: RunStartOptions = {}): RunInfo {
    if (this.live.has(session.id) || session.busy) {
      throw new LunaError(`session ${session.id} is already running`);
    }
    const info: RunInfo = {
      runId: crypto.randomUUID(),
      sessionId: session.id,
      label: opts.label || session.title || pySlice(text, 0, 60),
      status: "queued",
      started: now(),
      finished: null,
      error: "",
      cost: 0,
      text: "",
      origin: opts.origin ?? "message",
      ...(opts.telegram ? { telegram: true } : {}),
      ...(opts.scheduled ? { scheduled: opts.scheduled } : {}),
      ...(opts.silent ? { silent: true } : {}),
    };
    this.runs.set(session.id, info);
    this.buffers.set(session.id, new EventBuffer(this.limit));
    if (!this.nextIndex.has(session.id)) this.nextIndex.set(session.id, 0);
    this.done.delete(session.id);
    const cancel = new AbortController();
    const live: LiveRun = {
      done: Promise.resolve(),
      cancel,
      session,
      steering: { canSend: false, pending: false },
    };
    this.live.set(session.id, live);
    live.done = this.run(
      agent,
      session,
      text,
      opts.images ?? [],
      info,
      cancel.signal,
      live.steering,
      opts.interactive !== false,
    );
    // Если ход обошёл семафор, run уже сообщил о старте либо завершении.
    if (info.status === "queued" && info.finished === null) this.changed(info);
    return info;
  }

  private publish(sessionId: string, wire: TurnEvent): void {
    const events = this.buffers.get(sessionId) as EventBuffer;
    const index = this.nextIndex.get(sessionId) as number;
    this.nextIndex.set(sessionId, index + 1);
    const event = { ...wire, index };
    events.push(event);
    for (const fn of [...(this.listeners.get(sessionId) ?? [])]) {
      try {
        fn(event);
      } catch (err) {
        // сломанный клиент не должен останавливать ход
        console.warn(`run listener for session ${sessionId} failed: ${describeError(err)}`);
      }
    }
  }

  private async run(
    agent: RunnableAgent,
    session: Session,
    text: string,
    images: ImageBlock[],
    info: RunInfo,
    signal: AbortSignal,
    steering: LiveRun["steering"],
    interactive: boolean,
  ): Promise<void> {
    try {
      // Локальная доставка не занимает слот агента и не ждёт чужих запросов к модели.
      const needsAgent = info.scheduled !== "reminder";
      if (needsAgent) await this.semaphore.acquire(signal);
      try {
        signal.throwIfAborted();
        info.status = "running";
        this.changed(info);
        for await (const event of agent.run(
          session,
          {
            text,
            images,
            interactive: interactive && this.watched(session.id),
            ...(info.scheduled ? { scheduled: true } : { steering }),
            ...(info.origin === "background" ? { background: true } : {}),
          },
          signal,
        )) {
          const before: RunStatus = info.status;
          AgentManager.track(session, info, event);
          if (info.status !== before || event.event === "approval_needed") this.changed(info);
          // Один идентификатор для отправителя, повтора /events и статуса сессии.
          this.publish(
            session.id,
            event.event === "turn_started" && info.runId ? { ...event, run_id: info.runId } : event,
          );
          this.watchUnattended(session.id);
        }
      } finally {
        if (needsAgent) this.semaphore.release();
      }
    } catch (err) {
      if (err instanceof Cancelled || signal.aborted) info.status = "cancelled";
      else {
        info.status = "failed";
        info.error = describeError(err);
      }
    } finally {
      this.finish(session, info);
    }
  }

  private static track(session: Session, info: RunInfo, event: TurnEvent): void {
    if (event.event === "approval_needed") info.status = "waiting";
    else if (info.status === "waiting" && session.pendingApprovals().length === 0) {
      info.status = "running";
    }
    switch (event.event) {
      case "turn_started":
        info.text = "";
        break;
      case "text_delta":
        info.text += event.text;
        break;
      case "turn_done":
        info.status = "done";
        break;
      case "error":
        info.status = "failed";
        info.error = event.message;
        break;
      case "cancelled":
        info.status = "cancelled";
        break;
      default:
        break;
    }
  }

  /** Закрыть запуск: `onDone` и `background_done` — ровно один раз на запуск. */
  private finish(session: Session, info: RunInfo): void {
    if (info.finished !== null) return;
    if (this.runs.get(session.id) === info) this.stopWatching(session.id);
    if (info.status === "queued" || info.status === "running" || info.status === "waiting") {
      info.status = "cancelled";
    }
    info.finished = now();
    try {
      info.cost = session.cost();
    } catch {
      // Python `contextlib.suppress(Exception)`
    }
    this.changed(info);
    if (this.onDone) {
      try {
        this.onDone(info);
      } catch (err) {
        // сломанный колбэк не должен терять уведомление
        console.warn(`on_done callback for session ${session.id} failed: ${describeError(err)}`);
      }
    }
    const summary = pySlice(info.text, -2000) || info.error;
    session.notify(backgroundDone(session.id, info.status === "done", summary));
    if (this.runs.get(session.id) === info) {
      this.live.delete(session.id);
      for (const old of markDone(this.done, session.id)) {
        this.runs.delete(old);
        this.buffers.delete(old);
        this.nextIndex.delete(old);
        if (!this.listeners.get(old)?.length) this.listeners.delete(old);
      }
    }
  }

  /** Запуск сессии. */
  get(sessionId: string): RunInfo | null {
    return this.runs.get(sessionId) ?? null;
  }

  /** Все запуски, новые первыми. */
  list(): RunInfo[] {
    return [...this.runs.values()].sort((a, b) => b.started - a.started);
  }

  /** Id сессий, чей запуск ещё идёт или ждёт слота. */
  liveSessions(): string[] {
    return [...this.live.keys()];
  }

  /** Сколько последних событий хода хранится для повтора. */
  get bufferLimit(): number {
    return this.limit;
  }

  /**
   * События запуска с `index > after`, которых в буфере уже нет: `[первый, последний]` или
   * `null` — повтор с `after` полный.
   */
  dropped(sessionId: string, after = -1): [number, number] | null {
    return this.buffers.get(sessionId)?.dropped(after) ?? null;
  }

  /** События хода из буфера с `index > after` (по умолчанию все). */
  events(sessionId: string, after = -1): IndexedEvent[] {
    return this.buffers.get(sessionId)?.after(after) ?? [];
  }

  /** Следит ли за запуском хоть один клиент. */
  hasListeners(sessionId: string): boolean {
    return (this.listeners.get(sessionId)?.length ?? 0) > 0;
  }

  /** Получать живые события хода; возвращает отписку. */
  subscribe(sessionId: string, fn: RunListener): () => void {
    let listeners = this.listeners.get(sessionId);
    if (listeners === undefined) {
      listeners = [];
      this.listeners.set(sessionId, listeners);
    }
    listeners.push(fn);
    this.stopWatching(sessionId);
    return () => {
      const current = this.listeners.get(sessionId);
      if (current === undefined) return;
      const k = current.indexOf(fn);
      if (k >= 0) current.splice(k, 1);
      // пустой список не копится: ключ каждой сессии, за которой когда-то следили
      if (current.length === 0) this.listeners.delete(sessionId);
      this.watchUnattended(sessionId);
    };
  }

  /** A final model reply must re-enter the loop if it accepted a new instruction. */
  steeringFor(sessionId: string, runId: string) {
    const current = this.get(sessionId);
    const live = this.live.get(sessionId);
    if (current?.runId !== runId || current.finished !== null || live?.cancel.signal.aborted)
      return;
    return live?.steering;
  }

  /** Остановить запуск. */
  cancel(sessionId: string): boolean {
    const live = this.live.get(sessionId);
    if (live === undefined) return false;
    if (!live.session.cancelTurn()) live.cancel.abort();
    return true;
  }

  /**
   * Дождаться конца запуска. Сессия, которая здесь не запускалась, или запуск, вытесненный
   * после `KEEP_FINISHED` более новых законченных, — `LunaError`.
   */
  async wait(sessionId: string): Promise<RunInfo> {
    const info = this.runs.get(sessionId);
    if (info === undefined) throw new LunaError(`no run for session ${sessionId}`);
    await this.live.get(sessionId)?.done;
    return info;
  }

  /** Отменить все запуски (остановка сервера). */
  async shutdown(): Promise<void> {
    const live = [...this.live.values()];
    for (const run of live) run.cancel.abort();
    await Promise.all(live.map((r) => r.done));
  }
}
