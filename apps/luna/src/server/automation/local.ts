import { createHash } from "node:crypto";
import { linkSync, lstatSync, renameSync, unlinkSync } from "node:fs";
import { open } from "node:fs/promises";
import { extname, posix } from "node:path";
import {
  type AbsPath,
  DOCUMENT_LIMIT,
  type MaterialSegment,
  type PathLocks,
  sameSourceFile,
  sourceChunks,
  sourceEntry,
  type Workspace,
} from "@luna/core";
import {
  AutomationFileRef,
  type AutomationItem,
  type AutomationNode,
  type AutomationValue,
  detectSeparator,
  MAX_COLUMNS,
  MAX_RECORD,
  records,
} from "@luna/protocol";
import { sensitiveText } from "../../channels/attachment.ts";
import { extractSnapshot } from "../../materials/extract.ts";
import { isMaterialFormat, MaterialParserError } from "../../materials/process.ts";
import { allowedName, version } from "../events/files-workspace.ts";
import type { EventItem } from "../events/types.ts";
import { classifyFailure, type Failure, LocalError } from "./failures.ts";
import { matchesVersion } from "./file-version.ts";
import { readMail } from "./mail.ts";

type Fields = AutomationItem["fields"];
type Entry = Awaited<ReturnType<typeof sourceEntry>>;
export interface Step {
  node: Pick<AutomationNode, "type" | "nodeId" | "config">;
  input: AutomationItem;
  /** Результат resolveInputs. Строки повторно как выражения не интерпретируются. */
  inputs: Fields;
  attempt?: number;
}
export interface RunContext {
  workspace: Workspace;
  locks: PathLocks;
  signal: AbortSignal;
  preview?: boolean;
  resolveFile?: (file: AutomationFileRef) => string | undefined;
  ocrEnabled?: boolean;
  ocr?: (
    bytes: Buffer,
    format: "pdf" | "jpeg" | "png",
    page: number,
    signal: AbortSignal,
  ) => Promise<{ text: string; lowConfidence: boolean }>;
  log?: (text: string) => void;
}

export interface LocalChange {
  path: string;
  version: string;
  removed: boolean;
}
export type Outcome =
  | { status: "succeeded"; result: Fields; item: AutomationItem; changes: LocalChange[] }
  | { status: "failed" | "cancelled" | "uncertain"; failure: Failure };

/** Сравнивать с квитанциями своей цепочки до приёма события, в том числе при удалении. */
export function isOwnChange(
  changes: readonly LocalChange[],
  event: AutomationItem | EventItem | { path: string; version: string; removed?: boolean },
) {
  const fields = "fields" in event ? event.fields : event;
  const path = fields.path;
  const id =
    "fields" in event || "version" in event ? event.version : event.id.replace(/^deleted:/, "");
  return (
    typeof path === "string" &&
    changes.some(
      (change) =>
        change.path === path.replaceAll("\\", "/") &&
        matchesVersion(change.version, id) &&
        change.removed === (fields.removed === true),
    )
  );
}

function requiredText(value: AutomationValue | undefined) {
  if (typeof value !== "string") throw new LocalError("invalid_input");
  return value;
}

function localPath(raw: AutomationValue | undefined) {
  const path = requiredText(raw).replaceAll("\\", "/");
  if (path.length > 4096 || !path.split("/").every(allowedName)) throw new LocalError("denied");
  return path;
}

function reference(workspace: Workspace, path: string, id: string): AutomationFileRef {
  const hash = createHash("sha256")
    .update(JSON.stringify([workspace.root, path, id]))
    .digest("base64url");
  return { kind: "file", ref: `f_${hash}`, version: id };
}

