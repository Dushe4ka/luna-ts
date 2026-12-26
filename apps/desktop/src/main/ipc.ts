// Обработчики моста в главном процессе. Правило R1: рантайм-импорта `electron` нет —
// `ipcMain`, `shell`, `dialog`, `clipboard` подставляет index.ts.
import { randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { LunaClient } from "@luna/client";
import {
  type BackgroundPatch,
  type BackgroundSettings,
  IPC,
  isBackgroundPatch,
  isPluginSourceKind,
  type ResultDragHandle,
  type ServerConnection,
  type ServerState,
} from "../shared/bridge.ts";
import { DOCUMENT_BATCH } from "../shared/documents.ts";
import { createCanvasExporter } from "./canvas-export.ts";
import { type projectDocuments, validProjectRange } from "./documents.ts";
import { IGNORED_DIRS } from "./ignored.ts";
import { isWithin } from "./paths.ts";
import { createPluginSourcePicker, type PluginSourceDeps } from "./plugin-source.ts";
import { createProfileFiles, type ProfileDialogs } from "./profile-file.ts";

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
  /** Запрещено ли открытие этого адреса сервером. */
  offline(url: string): Promise<boolean>;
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
  if (await deps.offline(parsed.href)) {
    deps.writeClipboard(url);
    return "copied";
  }
  await deps.openExternal(parsed.href);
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
  target?: string,
): Promise<boolean> {
  if (conn === null) return true;
  try {
    const check = target !== undefined;
    const resp = await fetchFn(`${conn.url}/settings${check ? "/result" : ""}`, {
      ...(check ? { method: "POST", body: JSON.stringify({ url: target }) } : {}),
      redirect: "error",
      headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(SETTINGS_TIMEOUT_MS),
    });
    if (!resp.ok) return true;
    const data: unknown = await resp.json();
    if (typeof data !== "object" || data === null) return true;
    return check
      ? !("allowed" in data && data.allowed === true)
      : !("offline" in data && data.offline === false);
  } catch {
    return true;
  }
}

/** Минимум от `ipcMain`; `E` — событие (в Electron — `IpcMainInvokeEvent`). */
export interface IpcMainLike<E = unknown> {
  handle(channel: string, listener: (event: E, ...args: unknown[]) => unknown): void;
}

