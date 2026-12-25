// Жизненный цикл окна: закрытие в док/трей, единственное окно, выход с остановкой
// своего сервера (размер и положение окна — в window.ts). Правило R1: рантайм-импорта `electron` нет — объекты подставляет index.ts.
import type { ServerSupervisor } from "./server.ts";

export type CloseDecision = "hide-to-dock" | "hide-to-tray" | "minimize" | "quit";

/** Подсказка при первом уходе в трей (Windows). */
export const TRAY_HINT = "Luna продолжает работать в трее";

/** Статусы, при которых задача ещё работает: с ними окно не закрывает приложение. */
export const WORKING_STATUSES: ReadonlySet<string> = new Set(["running", "queued", "waiting"]);

/**
 * Что делать при закрытии окна: macOS — всегда спрятать (приложение остаётся в доке, как
 * принято на macOS); Windows (и Linux) — при идущих задачах в трей, без задач — выход.
 */
export function decideClose(platform: NodeJS.Platform, runningTasks: number): CloseDecision {
  if (platform === "darwin") return "hide-to-dock";
  return runningTasks > 0 ? "hide-to-tray" : "quit";
}

/** Зависимости обработчика `close` окна (в index.ts — окно, трей, файл состояния). */
export interface CloseDeps {
  platform: NodeJS.Platform;
  background?: boolean;
  scheduled?: boolean;
  /** Сколько задач сейчас работает (по потоку статусов). */
  running(): number;
  /** Идёт выход из приложения: окно закрывается без вопросов. */
  quitting(): boolean;
  firstRun: boolean;
  minimize(): void;
  preventDefault(): void;
  hide(): void;
  /** Показать значок в трее (создать при первом вызове). */
  toTray(): void;
  hintShown(): boolean;
  markHintShown(): void;
  showHint(text: string): void;
}

/** Обработчик `close` окна: решение {@link decideClose}, подсказка трея — один раз. */
export function handleClose(deps: CloseDeps): CloseDecision {
  if (deps.quitting()) return "quit";
  if (deps.firstRun) {
    deps.preventDefault();
    deps.minimize();
    return "minimize";
  }
  const running = deps.running();
  if (deps.background === false && !running) return "quit";
  const decision = decideClose(deps.platform, running || (deps.scheduled ? 1 : 0));
  if (decision === "quit") return decision;
  deps.preventDefault();
  deps.hide();
  if (decision === "hide-to-tray") {
    deps.toTray();
    if (!deps.hintShown()) {
      deps.showHint(TRAY_HINT);
      deps.markHintShown();
    }
  }
  return decision;
}

/** Проверяем только при закрытии простаивающего окна Windows. Если соединение
 * временно пропало, безопаснее оставить значок и возможность явного выхода. */
export async function closeWindow(
  deps: CloseDeps,
  options: {
    active?: (() => Promise<boolean>) | undefined;
    current: () => boolean;
    quit: () => void;
  },
): Promise<void> {
  if (deps.quitting()) return;
  if (
    deps.firstRun ||
    deps.running() ||
    (deps.platform === "darwin" && deps.background !== false)
  ) {
    handleClose(deps);
    return;
  }
  if (deps.platform !== "darwin" && deps.platform !== "win32") {
    handleClose(deps);
    return;
  }
  deps.preventDefault();
  const scheduled =
    deps.background !== false && options.active ? await options.active().catch(() => true) : false;
  if (!options.current() || deps.quitting()) return;
  const result = handleClose({ ...deps, scheduled, preventDefault: () => {} });
  if (result === "quit") options.quit();
}

// --- Единственное окно ---

/**
 * Решения «показать окно» с учётом стартового ожидания сервера (≤1,5 с до первого окна).
 * Пока старт не закончился, запросы (второй запуск, щелчок по уведомлению, док, трей) только
 * запоминаются — иначе каждый создал бы своё окно; первое окно создаётся ровно один раз.
 */
export class WindowGate {
  private starting = true;
  private showRequested = false;

  /** Запрос показать окно: `defer` — идёт старт, `show` — показать имеющееся, `create` — нет окна. */
  request(hasWindow: boolean): "defer" | "show" | "create" {
    if (this.starting) {
      this.showRequested = true;
      return "defer";
    }
    return hasWindow ? "show" : "create";
  }

  /** Старт закончился: создать ли первое окно и был ли за время старта запрос показа. */
  started(hasWindow: boolean): { create: boolean; show: boolean } {
    if (!this.starting) return { create: false, show: false };
    this.starting = false;
    const show = this.showRequested;
    this.showRequested = false;
    return { create: !hasWindow, show };
  }
}

// --- Выход ---

/** Сколько ждать остановки сервера при выходе: выход никогда не виснет. */
export const QUIT_TIMEOUT_MS = 5000;

/**
 * Заняты ли на сервере задачи (CLI/TUI тоже): по списку всех сессий. Список не получен —
 * считаем занятым: лучше оставить сервер жить, чем оборвать чужую работу.
 */
export async function serverBusy(
  list: () => Promise<ReadonlyArray<{ status: string }>>,
): Promise<boolean> {
  try {
    return (await list()).some((row) => WORKING_STATUSES.has(row.status));
  } catch {
    return true;
  }
}

/**
 * Остановить свой простаивающий сервер при выходе (`stopIfOurs`), не дольше `timeoutMs`.
 * Проверка занятости уложилась не вовремя — сервер не трогаем.
 */
export async function quitServer(
  supervisor: Pick<ServerSupervisor, "stopIfOurs" | "stopHealthLoop">,
  list: () => Promise<ReadonlyArray<{ status: string }>>,
  timeoutMs: number = QUIT_TIMEOUT_MS,
  log: (message: string) => void = () => {},
): Promise<void> {
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      expired = true;
      resolve();
    }, timeoutMs);
  });
  const busyOrLate = async () => {
    const busy = await Promise.race([serverBusy(list), deadline.then(() => true)]);
    return busy || expired;
  };
  try {
    const stop = supervisor.stopIfOurs(busyOrLate).catch((err: unknown) => {
      log(`остановка сервера при выходе: ${err instanceof Error ? err.message : String(err)}`);
    });
    await Promise.race([stop, deadline]);
  } finally {
    clearTimeout(timer);
    supervisor.stopHealthLoop();
  }
}