function source({ input, inputs, node, attempt = 1 }: Step, ctx: RunContext) {
  const fields = input.fields;
  const explicit = inputs.path ?? node.config.path;
  const expected = inputs.expectedVersion ?? node.config.expectedVersion;
  const raw =
    inputs.file ??
    (explicit === undefined
      ? (fields.file ?? (input.files?.length === 1 ? input.files[0] : undefined))
      : undefined);
  if (raw !== undefined) {
    const parsed = AutomationFileRef.safeParse(raw);
    if (!parsed.success) throw new LocalError("invalid_input");
    const file = parsed.data;
    // У файла наблюдателя путь и версия есть в самом объекте. Для чужой
    // ссылки нужен серверный резолвер, строкой ref открывать файл нельзя.
    const original = AutomationFileRef.safeParse(fields.file);
    const fromItem =
      original.success &&
      original.data.ref === file.ref &&
      original.data.version === file.version &&
      input.version === file.version;
    if (expected !== undefined && expected !== file.version)
      throw new LocalError("version_conflict");
    const path = ctx.resolveFile ? ctx.resolveFile(file) : fromItem ? fields.path : undefined;
    if (path === undefined || (fromItem && (fields.removed || fields.detached)))
      throw new LocalError("missing");
    if (explicit !== undefined && localPath(explicit) !== localPath(path))
      throw new LocalError("invalid_input");
    return { path: localPath(path), expected: file.version, file };
  }
  const path = localPath(explicit ?? fields.path);
  const fromItem = typeof fields.path === "string" && path === fields.path.replaceAll("\\", "/");
  if (fromItem && (fields.removed || fields.detached)) throw new LocalError("missing");
  if (
    fromItem &&
    expected !== undefined &&
    input.version !== undefined &&
    input.version !== expected
  )
    throw new LocalError("version_conflict");
  const pinned = expected ?? (fromItem ? input.version : undefined);
  if (pinned === undefined && attempt > 1) throw new LocalError("version_conflict");
  return { path, expected: pinned, file: undefined };
}

function targets(
  step: Step,
  ctx: RunContext,
): {
  from?: ReturnType<typeof source>;
  path: string;
  expected?: AutomationValue | undefined;
} {
  const { node, inputs } = step;
  if (node.type === "move")
    return { from: source(step, ctx), path: localPath(inputs.to ?? node.config.to) };
  if (node.type === "csv") return source(step, ctx);
  return {
    path: localPath(inputs.path ?? node.config.path),
    expected: inputs.expectedVersion ?? node.config.expectedVersion,
  };
}

/** Для внешней проверки прав. Передавайте тот же неизменный снимок ссылок в runLocal. */
export function localPaths(step: Step, ctx: RunContext): { read: string[]; write: string[] } {
  const type = step.node.type;
  if (type === "ocr" || type === "read") return { read: [source(step, ctx).path], write: [] };
  if (type === "move" || type === "csv" || type === "write") {
    const { from, path } = targets(step, ctx);
    if (from) return { read: [from.path], write: [from.path, path] };
    return { read: type === "csv" ? [path] : [], write: [path] };
  }
  return { read: [], write: [] };
}

async function entryAt(workspace: Workspace, path: string) {
  try {
    return await sourceEntry(workspace, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code) throw error;
    throw new LocalError("denied");
  }
}
async function current(workspace: Workspace, path: string, expected?: AutomationValue) {
  const entry = await entryAt(workspace, path);
  if (!entry.info.isFile()) throw new LocalError("invalid_input");
  const id = version(path, entry.info);
  if (expected !== undefined && !matchesVersion(id, expected))
    throw new LocalError("version_conflict");
  return { entry, id };
}
async function snapshot(ctx: RunContext, entry: Entry) {
  if (entry.info.size > DOCUMENT_LIMIT) throw new LocalError("limit");
  const bytes = Buffer.alloc(entry.info.size);
  let offset = 0;
  try {
    for await (const chunk of sourceChunks(ctx.workspace, entry, ctx.signal)) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code) throw error;
    throw new LocalError("version_conflict");
  }
  return bytes;
}
async function unchanged(workspace: Workspace, entry: Entry) {
  if (!sameSourceFile(entry.info, (await entryAt(workspace, entry.rel)).info))
    throw new LocalError("version_conflict");
}

