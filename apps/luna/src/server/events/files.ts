import { createHash } from "node:crypto";
import { csvRecords, detectSeparator } from "@luna/protocol";
import { fileText } from "./files-text.ts";
import {
  allowedName,
  type FileSource,
  fileSelection,
  MAX_FILES,
  missing,
  version,
} from "./files-workspace.ts";
import { type EventItem, EventProblem, type Observation, type ScanOptions } from "./types.ts";

const MAX_CURSOR = 128 * 1024;
const MAX_ITEMS = 5;
const TIMEOUT_MS = 8_000;
const HASH = /^[\w-]{43}$/;
type Change = "created" | "changed";
interface FileOptions extends ScanOptions {
  capture?: "file" | "table";
}
export interface FileItem extends EventItem {
  path: string;
  change?: FileSource["event"];
  detached?: boolean;
  row?: Record<string, string>;
  rowId?: string;
}
interface ReadyFile {
  path: string;
  id: string;
  detached?: boolean;
  change?: Change;
}
interface Snapshot {
  legacy?: boolean;
  files: Map<string, { id: string; pending?: Change }>;
  ready: ReadyFile[];
  denied: Set<string>;
}
type Selection = Awaited<ReturnType<typeof fileSelection>>;

/** Незнакомая версия, повреждение или другая папка требуют нового исходного снимка. */
function restore(
  cursor: string | undefined,
  selection: Pick<Selection, "scope" | "includes">,
): Snapshot | undefined {
  if (!cursor || cursor.length > MAX_CURSOR || Buffer.byteLength(cursor) > MAX_CURSOR) return;
  try {
    const data = JSON.parse(cursor);
    const legacy = data?.v === 1;
    const denied = data?.denied === undefined ? [] : data.denied;
    if (
      (!legacy && data?.v !== 2) ||
      data.scope !== selection.scope ||
      !Array.isArray(data.files) ||
      data.files.length > 2 * MAX_FILES ||
      !Array.isArray(denied) ||
      denied.length > MAX_FILES ||
      !denied.every((hash: unknown) => typeof hash === "string" && HASH.test(hash))
    )
      return;
    const snapshot: Snapshot = { legacy, files: new Map(), ready: [], denied: new Set(denied) };
    for (const row of data.files) {
      if (!Array.isArray(row) || row.length < 2 || row.length > 3) return;
      const [path, id, pending] = row;
      if (
        typeof path !== "string" ||
        !selection.includes(path) ||
        typeof id !== "string" ||
        !HASH.test(id)
      )
        return;
      if (pending === (legacy ? "deleted" : "detached")) {
        snapshot.ready.push({ path, id, detached: true });
        continue;
      }
      if (snapshot.files.has(path)) return;
      if (!legacy && pending === "ready") snapshot.ready.push({ path, id });
      else if (pending !== undefined && pending !== "created" && pending !== "changed") return;
      snapshot.files.set(path, pending && pending !== "ready" ? { id, pending } : { id });
    }
    if (snapshot.files.size > MAX_FILES || snapshot.ready.length > MAX_FILES) return;
    return snapshot;
  } catch {
    return;
  }
}

/** При переключении владельца запрещён обычный откат к пустому снимку. */
export function fileRemainder(cursor: string) {
  const scope: unknown = JSON.parse(cursor)?.scope;
  const saved =
    typeof scope === "string" &&
    HASH.test(scope) &&
    restore(cursor, {
      scope,
      includes: (path) => path.length <= 1024 && path.split("/").every(allowedName),
    });
  if (!saved) throw new EventProblem("Неизвестный формат снимка файлов.");
  const items = saved.ready.map(({ id, path, detached }) => ({
    id,
    path,
    state: saved.legacy ? "deleted" : detached ? "detached" : "ready",
  }));
  for (const [path, { id, pending }] of saved.files) {
    if (pending) items.push({ id, path, state: pending });
  }
  return items;
}

function encode(scope: string, snapshot: Snapshot) {
  // Готовая версия хранится один раз. Только после замены пути у него две записи.
  const files: string[][] = [];
  const queued = new Set<string>();
  for (const { path, id, detached } of snapshot.ready) {
    files.push([path, id, snapshot.legacy ? "deleted" : detached ? "detached" : "ready"]);
    if (!detached) queued.add(path);
  }
  for (const [path, { id, pending }] of snapshot.files) {
    if (!queued.has(path)) files.push(pending ? [path, id, pending] : [path, id]);
  }
  const denied = snapshot.denied.size ? [...snapshot.denied].sort() : undefined;
  const cursor = JSON.stringify({ v: snapshot.legacy ? 1 : 2, scope, files, denied });
  if (
    snapshot.ready.length > MAX_FILES ||
    snapshot.denied.size > MAX_FILES ||
    Buffer.byteLength(cursor) > MAX_CURSOR
  )
    throw new EventProblem("Список файлов слишком велик. Уточните папку или шаблон.");
  return cursor;
}

