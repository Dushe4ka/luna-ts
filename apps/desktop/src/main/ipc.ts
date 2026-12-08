// Обработчики моста в главном процессе. Правило R1: рантайм-импорта `electron` нет —
// `ipcMain`, `shell`, `dialog`, `clipboard` подставляет index.ts.
import type { Dirent } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { IPC, type ServerConnection, type ServerState } from "../shared/bridge.ts";
import { IGNORED_DIRS } from "./ignored.ts";
import { isWithin } from "./paths.ts";

/** Не больше стольких совпадений в подсказке `@`. */
export const LIST_LIMIT = 50;
/** Глубина поиска: число компонентов относительного пути файла. */
export const LIST_DEPTH = 6;
/** Сколько записей каталога просмотреть в худшем случае (огромные деревья). */
const LIST_SCAN_LIMIT = 20_000;
/** Сколько ждать `GET /settings` при открытии ссылки. */
const SETTINGS_TIMEOUT_MS = 2000;

/** Совпадение по префиксу пути или имени файла, без учёта регистра. */
function matches(relPath: string, needle: string): boolean {
  if (needle === "") return true;
  const lower = relPath.toLowerCase();
  const name = lower.slice(lower.lastIndexOf("/") + 1);
  return lower.startsWith(needle) || name.startsWith(needle);
}

/**
 * Файлы для подсказки `@`: относительные пути (через `/`) внутри `workdir`, по префиксу,
 * не больше {@link LIST_LIMIT}, не глубже {@link LIST_DEPTH}, без `IGNORED_DIRS`.
 * Симлинк наружу пропускается (проверка по realpath), по ссылкам на каталоги не идём.
 */
export async function listFiles(workdir: string, prefix: string): Promise<string[]> {
  if (!isAbsolute(workdir)) return [];
  const needle = prefix.replaceAll("\\", "/").toLowerCase();
  if (needle.split("/").includes("..")) return [];
  let root: string;
  try {
    root = await realpath(workdir);
  } catch {
    return [];
  }
  const out: string[] = [];
  let scanned = 0;
  // обход в ширину: сначала мелкие пути
  const queue: Array<{ dir: string; rel: string; depth: number }> = [
    { dir: root, rel: "", depth: 1 },
  ];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const { dir, rel, depth } = next;
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (out.length >= LIST_LIMIT || ++scanned > LIST_SCAN_LIMIT) return out;
      const relPath = rel === "" ? entry.name : `${rel}/${entry.name}`;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name) && depth < LIST_DEPTH) {
          queue.push({ dir: abs, rel: relPath, depth: depth + 1 });
        }
        continue;
      }
      if (entry.isSymbolicLink()) {
        try {
          const target = await realpath(abs);
          if (target === root || !isWithin(target, root) || !(await stat(target)).isFile())
            continue;
        } catch {
          continue;
        }
      } else if (!entry.isFile()) {
        continue;
      }
      if (matches(relPath, needle)) out.push(relPath);
    }
  }
  return out;
}

/** Длиннее путь из карточки подтверждения не бывает: прочее — мусор. */
const MAX_PATH_LENGTH = 4096;

/**
 * Есть ли уже файл `path` (относительный — от `workdir`) — для карточки подтверждения
 * записи: «создать» или «перезаписать». Отвечает только про файлы внутри `workdir` (и
 * лексически, и по realpath): про пути снаружи — `null`, окно не узнаёт ничего о диске вне
 * проекта. Ошибка чтения — тоже `null` («неизвестно»).
 */
export async function fileExists(workdir: string, path: string): Promise<boolean | null> {
  if (!isAbsolute(workdir) || path === "" || path.length > MAX_PATH_LENGTH) return null;
  let root: string;
  try {
    root = await realpath(workdir);
  } catch {
    return null;
  }
  // лексически — от исходной папки и от её realpath: `..` наружу отсекается сразу
  const target = resolve(workdir, path);
  if (!isWithin(target, workdir) && !isWithin(target, root)) return null;
  let real: string;
  try {
    real = await realpath(target);
  } catch (err) {
    // файла нет — запись его создаст; иное (нет прав и т. п.) — неизвестно
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? false : null;
  }
  if (real === root || !isWithin(real, root)) return null;
  try {
    return (await stat(real)).isFile();
  } catch {
    return null;
  }
}

export interface ExternalDeps {
  /** Включён ли офлайн-режим (сервер, `GET /settings`). */
  offline(): Promise<boolean>;
  openExternal(url: string): Promise<void>;
  writeClipboard(text: string): void;
}

const EXTERNAL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/** Внешняя ссылка: онлайн — системный браузер, офлайн — только копия в буфер обмена. */
export async function openExternal(url: string, deps: ExternalDeps): Promise<"opened" | "copied"> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Некорректная ссылка");
  }
  if (!EXTERNAL_PROTOCOLS.has(parsed.protocol)) throw new Error("Ссылка этого вида не открывается");
  if (await deps.offline()) {
    deps.writeClipboard(url);
    return "copied";
  }
  await deps.openExternal(url);
  return "opened";
}

