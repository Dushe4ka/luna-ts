/**
 * Список сессий папки, сгруппированный по дням, не зависящий от рендерера: перенос
 * `SessionsSidebar.refresh_sessions` из Python TUI (`luna/tui/sidebar_sessions.py`).
 *
 * Хранилище совместимо с `useSyncExternalStore`, как {@link SessionStore}: `getSnapshot` отдаёт
 * тот же неизменяемый объект, пока ничего не менялось, а подписчики уведомляются через
 * {@link Scheduler} не чаще раза за «кадр».
 */

import { type LunaClient, ServerError, type SessionOptions } from "@luna/client";
import { readable } from "./errors.ts";
import { frameScheduler, type Scheduler } from "./scheduler.ts";

/** Ключи групп сервера (`group` в `GET /sessions`) в порядке показа. */
const GROUP_ORDER = ["today", "yesterday", "week", "older"] as const;
type GroupKey = (typeof GROUP_ORDER)[number];

/** Подписи групп на стороне клиента для языконезависимого `group` сервера. */
export const GROUP_LABELS: Readonly<Record<GroupKey, string>> = Object.freeze({
  today: "Сегодня",
  yesterday: "Вчера",
  week: "На этой неделе",
  older: "Ранее",
});

/** Строка списка сессий. */
export interface SessionRow {
  id: string;
  title: string;
  /** Ключ группы; неизвестная группа сервера — `older`. */
  group: string;
  /** Короткая метка времени сервера (`relative_time`): «11м», «14:02», «вт», «25 сен». */
  time: string;
  running: boolean;
  /** Запись сервера как есть (например, `background` для значка «◌»). */
  raw: Record<string, unknown>;
}

/** Непустая группа строк с подписью. */
export interface SessionGroup {
  label: string;
  rows: readonly SessionRow[];
}

/** Снимок списка сессий для рендера. */
export interface SessionsView {
  groups: readonly SessionGroup[];
  /** Хоть одна сессия идёт (тогда приложение опрашивает список). */
  anyRunning: boolean;
  error: string | null;
  loading: boolean;
  /** Хотя бы один `refresh` завершился (до этого пустой список — ещё не «сессий нет»). */
  loaded: boolean;
}

/** Методы клиента, нужные списку; тесты подставляют объект без HTTP. */
export type SessionsClient = Pick<LunaClient, "listSessions" | "createSession"> & {
  /** Результат удаления списку не нужен: он перечитывает сессии. */
  deleteSession(sessionId: string): Promise<unknown>;
};

export interface SessionsStoreOptions {
  client: SessionsClient;
  workdir: string;
  /** По умолчанию — таймер на ~33 мс ({@link frameScheduler}). */
  scheduler?: Scheduler;
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");

const isGroupKey = (value: unknown): value is GroupKey =>
  typeof value === "string" && (GROUP_ORDER as readonly string[]).includes(value);

/** Текст ошибки для пользователя. */
function errorText(err: unknown): string {
  if (err instanceof ServerError) return readable(err);
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return String(err);
}

function toRow(raw: Record<string, unknown>): SessionRow {
  return {
    id: str(raw.id),
    title: str(raw.title),
    group: isGroupKey(raw.group) ? raw.group : "older",
    time: str(raw.relative_time),
    running: Boolean(raw.running),
    raw,
  };
}

/** Строки по группам в порядке {@link GROUP_ORDER}; внутри группы — порядок сервера. */
function groupRows(rows: readonly SessionRow[]): SessionGroup[] {
  const out: SessionGroup[] = [];
  for (const key of GROUP_ORDER) {
    const inGroup = rows.filter((r) => r.group === key);
    if (inGroup.length > 0) out.push({ label: GROUP_LABELS[key], rows: inGroup });
  }
  return out;
}

export class SessionsStore {
  private readonly client: SessionsClient;
  private readonly workdir: string;
  private readonly scheduler: Scheduler;
  private readonly listeners = new Set<() => void>();

