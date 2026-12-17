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
  const decision = decideClose(deps.platform, deps.running());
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

// --- Значок трея ---

/** Заливка и контур значка трея (BGRA): светлая луна с тёмной обводкой. */
const TRAY_FILL = [0xf4, 0xf0, 0xee] as const;
const TRAY_EDGE = [0x40, 0x2a, 0x2e] as const;

/**
 * Значок трея без файлов и сети (настоящие значки — в задаче 11): полумесяц на прозрачном
 * фоне, сырые пиксели BGRA `size`×`size` для `nativeImage.createFromBitmap`. Светлая заливка
 * с тёмным контуром видна и на тёмной, и на светлой панели задач (трей — только Windows/Linux;
 * на macOS значка нет, приложение живёт в доке).
 */
export function trayBitmap(size: number): Buffer {
  const buf = Buffer.alloc(size * size * 4);
  const c = size / 2;
  const r = size / 2 - 1;
  const cutX = c + size * 0.25;
  const cutY = c - size * 0.19;
  const cutR = size * 0.34;
  const edgeWidth = Math.max(1, size / 16);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      const toEdge = r - Math.hypot(px - c, py - c);
      const toCut = Math.hypot(px - cutX, py - cutY) - cutR;
      if (toEdge < 0 || toCut < 0) continue;
      const i = (y * size + x) * 4;
      const [b, g, red] = Math.min(toEdge, toCut) < edgeWidth ? TRAY_EDGE : TRAY_FILL;
      buf[i] = b;
      buf[i + 1] = g;
      buf[i + 2] = red;
      buf[i + 3] = 0xff;
    }
  }
  return buf;
}