// Не переводим дробь в double до сравнения. Запятая и точка обозначают копейки.
function cents(raw: string, table: boolean) {
  const text = raw.trim().replace(/[\t\u00a0\u202f ]+/g, " ");
  if (!text) throw new LocalError("amount_missing");
  if (text.length > 128) throw new LocalError("invalid_input");
  const match =
    /^(\d{1,3}(?: \d{3})+|\d+)(?:[.,](\d{1,2}))?(?: *(₽|руб(?:л(?:ь|я|ей))?\.?|RUB)(?: *(\d{1,2}) *коп(?:ейка|ейки|еек)?\.?)?)?$/iu.exec(
      text,
    );
  if (!match) {
    if (/[^\d., ]/u.test(text) && !/(?:₽|руб|RUB)/iu.test(text)) throw new LocalError("currency");
    throw new LocalError("invalid_input");
  }
  if (!table && !match[3]) throw new LocalError("currency");
  if (match[2] && match[4]) throw new LocalError("invalid_input");
  const amount =
    Number(match[1]?.replaceAll(" ", "")) * 100 +
    Number(match[4] ?? (match[2] ?? "").padEnd(2, "0"));
  if (!Number.isSafeInteger(amount)) throw new LocalError("invalid_input");
  return amount;
}

function* tableAmounts(rows: Iterable<string[]>) {
  let index = -1;
  let width = 0;
  let currency = -1;
  for (const row of rows) {
    if (!width) {
      const labels = row.map((cell) => cell.trim().toLowerCase());
      index = labels.indexOf("сумма");
      if (index < 0) throw new LocalError("amount_missing");
      if (index !== labels.lastIndexOf("сумма")) throw new LocalError("amount_ambiguous");
      currency = labels.indexOf("валюта");
      if (currency !== labels.lastIndexOf("валюта")) throw new LocalError("currency");
      width = row.length;
    } else {
      if (row.length !== width) throw new LocalError("invalid_input");
      if (currency >= 0 && !/^(₽|руб\.?|RUB)$/iu.test(row[currency]?.trim() ?? ""))
        throw new LocalError("currency");
      yield cents(row[index] ?? "", true);
    }
  }
}
function* csvAmounts(text: string) {
  try {
    yield* tableAmounts(records(text, detectSeparator(text, false)));
  } catch (error) {
    if (error instanceof LocalError) throw error;
    throw new LocalError("corrupt");
  }
}

function* sheetAmounts(segments: MaterialSegment[]) {
  // В разреженной таблице пустые ячейки не представлены сегментами.
  // Привязываемся к букве столбца и листу, а не к порядковому номеру сегмента.
  let sheet = "";
  let row = "";
  let header = true;
  let column = "";
  let currency = "";
  let cells = new Map<string, string>();
  function finish() {
    if (header) {
      for (const [key, value] of cells) {
        const label = value.trim().toLowerCase();
        if (label === "сумма") {
          if (column) throw new LocalError("amount_ambiguous");
          column = key;
        }
        if (label === "валюта") {
          if (currency) throw new LocalError("currency");
          currency = key;
        }
      }
      header = false;
    } else if (column) {
      if (currency && !/^(₽|руб\.?|RUB)$/iu.test(cells.get(currency)?.trim() ?? ""))
        throw new LocalError("currency");
      return cents(cells.get(column) ?? "", true);
    }
  }
  for (const { locator, text } of segments) {
    const match = /^cell:([A-Z]+)(\d+):(.+)$/u.exec(locator);
    if (!match?.[1] || !match[2] || !match[3]) throw new LocalError("corrupt");
    if (sheet !== match[3] || row !== match[2]) {
      const amount = cells.size ? finish() : undefined;
      if (amount !== undefined) yield amount;
      cells = new Map();
      if (sheet !== match[3]) {
        sheet = match[3];
        header = true;
        column = "";
        currency = "";
      }
      row = match[2];
    }
    if (cells.has(match[1])) throw new LocalError("corrupt");
    cells.set(match[1], text);
  }
  const amount = finish();
  if (amount !== undefined) yield amount;
}

function* textAmounts(text: string) {
  for (const line of text.split(/[\r\n\f]/)) {
    const match = /^\s*сумма(?:\s*[:=]\s*|\s+|$)(.*)$/iu.exec(line);
    if (match) yield cents(match[1] ?? "", false);
  }
}