  private groups: SessionGroup[] = [];
  private anyRunning = false;
  private error: string | null = null;
  /** Номер последнего начатого `refresh`; ответы прежних отбрасываются. */
  private generation = 0;
  private pending = 0;
  private loaded = false;
  /** Логические часы операций: тик на начало `refresh` и на каждую запись ошибки. */
  private tick = 0;
  /** Тик, на котором записана текущая `error`. */
  private errorAt = 0;

  private snapshot: SessionsView;
  private dirty = false;
  private framePending = false;
  private cancelFrame: (() => void) | null = null;
  private disposed = false;

  constructor(opts: SessionsStoreOptions) {
    this.client = opts.client;
    this.workdir = opts.workdir;
    this.scheduler = opts.scheduler ?? frameScheduler;
    this.snapshot = this.build();
  }

  /** Текущий снимок; тот же объект, пока ничего не изменилось. */
  getSnapshot = (): SessionsView => {
    if (this.dirty) {
      this.dirty = false;
      this.snapshot = this.build();
    }
    return this.snapshot;
  };

  /** Подписка на изменения; возвращает отписку. */
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  /**
   * Перечитать список. Ошибка уходит в `error` (текст `readable`), прежний список остаётся,
   * как в Python. Побеждает последний вызов: ответ более раннего отбрасывается. Успех снимает
   * `error`, только если она записана до начала этого запроса.
   */
  async refresh(): Promise<void> {
    if (this.disposed) return;
    const generation = ++this.generation;
    const startedAt = ++this.tick;
    this.pending += 1;
    this.changed();
    try {
      const sessions = await this.client.listSessions(this.workdir);
      if (generation !== this.generation) return;
      const rows = sessions.map(toRow);
      this.groups = groupRows(rows);
      this.anyRunning = rows.some((r) => r.running);
      // ошибку `remove`/`create`, записанную уже после начала этого запроса, успех не снимает
      if (this.errorAt < startedAt) this.error = null;
    } catch (err) {
      if (generation !== this.generation) return;
      this.setError(err);
    } finally {
      this.pending -= 1;
      if (generation === this.generation) this.loaded = true;
      this.changed();
    }
  }

  /**
   * Создать пустую сессию в папке; возвращает её id. В списке она появится после первого
   * хода (сервер не показывает пустые сессии). Ошибка — в `error` и исключением вызывающему:
   * без id продолжать нечем.
   */
  async create(opts: SessionOptions = {}): Promise<string> {
    try {
      return await this.client.createSession(this.workdir, opts);
    } catch (err) {
      this.setError(err);
      this.changed();
      throw err;
    }
  }

  /**
   * Удалить сессию и перечитать список. Отказ (например, сессия ещё идёт —
   * `409 session_busy`) — только `error`, список не трогается.
   */
  async remove(id: string): Promise<void> {
    try {
      await this.client.deleteSession(id);
    } catch (err) {
      this.setError(err);
      this.changed();
      return;
    }
    await this.refresh();
  }

  /** Отписать всех и отменить ожидающее уведомление. */
  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    this.cancelFrame?.();
    this.cancelFrame = null;
    this.framePending = false;
  }

  /** Записать ошибку последней завершившейся операции. */
  private setError(err: unknown): void {
    this.error = errorText(err);
    this.errorAt = ++this.tick;
  }

  /** Отметить изменение и запланировать одно уведомление на «кадр». */
  private changed(): void {
    this.dirty = true;
    if (this.disposed || this.framePending) return;
    this.framePending = true;
    const cancel = this.scheduler.schedule(() => {
      this.framePending = false;
      this.cancelFrame = null;
      for (const fn of [...this.listeners]) fn();
    });
    // синхронный планировщик уже вызвал `fn`: отмена не нужна
    if (this.framePending) this.cancelFrame = cancel;
  }

  private build(): SessionsView {
    return Object.freeze({
      groups: Object.freeze(
        this.groups.map((g) =>
          Object.freeze({
            label: g.label,
            rows: Object.freeze(g.rows.map((r) => Object.freeze({ ...r }))),
          }),
        ),
      ),
      anyRunning: this.anyRunning,
      error: this.error,
      loading: this.pending > 0,
      loaded: this.loaded,
    });
  }
}
