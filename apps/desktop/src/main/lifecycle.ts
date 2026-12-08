// Жизненный цикл окна: закрытие в док/трей, размер и положение окна, выход с остановкой
// своего сервера. Правило R1: рантайм-импорта `electron` нет — объекты подставляет index.ts.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ServerSupervisor } from "./server.ts";

export type CloseDecision = "hide-to-dock" | "hide-to-tray" | "quit";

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

// --- Файлы состояния в userData ---

/** JSON-объект из файла; нет файла или мусор — пустой объект. */
export function readJson(file: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** Записать JSON атомарно (временный файл и переименование); ошибки молча. */
export function writeJson(file: string, value: unknown): void {
  const tmp = `${file}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(tmp, JSON.stringify(value, null, 2));
    renameSync(tmp, file);
  } catch {
    // состояние окна не критично: в худшем случае откроется размер по умолчанию
  }
}

// --- Размер и положение окна ---

export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized: boolean;
}

/** Рабочая область монитора (минимум от Electron `Display`). */
export interface DisplayArea {
  workArea: Bounds;
}

export const MIN_WIDTH = 720;
export const MIN_HEIGHT = 520;
export const DEFAULT_WINDOW: Readonly<WindowState> = Object.freeze({
  width: 1100,
  height: 760,
  maximized: false,
});

/** Сколько окна должно быть видно на мониторе, чтобы за него можно было взяться. */
const VISIBLE_W = 100;
const VISIBLE_H = 40;

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * Окно можно восстановить на этих мониторах: размер не меньше минимального, верхняя кромка
 * (заголовок) лежит на каком-то мониторе и видно хотя бы {@link VISIBLE_W}×{@link VISIBLE_H}.
 */
export function validBounds(b: Bounds, displays: readonly DisplayArea[]): boolean {
  if (![b.x, b.y, b.width, b.height].every(finite)) return false;
  if (b.width < MIN_WIDTH || b.height < MIN_HEIGHT) return false;
  return displays.some(({ workArea: a }) => {
    const w = Math.min(b.x + b.width, a.x + a.width) - Math.max(b.x, a.x);
    const h = Math.min(b.y + b.height, a.y + a.height) - Math.max(b.y, a.y);
    const titleOnScreen = b.y >= a.y && b.y <= a.y + a.height - VISIBLE_H;
    return w >= VISIBLE_W && h >= VISIBLE_H && titleOnScreen;
  });
}

/**
 * Сохранённое состояние окна; положение — только если оно видно на нынешних мониторах,
 * иначе размер по умолчанию (по центру). Развёрнутость сохраняется в любом случае.
 */
export function loadWindowState(file: string, displays: readonly DisplayArea[]): WindowState {
  const raw = readJson(file);
  const maximized = raw.maximized === true;
  const bounds = { x: raw.x, y: raw.y, width: raw.width, height: raw.height };
  if (
    [bounds.x, bounds.y, bounds.width, bounds.height].every(finite) &&
    validBounds(bounds as Bounds, displays)
  ) {
    return { ...(bounds as Bounds), maximized };
  }
  return { ...DEFAULT_WINDOW, maximized };
}

export function saveWindowState(file: string, state: Bounds & { maximized: boolean }): void {
  const { x, y, width, height, maximized } = state;
  writeJson(file, { x, y, width, height, maximized });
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
    await Promise.race([supervisor.stopIfOurs(busyOrLate).catch(() => {}), deadline]);
  } finally {
    clearTimeout(timer);
    supervisor.stopHealthLoop();
  }
}

// --- Значок трея ---

/**
 * Значок трея без файлов и сети (настоящие значки — в задаче 11): полумесяц на прозрачном
 * фоне, сырые пиксели BGRA `size`×`size` для `nativeImage.createFromBitmap`.
 */
export function trayBitmap(size: number): Buffer {
  const buf = Buffer.alloc(size * size * 4);
  const c = size / 2;
  const r = size / 2 - 1;
  const cutX = c + size * 0.25;
  const cutY = c - size * 0.19;
  const cutR = size * 0.34;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      const inMoon = Math.hypot(px - c, py - c) <= r;
      const inCut = Math.hypot(px - cutX, py - cutY) <= cutR;
      if (!inMoon || inCut) continue;
      const i = (y * size + x) * 4;
      // светло-серый: виден и на тёмной, и на светлой панели задач
      buf[i] = 0xd8;
      buf[i + 1] = 0xd8;
      buf[i + 2] = 0xd8;
      buf[i + 3] = 0xff;
    }
  }
  return buf;
}