function contractAmounts(values: Iterable<number>) {
  let kopecks: number | undefined;
  for (const value of values) {
    if (kopecks !== undefined && kopecks !== value) throw new LocalError("amount_ambiguous");
    kopecks = value;
  }
  if (kopecks === undefined) throw new LocalError("amount_missing");
  return { kopecks, amount: kopecks / 100, overMillion: kopecks > 100_000_000 };
}

async function read(step: Step, ctx: RunContext, references: AutomationFileRef[]): Promise<Fields> {
  const { node, inputs } = step;
  if (node.type === "ocr" && !ctx.ocrEnabled) throw new LocalError("ocr_disabled");
  const { path, expected, file } = source(step, ctx);
  const { entry, id } = await current(ctx.workspace, path, expected);
  const result = { file: file ?? reference(ctx.workspace, path, id) };
  references.push(result.file);
  if (node.type === "read" && node.config.as === "file") return result;
  const ext = extname(path).slice(1).toLowerCase();
  const format = ext === "jpg" ? "jpeg" : ext;
  if (node.type === "read" && format === "eml") {
    const mail = readMail(await snapshot(ctx, entry));
    await unchanged(ctx.workspace, entry);
    return { ...result, ...mail };
  }
  if (!isMaterialFormat(format)) throw new LocalError("unsupported");
  const bytes = await snapshot(ctx, entry);
  let segments: MaterialSegment[] = [];
  let text: string;
  if (node.type === "ocr") {
    if (!ctx.ocr) throw new LocalError("ocr_unavailable");
    if (format !== "pdf" && format !== "png" && format !== "jpeg")
      throw new LocalError("unsupported");
    const page = inputs.page ?? node.config.page ?? 1;
    if (typeof page !== "number" || !Number.isSafeInteger(page) || page < 1)
      throw new LocalError("invalid_input");
    const recognized = await ctx.ocr(bytes, format, page, ctx.signal);
    if (recognized.lowConfidence) throw new LocalError("low_confidence");
    text = recognized.text;
  } else {
    try {
      segments = await extractSnapshot(bytes, format, ctx.signal);
    } catch (error) {
      if (
        error instanceof MaterialParserError &&
        error.code === "no_text" &&
        format === "pdf" &&
        !ctx.ocrEnabled
      )
        throw new LocalError("ocr_disabled");
      throw error;
    }
    text = segments.map((s) => s.text).join("\n");
    if (!text.trim() || segments.some((s) => s.locator.endsWith(":no_text")))
      throw new LocalError(ctx.ocrEnabled ? "no_text" : "ocr_disabled");
  }
  await unchanged(ctx.workspace, entry);
  if (!text.trim()) throw new LocalError("no_text");
  if (sensitiveText(text)) throw new LocalError("denied");
  if (node.config.extract !== "amount") return { ...result, text };
  const values =
    format === "csv"
      ? csvAmounts(text)
      : format === "xlsx"
        ? sheetAmounts(segments)
        : textAmounts(text);
  return { ...result, ...contractAmounts(values) };
}