/** Сначала выдаём стабильные версии в порядке ожидания, затем добавляем новые. */
function selectFiles(
  event: FileSource["event"],
  previous: Snapshot | undefined,
  current: Map<string, string>,
  preview: boolean,
  pathHash: Selection["pathHash"],
) {
  const next: Snapshot = { files: new Map(), ready: [], denied: new Set() };
  const ready: ReadyFile[] = [];
  if (previous && !preview) {
    ready.push(...previous.ready);
    for (const [path, old] of previous.files) {
      if (!old.pending || (event !== "written" && event !== old.pending)) continue;
      if (current.get(path) === old.id) ready.push({ path, id: old.id, change: old.pending });
    }
  }

  for (const [path, id] of [...current].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (preview) {
      ready.push({ id, path });
      if (ready.length >= MAX_ITEMS) break;
      continue;
    }
    const old = previous?.files.get(path);
    let pending: Change | undefined;
    if (previous && old?.id !== id) {
      // Дозапись меняет ожидаемую версию нового файла, но сохраняет вид события.
      if (!old) {
        if (!previous.denied.size || !previous.denied.has(pathHash(path))) pending = "created";
      } else if (old.pending === "created") pending = "created";
      else if (event === "written" || event === "changed") pending = "changed";
    }
    next.files.set(path, pending ? { id, pending } : { id });
  }
  return { next, ready };
}

/** Запрет действует до конца прохода. При возврате доступа берём новую исходную версию. */
function fileAccess(check: ScanOptions["canRead"], pathHash: Selection["pathHash"]) {
  const denied = new Set<string>();
  function canRead(path: string) {
    if (!check) return true;
    if (denied.size && denied.has(pathHash(path))) return false;
    if (check(path)) return true;
    denied.add(pathHash(path));
    if (denied.size > MAX_FILES)
      throw new EventProblem("Слишком много файлов или подпапок. Уточните папку или шаблон.");
    return false;
  }

  // После всех чтений принимаем одно решение по пути для снимка, очереди и выдачи.
  function filter(saved: Snapshot | undefined, items: FileItem[]) {
    if (!check) return items;
    const allowed = new Set(saved?.files.keys());
    for (const { path } of saved?.ready ?? []) allowed.add(path);
    for (const { path } of items) allowed.add(path);
    for (const path of allowed) {
      if (canRead(path)) continue;
      allowed.delete(path);
      if (saved?.files.delete(path)) saved.denied.add(pathHash(path));
    }
    if (saved) saved.ready = saved.ready.filter(({ path }) => allowed.has(path));
    return items.filter(({ path }) => allowed.has(path));
  }
  return { denied, canRead, filter };
}

/** Строки сравниваются как мультимножество. Порядок в файле не создаёт событие. */
async function tableRows(
  workspace: Selection["workspace"],
  file: FileItem,
  previous: readonly string[],
  options: ScanOptions,
  baseline: boolean,
) {
  const text = await fileText(workspace, file.path, file.id, options);
  if (text === undefined || file.detached)
    throw new EventProblem("Не удалось прочитать таблицу CSV.");
  const csv = text.replace(/^\uFEFF/, "");
  const reader = csvRecords(csv, detectSeparator(csv, file.path.toLowerCase().endsWith(".tsv")));
  const head = reader.next();
  const names = head.done ? [] : head.value.cells.map((c) => c.trim());
  if (
    !names.length ||
    names.some((n) => !n || n === "__proto__") ||
    new Set(names).size !== names.length
  )
    throw new EventProblem("Нужны непустые заголовки CSV без повторов.");
  const seen = new Set(previous);
  const counts = new Map<string, number>();
  const items: FileItem[] = [];
  const hashes: string[] = [];
  for (const { cells } of reader) {
    if (cells.length !== names.length) throw new EventProblem("Неверное число столбцов CSV.");
    const hash = createHash("sha256")
      .update(JSON.stringify([names, cells]))
      .digest("base64url");
    const index = counts.get(hash) ?? 0;
    counts.set(hash, index + 1);
    const rowId = `${hash}.${index}`;
    hashes.push(rowId);
    if (!baseline && !seen.has(rowId)) {
      const row = Object.fromEntries(names.map((name, i) => [name, cells[i] ?? ""]));
      items.push({ ...file, row, rowId });
    }
    if (hashes.length > 10000) throw new EventProblem("Слишком много строк в таблице.");
  }
  return { hashes, items };
}

