/**
 * Опрос фоновой работы (`GET /agents`) для TUI — перенос `LunaApp._tick`, `poll_agents`,
 * `_announce_task`, `announce_background_done` и `_reload_stale_history` из
 * `PY/luna/tui/app.py`. Не зависит от рендерера: всё, что нужно от приложения, — в
 * {@link AgentsPollHost}.
 *
 * - Опрос идёт, пока что-то живо (запуск или задача в `queued`/`running`/`waiting`), только что
 *   запущено ({@link AgentsPoller.arm}) или сайдбар видит бегущую сессию.
 * - Конец фонового запуска (`origin = "background"`) и фоновой задачи — тост, один раз.
 *   Обычный ход (`origin = "message"`) уже на экране: о нём ни тоста, ни перечитывания.
 * - Запуск, пропавший из списка сервера, закончен: тост «больше не отслеживается», опрос
 *   останавливается.
 * - Конец запуска открытой сессии — перечитать её историю, но только когда панель простаивает.
 * - Открытая сессия ждёт подтверждения или у неё живая задача — наблюдать за ней вне хода (R6).
 * - Ошибка опроса — один тост уровня error на серию ошибок подряд ({@link POLL_FAILED}); следующий
 *   удачный опрос серию заканчивает. В `console.error` ошибки не пишутся: OpenTUI перехватывает
 *   консоль, и строка там никому не видна.
 */
import { ServerError } from "@luna/client";
import { readable } from "@luna/react";
import type { ToastLevel } from "./toasts.tsx";

/** Что опросу нужно от приложения. */
export interface AgentsPollHost {
  /** `client.agents()`. */
  agents(): Promise<Record<string, unknown>>;
  /** Открытая сейчас сессия. */
  openSessionId(): string;
  /** Идёт ход или команда (историю тогда не перечитывать). */
  isBusy(): boolean;
  /** Сайдбар видит бегущую сессию (Python `SessionsSidebar.any_running`). */
  sessionsRunning(): boolean;
  toast(text: string, level: ToastLevel): void;
  /** Перечитать список сессий. */
  refreshSessions(): Promise<void>;
  /** Перечитать историю открытой сессии и строку статуса (панель простаивает). */
  reloadHistory(): Promise<void>;
  /** Наблюдать за открытой сессией вне хода (`SessionStore.startWatching`). */
  watch(): void;
}

/** Статусы ещё идущих запусков и задач (Python `_LIVE`). */
const LIVE: ReadonlySet<string> = new Set(["queued", "running", "waiting"]);

/** Глагол конца (Python `_VERBS`). */
const VERBS: Readonly<Record<string, string>> = {
  done: "завершена",
  failed: "ошибка",
  cancelled: "отменена",
};

const str = (value: unknown): string => (typeof value === "string" ? value : "");

/** Начало тоста об ошибке опроса `/agents`. */
export const POLL_FAILED = "Не удалось опросить фоновую работу";

/** Текст ошибки опроса: `ServerError` — по-русски, как в остальном TUI. */
function pollErrorText(err: unknown): string {
  if (err instanceof ServerError) return readable(err);
  if (err instanceof Error) return err.message;
  return String(err);
}

/** Строки массива `key` ответа `/agents` (кривые записи пропускаются). */
function rows(data: Record<string, unknown>, key: string): Record<string, unknown>[] {
  const value = data[key];
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is Record<string, unknown> => typeof v === "object" && v !== null);
}

export class AgentsPoller {
  private readonly host: AgentsPollHost;
  /** Последний статус запуска по сессии и задачи по handle. */
  private readonly runs = new Map<string, string>();
  private readonly tasks = new Map<string, string>();
  private readonly runLabels = new Map<string, string>();
  private readonly taskLabels = new Map<string, string>();
  /** Происхождение запуска по сессии: о `background` сообщается и перечитывается история. */
  private readonly runOrigins = new Map<string, string>();
  /** Задачи, о конце которых уже сообщено. */
  private readonly announced = new Set<string>();
  /** Запуск открытой сессии кончился, пока панель была занята: перечитать, когда освободится. */
  private historyStale = false;
  /** Опросить на следующем тике, даже если ничего не выглядит живым. */
  private armed = true;
  /** Идёт опрос: тик не начинает второй. */
  private polling = false;
  /** Идёт серия неудачных опросов: о ней уже сказано тостом. */
  private failing = false;
  private detached: string | null = null;

  constructor(host: AgentsPollHost) {
    this.host = host;
  }

  /** Опросить на ближайшем тике (только что запущена фоновая работа). */
  arm(): void {
    this.armed = true;
  }