/** Реализация моста в главном процессе (собирает index.ts). */
export interface MainBridge<E = unknown>
  extends ReturnType<typeof projectDocuments>,
    PluginSourceDeps,
    ProfileDialogs {
  /** Текущее подключение; `null` — сервер не готов. */
  server(): ServerConnection | null;
  serverState(): ServerState;
  backgroundGet(): BackgroundSettings;
  backgroundSet(patch: BackgroundPatch): BackgroundSettings;
  retryServer(): Promise<void>;
  /** «Остановить другую версию»: надзор сам проверяет, что сейчас `busy-other`. */
  replaceServer(): Promise<void>;
  pickFolder(): Promise<string | null>;
  prepareResultExport(event: E, sessionId: string, id: string): Promise<ResultDragHandle>;
  saveResultAs(event: E, sessionId: string, id: string): Promise<"saved" | "cancelled">;
  startResultDrag(event: E, handle: string): boolean;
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
  bridge: MainBridge<E>,
  isTrusted: (event: E) => boolean,
): void {
  const handleEvent = (channel: string, fn: (event: E, ...args: unknown[]) => unknown) =>
    ipc.handle(channel, (event, ...args) => {
      if (!isTrusted(event)) throw new Error(`${channel}: недоверенный отправитель`);
      return fn(event, ...args);
    });
  const handle = (channel: string, fn: (...args: unknown[]) => unknown) =>
    handleEvent(channel, (_event, ...args) => fn(...args));
  handle(IPC.server, () => {
    const conn = bridge.server();
    if (conn === null) throw new Error("Сервер Luna ещё не готов");
    return conn;
  });
  handle(IPC.getServerState, () => bridge.serverState());
  handle(IPC.backgroundGet, (...args) => {
    if (args.length) throw new TypeError("Неожиданные параметры");
    return bridge.backgroundGet();
  });
  handle(IPC.backgroundSet, (...args) => {
    if (args.length !== 1 || !isBackgroundPatch(args[0])) throw new TypeError("Неверная настройка");
    return bridge.backgroundSet(args[0]);
  });
  handle(IPC.retryServer, () => bridge.retryServer());
  handle(IPC.replaceServer, () => bridge.replaceServer());
  handle(IPC.pickFolder, () => bridge.pickFolder());
  handleEvent(IPC.prepareResultExport, (event, sessionId, id) =>
    bridge.prepareResultExport(event, resultId(sessionId), resultId(id)),
  );
  handleEvent(IPC.saveResultAs, (event, sessionId, id) =>
    bridge.saveResultAs(event, resultId(sessionId), resultId(id)),
  );
  const pickSource = createPluginSourcePicker(bridge);
  handleEvent(IPC.choosePluginSource, (event, ...args) => {
    if (args.length !== 2 || !isPluginSourceKind(args[1])) throw new TypeError("Неверный источник");
    return pickSource(resultId(args[0]), args[1], () => isTrusted(event));
  });
  const profiles = createProfileFiles(bridge);
  handleEvent(IPC.exportProfileFile, (event, ...args) => {
    if (args.length !== 1) throw new TypeError("Ожидается только профиль");
    return profiles.exportProfileFile(args[0], () => isTrusted(event));
  });
  handleEvent(IPC.importProfileFile, (event, ...args) => {
    if (args.length) throw new TypeError("Импорт не принимает аргументы");
    return profiles.importProfileFile(() => isTrusted(event));
  });
  const exportCanvas = createCanvasExporter();
  handleEvent(IPC.exportCanvas, (event, request) =>
    exportCanvas(event, request, () => isTrusted(event)),
  );
  handleEvent(IPC.startResultDrag, (event, handle) =>
    bridge.startResultDrag(event, resultId(handle)),
  );
  handle(IPC.describeDocuments, (id, paths) => {
    if (
      !Array.isArray(paths) ||
      paths.length > DOCUMENT_BATCH ||
      !paths.every((p) => typeof p === "string")
    ) {
      throw new TypeError("Некорректный список документов");
    }
    return bridge.describeDocuments(resultId(id), paths, true);
  });
  handle(IPC.readProjectPreview, (id, path) =>
    bridge.readProjectPreview(resultId(id), str(path, "path")),
  );
  handle(IPC.projectPreviewInfo, (id, path) =>
    bridge.projectPreviewInfo(resultId(id), str(path, "path")),
  );
  handle(IPC.readProjectRange, (id, path, version, offset, length) => {
    if (
      typeof offset !== "number" ||
      typeof length !== "number" ||
      !validProjectRange(offset, length)
    ) {
      throw new TypeError("Некорректный диапазон документа");
    }
    return bridge.readProjectRange(
      resultId(id),
      str(path, "path"),
      str(version, "version"),
      offset,
      length,
    );
  });
  handle(IPC.openDocument, (id, path, action) => {
    if (action !== "open" && action !== "reveal") throw new TypeError("Недопустимое действие");
    return bridge.openDocument(resultId(id), str(path, "path"), action);
  });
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

function resultId(value: unknown): string {
  if (typeof value !== "string" || value.length > MAX_ID_LENGTH || !/^[\w-]+$/.test(value)) {
    throw new TypeError("Некорректный идентификатор результата или задачи");
  }
  return value;
}

const MAX_RESULT_BYTES = 100 * 1024 * 1024;
const RESULT_TIMEOUT_MS = 60_000;
const HANDLE_TTL_MS = 60 * 60 * 1000;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_PREFIX = "snapshot-";

interface ResultExportDeps {
  connection(): ServerConnection | null;
  cacheRoot: string;
  fetch?: FetchFn;
  now?: () => number;
}

interface ResultSource {
  connection: ServerConnection;
  contentUrl: string;
  name: string;
  size: number;
  version: number;
}

interface ResultHandle {
  file: string;
  connection: ServerConnection;
  expires: number;
}

function localServer(conn: ServerConnection | null): conn is ServerConnection {
  return conn !== null && /^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/.test(conn.url) && conn.token !== "";
}

function sameServer(a: ServerConnection, b: ServerConnection | null): boolean {
  return b !== null && a.url === b.url && a.token === b.token && a.version === b.version;
}

/** Имя для Finder/Explorer, включая случай экспорта Linux → Windows. */
function exportName(displayName: string): string {
  const leaf = displayName.split(/[\\/]/).at(-1) ?? "";
  const name = leaf
    .replace(/[<>:"|?*\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, "_")
    .trim()
    .replace(/[. ]+$/, "");
  if (name === "") return "Результат";
  const safe = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:[ .]|$)/i.test(name)
    ? `_${name}`
    : name;
  const extension = extname(safe);
  const suffix = Buffer.byteLength(extension) <= 40 ? extension : "";
  let base = "";
  for (const char of suffix ? safe.slice(0, -suffix.length) : safe) {
    if (Buffer.byteLength(base + char + suffix) > 220) break;
    base += char;
  }
  return (base + suffix).replace(/[. ]+$/, "");
}

async function* resultChunks(body: ReadableStream<Uint8Array>, size: number) {
  const reader = body.getReader();
  let seen = 0;
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      seen += chunk.value.byteLength;
      if (seen > size) throw new Error("Размер результата изменился");
      yield chunk.value;
    }
    if (seen !== size) throw new Error("Результат скачан не полностью");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Экспортирует только опубликованные снимки, полученные через авторизованные маршруты Luna. */
export class ResultExports {
  private readonly files = new Map<string, Promise<string>>();
  private readonly handles = new WeakMap<object, Map<string, ResultHandle>>();

  constructor(private readonly deps: ResultExportDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private async cacheRoot(): Promise<void> {
    await mkdir(this.deps.cacheRoot, { recursive: true, mode: 0o700 });
    if (!(await lstat(this.deps.cacheRoot)).isDirectory()) {
      throw new Error("Кэш экспорта Luna недоступен");
    }
    if (process.platform !== "win32") await chmod(this.deps.cacheRoot, 0o700);
  }

  /** Чистим только на старте. Снимок остаётся на диске после жеста и закрытия приложения. */
  async cleanOld(): Promise<void> {
    await this.cacheRoot();
    const entries = await readdir(this.deps.cacheRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith(CACHE_PREFIX)) continue;
      const path = join(this.deps.cacheRoot, entry.name);
      if ((await stat(path)).mtimeMs + CACHE_TTL_MS <= this.now()) {
        await rm(path, { recursive: true, force: true });
      }
    }
  }

  private async request(conn: ServerConnection, url: string): Promise<Response> {
    if (!sameServer(conn, this.deps.connection())) throw new Error("Соединение с Luna изменилось");
    const response = await (this.deps.fetch ?? fetch)(url, {
      headers: { Authorization: `Bearer ${conn.token}` },
      redirect: "error",
      signal: AbortSignal.timeout(RESULT_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error("Результат недоступен");
    }
    return response;
  }

  private async source(sessionId: string, id: string): Promise<ResultSource> {
    const conn = this.deps.connection();
    if (!localServer(conn)) throw new Error("Локальный сервер Luna недоступен");
    const session = resultId(sessionId);
    const material = resultId(id);
    const client = new LunaClient({
      baseUrl: conn.url,
      token: conn.token,
      fetch: (url, init) => (this.deps.fetch ?? fetch)(url, { ...init, redirect: "error" }),
    });
    const row = await client.getMaterial(session, material);
    if (
      row.sessionId !== session ||
      row.id !== material ||
      row.kind !== "result" ||
      row.status !== "ready" ||
      row.byteSize > MAX_RESULT_BYTES
    ) {
      throw new Error("Готовый результат не найден в этой задаче");
    }
    return {
      connection: conn,
      contentUrl: `${conn.url}/sessions/${session}/materials/${material}/content`,
      name: exportName(row.displayName),
      size: row.byteSize,
      version: row.createdAt,
    };
  }

  private async download(source: ResultSource, path: string): Promise<void> {
    const response = await this.request(source.connection, source.contentUrl);
    if (response.body === null) throw new Error("Отсутствует содержимое результата");
    try {
      await writeFile(path, resultChunks(response.body, source.size), { flag: "wx", mode: 0o600 });
    } finally {
      await response.body.cancel().catch(() => {});
    }
  }

  private async cache(source: ResultSource): Promise<string> {
    await this.cacheRoot();
    const dir = await mkdtemp(join(this.deps.cacheRoot, CACHE_PREFIX));
    const path = join(dir, source.name);
    try {
      await this.download(source, path);
      return path;
    } catch (err) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  async prepare(owner: object, sessionId: string, id: string): Promise<ResultDragHandle> {
    const source = await this.source(sessionId, id);
    const key = JSON.stringify([
      source.connection,
      source.contentUrl,
      source.version,
      source.size,
      source.name,
    ]);
    let pending = this.files.get(key);
    if (!pending) {
      pending = this.cache(source).catch((err) => {
        this.files.delete(key);
        throw err;
      });
      this.files.set(key, pending);
    }
    const file = await pending;
    const now = this.now();
    let handles = this.handles.get(owner);
    if (handles === undefined) {
      handles = new Map();
      this.handles.set(owner, handles);
    }
    for (const [handle, item] of handles) {
      if (item.expires <= now) handles.delete(handle);
    }
    const handle = randomUUID();
    const expiresAt = now + HANDLE_TTL_MS;
    handles.set(handle, { file, connection: source.connection, expires: expiresAt });
    return { handle, expiresAt };
  }

  dragPath(owner: object, handle: string): string | undefined {
    const item = this.handles.get(owner)?.get(handle);
    if (item && item.expires > this.now() && sameServer(item.connection, this.deps.connection())) {
      return item.file;
    }
  }

  async save(
    sessionId: string,
    id: string,
    choose: (name: string) => Promise<string | null>,
  ): Promise<"saved" | "cancelled"> {
    const source = await this.source(sessionId, id);
    const destination = await choose(source.name);
    if (destination === null) return "cancelled";
    if (!isAbsolute(destination)) throw new Error("Некорректный путь сохранения");
    const dir = await mkdtemp(join(dirname(destination), ".luna-export-"));
    const temporary = join(dir, "result");
    try {
      await this.download(source, temporary);
      await rename(temporary, destination);
      return "saved";
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