async function observe(
  source: FileSource,
  selection: Selection,
  cursor: string | undefined,
  options: FileOptions,
): Promise<Observation> {
  const { preview, signal, needText } = options;
  const { workspace, pathHash } = selection;
  const table = options.capture === "table";
  const tables = table && cursor ? JSON.parse(cursor) : undefined;
  if (tables && (tables.v !== 1 || !Array.isArray(tables.rows)))
    throw new EventProblem("Неизвестный формат снимка таблиц.");
  const previous = restore(tables?.files ?? cursor, selection);
  if (options.capture && cursor !== undefined && !previous)
    throw new EventProblem("Снимок файлов не соответствует источнику.");
  const { denied, canRead, filter } = fileAccess(options.canRead, pathHash);
  const guarded = { ...options, canRead };
  const current = new Map<string, string>();
  for (const [path, info] of await selection.collect(guarded)) {
    const id = version(path, info);
    // Сопоставляем снимок v1 с тем же stat, без повторного обхода и ложных изменений.
    if (previous?.legacy && !preview) {
      const old = previous.files.get(path);
      if (old && old.id === version(path, info, true)) old.id = id;
    }
    current.set(path, id);
  }
  const { next, ready } = selectFiles(source.event, previous, current, preview, pathHash);
  next.denied = denied;

  if (!preview && source.event === "deleted" && previous) {
    for (const [path, old] of previous.files) {
      signal.throwIfAborted();
      if (current.has(path) || old.pending === "created" || !canRead(path)) continue;
      if (await missing(workspace, path)) ready.push({ path, id: old.id, detached: true });
    }
  }

  const items: FileItem[] = [];
  for (const candidate of ready) {
    signal.throwIfAborted();
    const { path, id } = candidate;
    if (!canRead(path)) continue;
    // Уже подтверждённую версию выдаём по имени, даже если путь исчез или занят заново.
    if (current.get(path) !== id) candidate.detached = true;
    if (!options.capture && items.length >= MAX_ITEMS) {
      next.ready.push(candidate);
      continue;
    }
    const item: FileItem = { id, label: path, path };
    if (options.capture) {
      item.change = candidate.change ?? source.event;
      if (candidate.detached && source.event !== "deleted") item.detached = true;
    }
    if (source.event === "deleted") {
      if (!preview) {
        item.id = `deleted:${id}`;
        item.removed = true;
      }
    } else if (needText && !candidate.detached) {
      const text = await fileText(workspace, path, id, guarded);
      if (text !== undefined) item.text = text;
    }
    items.push(item);
  }

  let rows: Map<string, string[]> | undefined;
  let observed = items;
  if (table) {
    rows = new Map<string, string[]>(tables?.rows);
    for (const path of rows.keys()) if (!current.has(path)) rows.delete(path);
    observed = [];
    const candidates = previous
      ? items
      : Array.from(current, ([path, id]) => ({ id, path, label: path }));
    for (const file of candidates) {
      const parsed = await tableRows(
        workspace,
        file,
        rows.get(file.path) ?? [],
        guarded,
        !previous,
      );
      rows.set(file.path, parsed.hashes);
      observed.push(...parsed.items);
      if (observed.length > 10000) throw new EventProblem("Слишком много новых строк в таблицах.");
    }
  }
  const saved = preview ? previous : next;
  const visible = filter(saved, observed);
  const result: Observation = {
    cursor: saved ? encode(selection.scope, saved) : "{}",
    items: visible,
  };
  if (rows) {
    for (const path of rows.keys()) if (!next.files.has(path)) rows.delete(path);
    result.cursor = JSON.stringify({ v: 1, files: result.cursor, rows: [...rows] });
  }
  if (preview && source.event === "deleted" && needText && visible.length)
    result.detail = "При удалении проверяется только имя файла.";
  else if (needText && visible.some((item) => !item.removed && item.text === undefined))
    result.detail = "Текст части файлов недоступен. Для них проверено только имя.";
  return result;
}

/** Один проход по доверенному проекту. Между проходами сохраняется только cursor. */
export async function scanFiles(
  root: string,
  source: FileSource,
  cursor: string | undefined,
  options: FileOptions,
): Promise<Observation> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const signal = AbortSignal.any([options.signal, timeout]);
  try {
    signal.throwIfAborted();
    const selection = await fileSelection(root, source);
    const result = await observe(source, selection, cursor, { ...options, signal });
    signal.throwIfAborted();
    return result;
  } catch (error) {
    if (options.signal.aborted) throw new EventProblem("Проверка файлов отменена.");
    if (timeout.aborted) throw new EventProblem("Истекло время проверки файлов. Уточните папку.");
    if (error instanceof EventProblem) throw error;
    throw new EventProblem("Не удалось проверить файлы. Проверьте папку проекта и права доступа.");
  }
}