  /** После повторного входа по SSH стрима исходного хода у этого окна нет. */
  followDetached(sessionId: string): void {
    this.detached = sessionId;
    this.arm();
  }

  /** Тик таймера (каждые 3 с, Python `_tick`). */
  async tick(): Promise<void> {
    if (this.polling) return;
    const live = [...this.runs.values(), ...this.tasks.values()].some((s) => LIVE.has(s));
    if (live || this.armed || this.host.sessionsRunning()) {
      this.armed = false;
      await this.poll();
    } else if (this.historyStale) {
      await this.reloadStale();
    }
  }

  /** Сообщить о законченных с прошлого опроса запусках и задачах (Python `poll_agents`). */
  async poll(): Promise<void> {
    this.polling = true;
    try {
      await this.pollOnce();
    } finally {
      this.polling = false;
    }
  }

  private async pollOnce(): Promise<void> {
    let agents: Record<string, unknown>;
    try {
      agents = await this.host.agents();
    } catch (err) {
      // попробуем на следующем тике; тост — один на серию ошибок подряд
      if (!this.failing) {
        this.failing = true;
        this.host.toast(`${POLL_FAILED}: ${pollErrorText(err)}`, "error");
      }
      return;
    }
    this.failing = false;
    const open = this.host.openSessionId();
    let changed = false;
    let reload = this.historyStale;
    const seen = new Set<string>();
    const runRows = rows(agents, "runs");
    for (const run of runRows) {
      const sid = str(run.session_id);
      const status = str(run.status);
      const label = str(run.label);
      seen.add(sid);
      const before = this.runs.get(sid);
      this.runs.set(sid, status);
      this.runLabels.set(sid, label);
      this.runOrigins.set(sid, str(run.origin) || "background");
      changed ||= before !== status;
      // обычный ход уже на экране: ни тоста, ни перечитывания
      const announce = this.runOrigins.get(sid) === "background";
      const verb = VERBS[status];
      if (announce && before !== undefined && LIVE.has(before) && verb !== undefined) {
        reload ||= sid === open;
        this.host.toast(
          `Фоновая сессия «${label}» ${verb}`,
          status === "failed" ? "error" : "info",
        );
      }
    }
    // запуск, которого сервер больше не показывает, закончен: сказать один раз и не опрашивать
    for (const [sid, status] of [...this.runs]) {
      if (seen.has(sid)) continue;
      this.runs.delete(sid);
      if (LIVE.has(status) && this.runOrigins.get(sid) === "background") {
        changed = true;
        reload ||= sid === open;
        this.host.toast(
          `Фоновая сессия «${this.runLabels.get(sid) ?? sid}» больше не отслеживается`,
          "info",
        );
      }
      this.runLabels.delete(sid);
      this.runOrigins.delete(sid);
    }
    const seenTasks = new Set<string>();
    const taskRows = rows(agents, "tasks");
    for (const task of taskRows) {
      const handle = str(task.handle);
      const status = str(task.status);
      seenTasks.add(handle);
      const before = this.tasks.get(handle);
      this.tasks.set(handle, status);
      this.taskLabels.set(handle, str(task.label));
      if (before !== undefined && LIVE.has(before) && VERBS[status] !== undefined) {
        this.announceTask(handle, status);
      }
    }
    for (const [handle, status] of [...this.tasks]) {
      if (seenTasks.has(handle)) continue;
      this.tasks.delete(handle);
      if (LIVE.has(status)) this.announceTask(handle, "done");
    }
    if (this.detached !== null) {
      if (this.detached !== open) this.detached = null;
      else if (!seen.has(open) || !LIVE.has(this.runs.get(open) ?? "")) {
        this.detached = null;
        reload = true;
      }
    }
    if (changed) await this.host.refreshSessions();
    if (reload) {
      // перерисовывается только простаивающая панель: идущий ход не затирается
      this.historyStale = true;
      await this.reloadStale();
    }
    const asks =
      runRows.some((r) => str(r.session_id) === open && str(r.status) === "waiting") ||
      taskRows.some((t) => str(t.session_id) === open && LIVE.has(str(t.status)));
    if (asks) this.host.watch();
  }

  private async reloadStale(): Promise<void> {
    if (this.host.isBusy()) return;
    this.historyStale = false;
    await this.host.reloadHistory();
  }

  private announceTask(handle: string, status: string): void {
    if (this.announced.has(handle)) return;
    this.announced.add(handle);
    const label = this.taskLabels.get(handle) ?? handle;
    this.host.toast(
      `Фоновая задача «${label}» ${VERBS[status] ?? status}`,
      status === "failed" ? "error" : "info",
    );
  }
}