type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Офлайн ли сервер (`GET /settings`, поле `offline`). Сервер недоступен или ответ непонятен —
 * считаем офлайном: лучше скопировать ссылку, чем выйти в сеть против настройки.
 */
export async function serverOffline(
  conn: ServerConnection | null,
  fetchFn: FetchFn = (url, init) => fetch(url, init),
): Promise<boolean> {
  if (conn === null) return true;
  try {
    const resp = await fetchFn(`${conn.url}/settings`, {
      headers: { Authorization: `Bearer ${conn.token}` },
      signal: AbortSignal.timeout(SETTINGS_TIMEOUT_MS),
    });
    if (!resp.ok) return true;
    const data: unknown = await resp.json();
    return !(typeof data === "object" && data !== null && "offline" in data && !data.offline);
  } catch {
    return true;
  }
}

/** Минимум от `ipcMain`; `E` — событие (в Electron — `IpcMainInvokeEvent`). */
export interface IpcMainLike<E = unknown> {
  handle(channel: string, listener: (event: E, ...args: unknown[]) => unknown): void;
}

/** Реализация моста в главном процессе (собирает index.ts). */
export interface MainBridge {
  /** Текущее подключение; `null` — сервер не готов. */
  server(): ServerConnection | null;
  serverState(): ServerState;
  retryServer(): Promise<void>;
  /** «Остановить другую версию»: надзор сам проверяет, что сейчас `busy-other`. */
  replaceServer(): Promise<void>;
  pickFolder(): Promise<string | null>;
  openPath(path: string): Promise<void>;
  openExternal(url: string): Promise<"opened" | "copied">;
  listFiles(workdir: string, prefix: string): Promise<string[]>;
  fileExists(workdir: string, path: string): Promise<boolean | null>;
}

/** Строковый аргумент из renderer: всё прочее — ошибка, обработчик не вызывается. */
function str(value: unknown, name: string): string {
  if (typeof value !== "string") throw new TypeError(`${name}: ожидается строка`);
  return value;
}

/**
 * Зарегистрировать каналы-запросы моста (`IPC.serverState` — рассылка, не запрос).
 * Запрос от недоверенного отправителя (`isTrusted` — главный кадр своего окна) отклоняется
 * до вызова моста.
 */
export function registerIpc<E>(
  ipc: IpcMainLike<E>,
  bridge: MainBridge,
  isTrusted: (event: E) => boolean,
): void {
  const handle = (channel: string, fn: (...args: unknown[]) => unknown) =>
    ipc.handle(channel, (event, ...args) => {
      if (!isTrusted(event)) throw new Error(`${channel}: недоверенный отправитель`);
      return fn(...args);
    });
  handle(IPC.server, () => {
    const conn = bridge.server();
    if (conn === null) throw new Error("Сервер Luna ещё не готов");
    return conn;
  });
  handle(IPC.getServerState, () => bridge.serverState());
  handle(IPC.retryServer, () => bridge.retryServer());
  handle(IPC.replaceServer, () => bridge.replaceServer());
  handle(IPC.pickFolder, () => bridge.pickFolder());
  handle(IPC.openPath, (path) => bridge.openPath(str(path, "path")));
  handle(IPC.openExternal, (url) => bridge.openExternal(str(url, "url")));
  handle(IPC.listFiles, (workdir, prefix) =>
    bridge.listFiles(str(workdir, "workdir"), str(prefix, "prefix")),
  );
  handle(IPC.fileExists, (workdir, path) =>
    bridge.fileExists(str(workdir, "workdir"), str(path, "path")),
  );
}

/** Минимум от `ipcMain` для односторонних сообщений (`send` из renderer). */
export interface IpcMainOnLike<E = unknown> {
  on(channel: string, listener: (event: E, ...args: unknown[]) => void): unknown;
}

/** Длиннее id сессии не бывает: прочее — мусор, а не id. */
const MAX_ID_LENGTH = 256;

/**
 * Какая задача открыта в окне (`IPC.setOpenTask`, без ответа): уведомитель не шлёт
 * уведомлений о ней, пока окно в фокусе. Недоверенный отправитель и не строка/`null` —
 * сообщение отбрасывается.
 */
export function registerOpenTask<E>(
  ipc: IpcMainOnLike<E>,
  setOpenTask: (id: string | null) => void,
  isTrusted: (event: E) => boolean,
): void {
  ipc.on(IPC.setOpenTask, (event, id) => {
    if (!isTrusted(event)) return;
    if (id === null || (typeof id === "string" && id.length <= MAX_ID_LENGTH)) setOpenTask(id);
  });
}