function appendRow(bytes: Buffer, row: AutomationValue | undefined) {
  let text: string;
  let header: string[] | undefined;
  let separator: ReturnType<typeof detectSeparator>;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (text.includes("\0")) throw new LocalError("corrupt");
    separator = detectSeparator(text, false);
    for (const cells of records(text, separator)) {
      header ??= cells;
      if (cells.length !== header.length) throw new LocalError("corrupt");
    }
  } catch {
    throw new LocalError("corrupt");
  }
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  function line(cells: AutomationValue[]) {
    if (!cells.length || cells.length > MAX_COLUMNS) throw new LocalError("invalid_input");
    const encoded = cells
      .map((cell) => {
        if (cell !== null && typeof cell === "object") throw new LocalError("invalid_input");
        let value = String(cell ?? "");
        if (typeof cell === "string" && /^\s*[=+@-]/u.test(value)) value = `'${value}`;
        return !value || value.includes(separator) || /["\n\r]/.test(value)
          ? `"${value.replaceAll('"', '""')}"`
          : value;
      })
      .join(separator);
    if (encoded.length > MAX_RECORD) throw new LocalError("limit");
    return encoded + newline;
  }
  let suffix = text && !/[\r\n]$/.test(text) ? newline : "";
  if (Array.isArray(row)) {
    if (header && row.length !== header.length) throw new LocalError("invalid_input");
    suffix += line(row);
  } else {
    if (!row || typeof row !== "object") throw new LocalError("invalid_input");
    const entries = new Map(Object.entries(row));
    if (!header) {
      header = [...entries.keys()];
      suffix += line(header);
    }
    if (
      header.length !== entries.size ||
      new Set(header).size !== header.length ||
      header.some((key) => !entries.has(key))
    )
      throw new LocalError("invalid_input");
    suffix += line(header.map((key) => entries.get(key) ?? null));
  }
  return Buffer.concat([bytes, Buffer.from(suffix)]);
}

async function destination(workspace: Workspace, path: string) {
  const parent = await entryAt(workspace, posix.dirname(path));
  const abs = workspace.resolveEntry(path);
  if (!parent.info.isDirectory() || !workspace.contains(abs) || workspace.label(abs) !== path)
    throw new LocalError("denied");
  return abs;
}

/** link создаёт назначение исключительно при его отсутствии. Ошибка после
 * появления второго имени требует сверки, а не новой попытки переноса. */
function transfer(from: Entry, to: AbsPath) {
  linkSync(from.abs, to);
  try {
    const linked = lstatSync(to);
    const original = lstatSync(from.abs);
    if (
      [linked, original].some(
        (info) =>
          !info.isFile() ||
          info.nlink !== 2 ||
          info.dev !== from.info.dev ||
          info.ino !== from.info.ino ||
          info.size !== from.info.size ||
          info.mtimeMs !== from.info.mtimeMs,
      )
    )
      throw new LocalError("unknown_effect");
    unlinkSync(from.abs);
  } catch {
    throw new LocalError("unknown_effect");
  }
}

async function storeBytes(ctx: RunContext, path: string, bytes: Buffer, previous?: Entry) {
  if (bytes.length > DOCUMENT_LIMIT) throw new LocalError("limit");
  const tmp = posix.join(posix.dirname(path), `.luna-${crypto.randomUUID()}`);
  const abs = await destination(ctx.workspace, tmp);
  const handle = await open(abs, "wx", 0o600);
  let issued = false;
  let created: Entry["info"] | undefined;
  try {
    try {
      created = await handle.stat();
      await handle.writeFile(bytes, { signal: ctx.signal });
      created = await handle.stat();
    } finally {
      await handle.close();
    }
    const target = await destination(ctx.workspace, path);
    if (previous) await unchanged(ctx.workspace, previous);
    const staged = await entryAt(ctx.workspace, tmp);
    if (
      !sameSourceFile(created, staged.info) ||
      created.size !== bytes.length ||
      ctx.workspace.resolveEntry(path) !== target ||
      (previous && !sameSourceFile(previous.info, lstatSync(target)))
    )
      throw new LocalError("version_conflict");
    ctx.signal.throwIfAborted();
    if (previous) renameSync(staged.abs, target);
    else transfer(staged, target);
    issued = true;
    return staged.info;
  } finally {
    if (!issued && created && ctx.workspace.resolveEntry(tmp) === abs) {
      const entry = lstatSync(abs, { throwIfNoEntry: false });
      if (entry?.dev === created.dev && entry.ino === created.ino) unlinkSync(abs);
    }
  }
}

