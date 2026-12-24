import { createHash, randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { mkdtemp, open, opendir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import {
  DOCUMENT_LIMIT,
  escapeSourceMarkers,
  fail,
  grep,
  jsonTool,
  type MaterialSegment,
  type MaterialStore,
  ok,
  type Policy,
  type Rules,
  readFile,
  SlotGate,
  SOURCE_BLOCK_SIZE,
  type SourceLedger,
  sameSourceFile,
  setSourceRoot,
  sourceChunks,
  sourceEntry,
  type Tool,
  type ToolContext,
  Workspace,
} from "@luna/core";
import { MaterialId, type MaterialReading, type SourceOrigin, SourceRef } from "@luna/protocol";
import { acceptedReading, attachmentName, type Passage, passages } from "./passages.ts";
import { MaterialParserError } from "./process.ts";

const gate = new SlotGate(1);
const MAX_FILES = 20;
const PAUSE_MS = 120_000;
const MAX_HITS = 8;
const MAX_OUTPUT = 4000;
const MAX_ENTRIES = 10_000;
const media = new Map([
  [".pdf", "application/pdf"],
  [".docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  [".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  [".pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
  [".csv", "text/csv"],
  [".tsv", "text/tab-separated-values"],
]);
const textFile =
  /^\.(?:txt|log|md|markdown|mdx|jsonl?|ndjson|xml|ya?ml|toml|ini|sql|html?|css|scss|vue|svelte|[cm]?[jt]sx?|py|rs|go|java|kt|swift|rb|php|sh|ps1|c|cc|cpp|h|hpp|cs)$/;
const unavailable = "Нет доступа или файл изменился.";
const noText = "Нет текстового слоя.";

interface Host {
  store: MaterialStore;
  personalRoot: () => string | null;
  personal: boolean;
  workspace: Workspace;
  policy: Policy;
  loadRules: () => Rules;
}
type Entry = Awaited<ReturnType<typeof sourceEntry>>;
interface Document {
  origin: SourceOrigin;
  displayName: string;
  revision: string;
  info?: Stats;
  parts: Iterator<Passage>;
  missingPages?: string;
  next?: Passage;
  resume?: TextPosition;
}
interface Search {
  sessionId: string;
  turnId: string;
  root: string | null;
  query: string | undefined;
  path?: string;
  ids?: string[];
  progress: Progress;
  pending: SourceOrigin[];
  current?: Document;
}
interface Progress {
  cursor?: string;
  checked: Set<string>;
  skipped: Set<string>;
  reasons: Set<string>;
  scans?: Map<string, string>;
}

function excluded(path: string) {
  const rel = path.replaceAll("\\", "/").replace(/^\.\//, "");
  return (
    rel !== "." &&
    (Workspace.ignored(rel.toLowerCase()) || rel.split("/").some((part) => part.startsWith(".")))
  );
}

/** Права могут сузиться без пересборки агента. Нечитаемые правила закрывают доступ. */
function currentAccess(host: Host) {
  try {
    const rules = host.loadRules();
    rules.foldCase =
      host.policy.rules.foldCase || process.platform === "darwin" || process.platform === "win32";
    return (tool: string, path?: string) => {
      const match = rules.match(tool, path === undefined ? {} : { file_path: path });
      return match !== "deny" && match !== "ask";
    };
  } catch {
    return () => false;
  }
}

function permitted(host: Host, tool: Tool, path: string, allowed = currentAccess(host)) {
  return [readFile, grep, tool].every(
    (t) => allowed(t.name, path) && host.policy.check(t, { file_path: path }).action === "allow",
  );
}

/** Сохраняем между порциями только имена, без открытых каталогов и дескрипторов. */
async function children(entry: Entry, search: Search, signal: AbortSignal) {
  const paths: string[] = [];
  for await (const child of await opendir(entry.abs)) {
    signal.throwIfAborted();
    if (paths.length + search.pending.length >= MAX_ENTRIES) {
      search.progress.reasons.add("Достигнут предел списка файлов. Уточните папку.");
      break;
    }
    const path = entry.rel === "." ? child.name : `${entry.rel}/${child.name}`;
    if (child.name.includes("\\") || excluded(path)) continue;
    paths.push(path);
  }
  for (const path of paths.sort().reverse()) search.pending.push({ kind: "project", path });
}

/** Парсер читает приватный снимок, хешируемый при копировании, а не изменяемый путь проекта. */
async function parseSnapshot(host: Host, entry: Entry, type: string, signal: AbortSignal) {
  const { extractMaterial } = await import("./extract.ts");
  const dir = await mkdtemp(join(tmpdir(), "luna-source-"));
  const path = join(dir, "input");
  const hash = createHash("sha256");
  try {
    const file = await open(path, "wx", 0o600);
    try {
      for await (const chunk of sourceChunks(host.workspace, entry, signal)) {
        hash.update(chunk);
        let offset = 0;
        while (offset < chunk.length) {
          const { bytesWritten } = await file.write(chunk, offset, chunk.length - offset);
          if (!bytesWritten) throw Error();
          offset += bytesWritten;
        }
      }
    } finally {
      await file.close();
    }
    const segments = await extractMaterial(path, type, signal);
    return { segments, revision: hash.digest("hex") };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

interface TextPosition {
  offset: number;
  rest: Buffer;
  line: number;
  cr: boolean;
  hashes: string[];
}

/** За первый проход проверяем UTF-8 и хеш всего файла. На паузе остаются только
 * короткие совпадения, остаток одного блока и хеши последующих блоков. */
async function textBatch(
  workspace: Workspace,
  entry: Entry,
  query: RegExp,
  signal: AbortSignal,
  position?: TextPosition,
) {
  const matches: Passage[] = [];
  const hashes = position?.hashes ?? [];
  const hash = position ? undefined : createHash("sha256");
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let offset = position?.offset ?? 0;
  let line = position?.line ?? 1;
  let cr = position?.cr ?? false;
  let resume: TextPosition | undefined;
  let tail = "";
  let matched = false;

  function scan(piece: string, complete: boolean) {
    if (matched) return;
    const text = tail + piece;
    const match = query.exec(text);
    // Максимум 256 символов запроса плюс контекст с обеих сторон.
    if (match && (complete || text.length - match.index >= 256)) {
      const locator = { kind: "lines", start: line, end: line } as const;
      matches.push(excerpt({ text, locator }, match.index, match[0].length));
      matched = true;
    }
    tail = complete || matched ? "" : text.slice(-512);
  }

  const start = offset + (position?.rest.length ?? 0);
  async function* blocks() {
    if (position?.rest.length) yield position.rest;
    if (start >= entry.info.size) return;
    let block = start / SOURCE_BLOCK_SIZE;
    for await (const chunk of sourceChunks(workspace, entry, signal, start)) {
      if (hash) {
        if (chunk.includes(0)) throw new Unsupported();
        hash.update(chunk);
        if (resume) hashes[block] = createHash("sha256").update(chunk).digest("hex");
      } else if (hashes[block] !== createHash("sha256").update(chunk).digest("hex")) {
        throw Error();
      }
      block++;
      yield chunk;
    }
  }

  let read = offset;
  for await (const chunk of blocks()) {
    read += chunk.length;
    const text = decoder.decode(chunk, { stream: true });
    if (resume) continue;
    let from = (cr && text.startsWith("\n")) || (!offset && text.startsWith("\ufeff")) ? 1 : 0;
    cr = text.endsWith("\r");
    const breaks = /\r\n?|\n/g;
    breaks.lastIndex = from;
    for (let end = breaks.exec(text); end; end = breaks.exec(text)) {
      scan(text.slice(from, end.index), true);
      matched = false;
      from = breaks.lastIndex;
      line++;
      if (matches.length > MAX_HITS) {
        const next = offset + Buffer.byteLength(text.slice(0, from));
        if (next < entry.info.size) {
          const rest = chunk.subarray(chunk.length - (read - next));
          resume = { offset: next, rest, line, cr: end[0] === "\r", hashes };
        }
        break;
      }
    }
    if (resume && !hash) break;
    if (!resume) {
      if (from < text.length) scan(text.slice(from), false);
      offset += Buffer.byteLength(text);
    }
  }
  if (!resume || hash) decoder.decode();
  if (!resume && tail) scan("", true);
  return { parts: matches.values(), revision: hash?.digest("hex"), resume };
}

async function projectDocument(
  host: Host,
  entry: Entry,
  search: Search,
  query: RegExp | undefined,
  signal: AbortSignal,
): Promise<Document> {
  const ext = extname(entry.rel).toLowerCase();
  const type = media.get(ext);
  if (entry.info.size > DOCUMENT_LIMIT) throw new MaterialParserError("limit");
  const common = {
    origin: { kind: "project", path: entry.rel } as const,
    displayName: basename(entry.rel),
    info: entry.info,
  };
  if (type) {
    const { segments, revision } = await parseSnapshot(host, entry, type, signal);
    const parts = documentParts(segments, search);
    return {
      ...common,
      revision,
      ...(ext === ".pdf" ? scanPages(segments) : {}),
      parts: query ? parts : readingChunks(parts),
    };
  }
  if (!query) throw new Unsupported();
  if (!textFile.test(ext)) {
    if (/^\.(png|jpe?g)$/.test(ext)) throw new MaterialParserError("no_text");
    throw new Unsupported();
  }
  const { parts, revision, resume } = await textBatch(host.workspace, entry, query, signal);
  if (!revision) throw Error();
  return { ...common, revision, parts, ...(resume ? { resume } : {}) };
}

class Unsupported extends Error {}

// Номера страниц нужны только в сводке интерфейса. В выдаче модели оставляем
// короткую общую причину независимо от числа страниц и имён документов.
function scanPages(segments: MaterialSegment[]) {
  const pages: string[] = [];
  for (const part of segments) {
    if (!part.locator.endsWith(":no_text")) continue;
    if (pages.length === 5) return { missingPages: `${pages.join(", ")}…` };
    pages.push(part.locator.split(":")[1] ?? "");
  }
  return pages.length ? { missingPages: pages.join(", ") } : {};
}

function documentParts(segments: MaterialSegment[], search: Search, reading?: MaterialReading) {
  if (!segments.length) throw new MaterialParserError("no_text");
  if (segments.some((s) => s.locator.endsWith(":no_text"))) search.progress.reasons.add(noText);
  return passages(segments, reading);
}

function accepted(host: Host, sessionId: string, id: string, allowed = currentAccess(host)) {
  if (!allowed("read_attachment") || !allowed("search_documents")) throw Error();
  if (!host.store.isAcceptedInput(sessionId, id)) throw Error();
  const item = host.store.get(sessionId, id);
  if (item?.kind !== "input" || item.status !== "ready") throw Error();
  const rule = host.policy.rules.match("read_attachment", { id });
  if (rule === "deny" || rule === "ask") throw Error();
  return item;
}

async function materialDocument(
  host: Host,
  id: string,
  search: Search,
  ctx: ToolContext,
): Promise<Document> {
  const { sessionId } = search;
  const item = accepted(host, sessionId, id);
  if (item.mediaType.startsWith("image/")) throw new MaterialParserError("no_text");
  const revision = host.store.materialDigest(sessionId, id);
  const segments = await host.store.readIndex(sessionId, id);
  return {
    origin: { kind: "material", id },
    displayName: attachmentName(item.displayName),
    ...(item.mediaType === "application/pdf" ? scanPages(segments) : {}),
    revision,
    parts: documentParts(
      segments,
      search,
      segments[0]?.locator === "text" &&
        (item.mediaType === "text/csv" || item.mediaType === "text/tab-separated-values")
        ? acceptedReading(ctx.session, id)
        : undefined,
    ),
  };
}

async function recheckFile(host: Host, tool: Tool, path: string, info?: Stats) {
  const entry = await sourceEntry(host.workspace, path);
  if (!info || !sameSourceFile(entry.info, info) || !permitted(host, tool, entry.rel))
    throw Error();
  return entry;
}

async function validate(host: Host, tool: Tool, search: Search, doc: Document) {
  if (search.root !== host.personalRoot()) throw Error();
  const { origin } = doc;
  if (origin.kind === "material") {
    accepted(host, search.sessionId, origin.id);
    if (host.store.materialDigest(search.sessionId, origin.id) !== doc.revision) throw Error();
  } else {
    await recheckFile(host, tool, origin.path, doc.info);
  }
}

function excerpt({ text, locator }: Passage, index: number, length: number): Passage {
  const start = Math.max(0, index - Math.min(80, Math.floor((256 - length) / 2)));
  const snippet = text.slice(start, start + 256).replace(/^[\udc00-\udfff]|[\ud800-\udbff]$/g, "");
  return {
    text: snippet,
    locator: locator.kind === "page" ? { ...locator, quote: snippet.trim() } : locator,
  };
}

/** Одна страница PDF может быть длиннее порции. Сохраняем остаток в итераторе. */
function* readingChunks(parts: Iterable<Passage>): Generator<Passage> {
  for (const { text, locator } of parts) {
    for (let start = 0; start < text.length; ) {
      let end = Math.min(start + 256, text.length);
      if (end < text.length && /[\ud800-\udbff]/.test(text.charAt(end - 1))) end--;
      const chunk = text.slice(start, end);
      if (chunk.trim()) yield excerpt({ text: chunk, locator }, 0, chunk.length);
      start = end;
    }
  }
}

async function nextMatch(
  host: Host,
  tool: Tool,
  doc: Document,
  query: RegExp | undefined,
  signal: AbortSignal,
) {
  for (let i = 0; ; i++) {
    if (i && i % 8192 === 0) {
      await Bun.sleep(0);
      signal.throwIfAborted();
    }
    const next = doc.parts.next();
    if (next.done) {
      if (!query || !doc.resume || doc.origin.kind !== "project") return;
      const entry = await recheckFile(host, tool, doc.origin.path, doc.info);
      const batch = await textBatch(host.workspace, entry, query, signal, doc.resume);
      doc.parts = batch.parts;
      if (batch.resume) doc.resume = batch.resume;
      else delete doc.resume;
      continue;
    }
    if (!query) return next.value;
    const match = query.exec(next.value.text);
    if (match) return excerpt(next.value, match.index, match[0].length);
  }
}

function fileKey(origin: SourceOrigin) {
  if (origin.kind === "material") return `material:${origin.id}`;
  return `project:${origin.path.replaceAll("\\", "/").replace(/^\.\//, "")}`;
}

function skip(search: Search, origin: SourceOrigin, error: unknown) {
  search.progress.skipped.add(fileKey(origin));
  search.progress.reasons.add(
    error instanceof MaterialParserError
      ? error.code === "no_text"
        ? noText
        : error.message
      : error instanceof Unsupported
        ? "Неподдерживаемый формат или двоичный файл."
        : unavailable,
  );
}

type Hit = { ref: SourceRef; row: string };
async function page(
  host: Host,
  tool: Tool,
  ctx: ToolContext,
  search: Search,
  ledger: SourceLedger,
) {
  const { signal } = ctx;
  const query =
    search.query === undefined
      ? undefined
      : new RegExp(search.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
  const hits: Hit[] = [];
  let left = MAX_OUTPUT - 700;
  let files = search.current ? 1 : 0;
  let dirs = 0;
  const seen = new Set(
    ledger
      .entries()
      .filter(([id]) => ledger.visible === undefined || ledger.visible.has(id))
      .map(([, ref]) => JSON.stringify([ref.origin, ref.revision, ref.locator, ref.fragmentHash])),
  );
  while (search.current || search.pending.length) {
    signal.throwIfAborted();
    if (!search.current && (files >= MAX_FILES || dirs >= MAX_FILES || hits.length === MAX_HITS))
      break;
    const candidate = search.current?.origin ?? search.pending.pop();
    if (!candidate) break;
    const before = hits.length;
    const budget = left;
    try {
      if (!search.current) {
        const origin = candidate;
        files++;
        if (origin.kind === "project") {
          if (excluded(origin.path)) throw Error();
          const entry = await sourceEntry(host.workspace, origin.path);
          if (!permitted(host, tool, entry.rel)) throw Error();
          if (entry.info.isDirectory()) {
            if (!query) throw new Unsupported();
            dirs++;
            files--;
            await children(entry, search, signal);
            continue;
          }
          search.current = await projectDocument(host, entry, search, query, signal);
        } else search.current = await materialDocument(host, origin.id, search, ctx);
      } else await validate(host, tool, search, search.current);
      const doc = search.current;
      const { origin, revision, displayName } = doc;
      let part = doc.next ?? (await nextMatch(host, tool, doc, query, signal));
      while (part) {
        const { text, locator } = part;
        const fragmentHash = createHash("sha256").update(text).digest("hex");
        const key = JSON.stringify([origin, revision, locator, fragmentHash]);
        if (!seen.has(key)) {
          if (hits.length === MAX_HITS) break;
          const ref = SourceRef.parse({
            sessionId: search.sessionId,
            turnId: search.turnId,
            origin,
            revision,
            displayName,
            locator,
            fragmentHash,
          });
          const row = escapeSourceMarkers(
            JSON.stringify({
              file: origin.kind === "project" ? origin.path : displayName,
              ...(origin.kind === "material" ? { materialId: origin.id } : {}),
              locator: locator.kind === "page" ? { kind: "page", page: locator.page } : locator,
              text,
            }),
          );
          if (row.length + 24 > MAX_OUTPUT - 700) throw new MaterialParserError("limit");
          if (row.length + 24 > left) break;
          hits.push({ ref, row });
          seen.add(key);
          left -= row.length + 24;
        }
        part = await nextMatch(host, tool, doc, query, signal);
      }
      await validate(host, tool, search, doc);
      if (part) {
        doc.next = part;
        break;
      }
      delete search.current;
      const key = fileKey(doc.origin);
      search.progress.checked.add(key);
      if (doc.missingPages && (search.progress.scans?.size ?? 0) < 3) {
        const name = attachmentName(doc.displayName).slice(0, 120);
        search.progress.scans ??= new Map();
        search.progress.scans.set(key, `${name} · стр. ${doc.missingPages}`);
      }
    } catch (error) {
      signal.throwIfAborted();
      hits.length = before;
      left = budget;
      delete search.current;
      skip(search, candidate, error);
    }
  }
  signal.throwIfAborted();
  // Пока читался последний файл, права на первый могли отозвать.
  const allowed = currentAccess(host);
  const visibleHits = hits.filter(({ ref: { origin } }) => {
    try {
      if (search.root !== host.personalRoot()) throw Error();
      if (origin.kind === "material") accepted(host, search.sessionId, origin.id, allowed);
      else if (!permitted(host, tool, origin.path, allowed)) throw Error();
      return true;
    } catch (error) {
      search.progress.checked.delete(fileKey(origin));
      skip(search, origin, error);
      if (search.current && fileKey(search.current.origin) === fileKey(origin))
        delete search.current;
      return false;
    }
  });
  const more = !!search.current || search.pending.length > 0;
  if (more) search.progress.cursor = randomUUID();
  const coverage = summarize([search.progress]);
  const rows = visibleHits.map(({ ref, row }) => `[${ledger.issue(ref)}] ${row}`);
  return ok(
    [JSON.stringify(coverage), ...rows].join("\n"),
    `Проверено: ${coverage.checked}, пропущено: ${coverage.skipped}`,
  );
}

// В инструменте — счётчики конкретного поиска, в ответе — уникальные файлы всех
// запросов. Продолжение обновляет прежние множества, не суммирует страницы.
function summarize(queries: Iterable<Progress>, forChat = false) {
  const checked = new Set<string>();
  const skipped = new Set<string>();
  const reasons = new Set<string>();
  const scans = new Map<string, string>();
  let cursor: string | undefined;
  for (const query of queries) {
    for (const file of query.checked) checked.add(file);
    for (const file of query.skipped) skipped.add(file);
    for (const reason of query.reasons) reasons.add(reason);
    if (forChat && query.scans) {
      for (const [key, page] of query.scans) if (scans.size < 3) scans.set(key, page);
    }
    if (query.cursor) cursor = query.cursor;
  }
  // Пропуск хотя бы в одном запросе исключает файл из полностью проверенных.
  for (const file of skipped) checked.delete(file);
  const pages = [...scans].filter(([key]) => checked.has(key)).map(([, page]) => page);
  if (pages.length && reasons.delete(noText)) {
    reasons.add(`Для поиска по сканам нужно распознать текст в PDF (${pages.join(", ")}).`);
  }
  const slot = forChat && cursor ? paused.get(cursor) : undefined;
  return {
    checked: checked.size,
    skipped: skipped.size,
    reasons: [...reasons],
    partial: !!cursor || !!reasons.size,
    ...(cursor ? { cursor } : {}),
    ...(slot
      ? {
          continuation: {
            expiresAt: slot.expiresAt,
            ...(slot.search.query === undefined && slot.search.current
              ? { reading: attachmentName(slot.search.current.displayName) }
              : {}),
          },
        }
      : {}),
  };
}

type Coverage = Map<string, Progress>;
const reports = new WeakMap<SourceLedger, Coverage>();
// Реестр хода не удерживает итераторы. Только два приостановленных поиска на процесс.
interface Paused {
  owner: symbol;
  search: Search;
  report: Coverage;
  timer: ReturnType<typeof setTimeout>;
  expiresAt: number;
}
const paused = new Map<string, Paused>();
const invalidCursor = "Курсор недействителен. Повторите поиск.";

/** Курсор короткоживущий, после перезапуска в истории продолжать нечего. */
export function discardStaleSearchCursor(coverage: SourceLedger["coverage"]) {
  if (coverage?.cursor && !paused.has(coverage.cursor)) {
    delete coverage.cursor;
    delete coverage.continuation;
    if (!coverage.reasons.includes(invalidCursor)) coverage.reasons.push(invalidCursor);
  }
}

function forget(cursor: string, expired = false) {
  const slot = paused.get(cursor);
  if (!slot) return;
  clearTimeout(slot.timer);
  paused.delete(cursor);
  delete slot.search.progress.cursor;
  if (expired) slot.search.progress.reasons.add(invalidCursor);
}

function record(owner: symbol, ledger: SourceLedger, search: Search, report: Coverage) {
  const { query, path, ids, progress } = search;
  const key = JSON.stringify([query, path, ids]);
  const previous = report.get(key)?.cursor;
  if (previous && previous !== progress.cursor) forget(previous);
  report.delete(key);
  report.set(key, progress);
  reports.set(ledger, report);
  const { cursor } = progress;
  if (cursor) {
    const first = paused.keys().next().value;
    if (paused.size >= 2 && first) forget(first, true);
    const timer = setTimeout(() => forget(cursor, true), PAUSE_MS);
    timer.unref();
    paused.set(cursor, { owner, search, report, timer, expiresAt: Date.now() + PAUSE_MS });
  }
  ledger.coverage = summarize(report.values(), true);
}

export function searchDocumentsTool(host: Host): Tool {
  setSourceRoot(
    host.workspace,
    () => {
      const root = host.personalRoot();
      if (host.personal && !root) throw Error();
      return root;
    },
    () => currentAccess(host),
  );
  const owner = Symbol("search_documents");
  const tool: Tool = jsonTool({
    name: "search_documents",
    description:
      "Search local PDF, DOCX, XLSX, PPTX, CSV, TSV, logs and text by ID or keyword. Default project, materialIds for attachments, add path for both. Path alone reads one PDF, Office file or table. Repeat with cursor.",
    properties: {
      query: { type: "string", description: "Literal, 1–256 characters." },
      path: { type: "string", description: "Relative file or folder." },
      materialIds: { type: "array", items: { type: "string" } },
      cursor: { type: "string" },
    },
    mutating: false,
    describe: () => "Поиск в документах",
    async run({ query, path, materialIds, cursor }, ctx) {
      const { sources, sessionId, turnId, signal } = ctx;
      if (
        !sources ||
        !turnId ||
        ctx.workspace !== host.workspace ||
        (ctx.session &&
          (ctx.session.id !== sessionId || ctx.session.workdir !== ctx.workspace.root))
      )
        return fail("Поиск недоступен.");
      if (
        (query !== undefined &&
          (typeof query !== "string" || !query.trim() || query.length > 256)) ||
        (path !== undefined && (typeof path !== "string" || !path.trim())) ||
        (cursor !== undefined && typeof cursor !== "string") ||
        (materialIds !== undefined &&
          (!Array.isArray(materialIds) ||
            !materialIds.length ||
            materialIds.length > 100 ||
            !materialIds.every((id) => MaterialId.safeParse(id).success)))
      )
        return fail("Проверьте параметры поиска.");
      if (
        cursor === undefined &&
        query === undefined &&
        (materialIds !== undefined || !path || !media.has(extname(path).toLowerCase()))
      )
        return fail(
          "Без query укажите точный путь к PDF, DOCX, XLSX, PPTX, CSV или TSV. Для вложения используйте read_attachment с id.",
        );
      const ids = materialIds as string[] | undefined;
      const release = await gate.acquire(signal);
      try {
        const root = host.personalRoot();
        let search: Search;
        const report = reports.get(sources) ?? new Map<string, Progress>();
        if (cursor !== undefined) {
          const slot = paused.get(cursor);
          const current = slot?.search;
          if (
            !current ||
            slot?.owner !== owner ||
            (query !== undefined && current.query !== query) ||
            current.sessionId !== sessionId ||
            root !== current.root ||
            (path !== undefined && current.path !== path) ||
            (ids && JSON.stringify(ids) !== JSON.stringify(current.ids))
          ) {
            const previous = summarize(report.values(), true);
            sources.coverage = {
              ...previous,
              partial: true,
              reasons: [...new Set([...previous.reasons, invalidCursor])],
            };
            return fail(invalidCursor);
          }
          forget(cursor);
          for (const [key, progress] of slot.report) {
            if (!report.has(key)) report.set(key, progress);
            const pending = progress.cursor && paused.get(progress.cursor);
            if (pending) pending.report = report;
          }
          search = current;
          search.turnId = turnId;
        } else {
          const pending: SourceOrigin[] = [];
          if (path || !ids) pending.push({ kind: "project", path: path || "." });
          for (const id of new Set(ids)) pending.push({ kind: "material", id });
          search = {
            root,
            sessionId,
            turnId,
            query,
            ...(path ? { path } : {}),
            ...(ids ? { ids } : {}),
            pending,
            progress: { checked: new Set(), skipped: new Set(), reasons: new Set() },
          };
        }
        const result = await page(host, tool, ctx, search, sources);
        record(owner, sources, search, report);
        return result;
      } catch {
        return fail("Не удалось завершить поиск.");
      } finally {
        release();
      }
    },
  });
  return tool;
}