async function mutate(step: Step, ctx: RunContext, changes: LocalChange[]): Promise<Fields> {
  const { node, inputs } = step;
  const { workspace } = ctx;
  const { from, path, expected } = targets(step, ctx);
  const csv = node.type === "csv";
  return ctx.locks.holdPaths(
    workspace.root,
    from ? [from.path, path] : [path],
    ctx.signal,
    async () => {
      const target = await destination(workspace, path);
      const before = await current(workspace, path).catch((error) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      });
      if (from || (!csv && expected === undefined)) {
        if (before) throw new LocalError("version_conflict");
      } else if (expected !== undefined && (!before || !matchesVersion(before.id, expected)))
        throw new LocalError("version_conflict");
      let written: Entry["info"];
      if (from) {
        const { entry, id } = await current(workspace, from.path, from.expected);
        if (ctx.preview) return { simulated: true };
        await unchanged(workspace, entry);
        if (workspace.resolveEntry(path) !== target) throw new LocalError("version_conflict");
        ctx.signal.throwIfAborted();
        transfer(entry, target);
        written = entry.info;
        changes.push({ path: from.path, version: id, removed: true });
      } else {
        const bytes = csv
          ? appendRow(before ? await snapshot(ctx, before.entry) : Buffer.alloc(0), inputs.row)
          : Buffer.from(requiredText(inputs.text ?? node.config.text));
        if (ctx.preview) return { simulated: true };
        written = await storeBytes(ctx, path, bytes, before?.entry);
      }
      // Не помечаем своей следующую, уже внешнюю запись в тот же путь.
      const id = version(path, written);
      try {
        await current(workspace, path, id);
      } catch {
        throw new LocalError("unknown_effect");
      }
      changes.push({ path, version: id, removed: false });
      return { file: reference(workspace, path, id) };
    },
  );
}

export function localData(step: Step, ctx: Pick<RunContext, "preview" | "log">): Fields {
  const { inputs, node } = step;
  switch (node.type) {
    case "transform": {
      if (node.config.extract !== "amount") return { ...inputs };
      const row = inputs.row;
      if (row === undefined) return contractAmounts(textAmounts(requiredText(inputs.text)));
      if (
        !row ||
        typeof row !== "object" ||
        Array.isArray(row) ||
        Object.values(row).some((cell) => cell !== null && typeof cell === "object")
      )
        throw new LocalError("invalid_input");
      return contractAmounts(
        tableAmounts([Object.keys(row), Object.values(row).map((value) => String(value ?? ""))]),
      );
    }
    case "calculate": {
      const value = inputs.value ?? node.config.value;
      if (typeof value !== "number" || !Number.isFinite(value))
        throw new LocalError("invalid_input");
      return { value };
    }
    case "template":
    case "log": {
      const text = requiredText(inputs.text ?? node.config.text);
      if (text.length > 65536) throw new LocalError("limit");
      if (node.type === "template") return { text };
      const message = sensitiveText(text) ? "[скрыто]" : text;
      if (!ctx.preview) ctx.log?.(message);
      return { text: message };
    }
    default:
      throw new LocalError("unsupported");
  }
}

/** Права, аренда и журнал намерений принадлежат execution. Один вызов — одна попытка. */
export async function runLocal(step: Step, ctx: RunContext): Promise<Outcome> {
  const { node, input } = step;
  const changes: LocalChange[] = [];
  const references: AutomationFileRef[] = [];
  const mutable = ["write", "move", "csv"].includes(node.type);
  try {
    ctx.signal.throwIfAborted();
    const result = mutable
      ? await mutate(step, ctx, changes)
      : node.type === "read" || node.type === "ocr"
        ? await read(step, ctx, references)
        : localData(step, ctx);
    if (!mutable) ctx.signal.throwIfAborted();
    return {
      status: "succeeded",
      result,
      changes,
      item: { ...input, fields: { ...input.fields, [node.nodeId]: result } },
    };
  } catch (error) {
    const uncertain = error instanceof LocalError && error.code === "unknown_effect";
    const failure = classifyFailure(
      ctx.signal.aborted && !uncertain ? new LocalError("cancelled") : error,
      {
        input: references.length ? { ...input, files: references } : input,
        nodeId: node.nodeId,
        attempt: step.attempt ?? 1,
        safe: !mutable,
      },
    );
    return {
      status:
        failure.code === "cancelled"
          ? "cancelled"
          : failure.code === "unknown_effect"
            ? "uncertain"
            : "failed",
      failure,
    };
  }
}
