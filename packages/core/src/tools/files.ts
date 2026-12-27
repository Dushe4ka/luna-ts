import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open, readFile as readBytes, readdir, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, normalize, relative, sep } from "node:path";
import { z } from "zod";
import { DOCUMENT_LIMIT } from "../store/materials.ts";
import { Workspace } from "../workspace.ts";
import { defineTool, fail, ok, type ToolContext } from "./base.ts";

export const READ_LIMIT = 100;
export const READ_BUDGET = 40_000;
export const LINE_CLIP = 2_000;
export const MAX_RESULTS = 200;
export const GREP_MAX_FILE = 2_000_000;
export const IMAGE_MAX = 5_000_000;
export const IMAGE_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

/** Как Python `str.splitlines()` для \n, \r\n и \r. */
export function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split(/\r\n|\r|\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

const clippedLine = (text: string) => text.slice(0, LINE_CLIP).replace(/[\ud800-\udbff]$/, "");
/** Сохраняем совпадение, даже если оно за пределами начала длинной строки. */
function matchedLine(line: string, index: number) {
  if (line.length <= LINE_CLIP || !index) return clippedLine(line);
  const start = Math.min(index, line.length - LINE_CLIP);
  return clippedLine(line.slice(start).replace(/^[\udc00-\udfff]/, ""));
}

const isBinary = (data: Uint8Array) => data.subarray(0, 8192).includes(0);
const extension = (path: string) => {
  const dot = path.lastIndexOf(".");
  return dot < 0 ? "" : path.slice(dot).toLowerCase();
};
/**
 * Имя для показа: лексическое, от корня проекта, без раскрытия ссылок.
 * `null` — запись ведёт за пределы проекта (или не разрешается): такие пропускаем.
 */
function shown(workspace: Workspace, abs: string): string | null {
  try {
    workspace.rel(abs);
  } catch {
    return null;
  }
  return relative(workspace.root, abs).split(sep).join("/") || ".";
}
const cancelled = (name: string) => fail(`${name} cancelled by the user`);
const moreLine = (total: number) => (total > MAX_RESULTS ? `\n… ${total - MAX_RESULTS} more` : "");

// Workspace создаётся отдельно для каждого агента. Папка чата определяется лениво.
const roots = new WeakMap<Workspace, () => string | null>();

type SourceAccess = (tool: string, path: string) => boolean;
const access = new WeakMap<Workspace, () => SourceAccess>();

/** Свежие правила чтения для одной синхронной подготовки контекста. */
export function sourceAccess(workspace: Workspace): SourceAccess | undefined {
  return access.get(workspace)?.();
}

export function setSourceRoot(
  workspace: Workspace,
  root: () => string | null,
  currentAccess?: () => SourceAccess,
) {
  roots.set(workspace, root);
  if (currentAccess) access.set(workspace, currentAccess);
}

/** Проверяем лексический путь до resolve, чтобы не раскрывать ссылки, в том числе UNC. */
export async function sourceEntry(workspace: Workspace, path: string) {
  const personal = roots.get(workspace)?.();
  const folder = personal == null ? "." : workspace.label(personal);
  if (personal != null && (folder === "." || folder.includes("/") || !workspace.contains(personal)))
    throw Error();
  const rel =
    path === "." ? folder : path.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, "");
  if (folder !== "." && rel !== folder && !rel.startsWith(`${folder}/`)) throw Error();
  if (
    rel.length > 4096 ||
    rel.startsWith("~") ||
    /[:\p{Cc}]/u.test(rel) ||
    /^[\\/]{2}/.test(workspace.root)
  )
    throw Error();
  let target: string = workspace.root;
  let info = await lstat(target);
  if (!info.isDirectory() || (await realpath(target)) !== target) throw Error();
  for (const part of rel === "." ? [] : rel.split("/")) {
    if (
      !part ||
      part.trim() !== part ||
      part === "." ||
      part === ".." ||
      part.endsWith(".") ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part)
    )
      throw Error();
    target = join(target, part);
    info = await lstat(target);
    if (info.isSymbolicLink()) throw Error();
  }
  if (!info.isDirectory() && (!info.isFile() || info.nlink !== 1)) throw Error();
  const abs = workspace.resolve(rel);
  if (abs !== target || !workspace.contains(abs) || (await realpath(target)) !== target)
    throw Error();
  return { abs, rel: workspace.label(abs), info };
}

export function sameSourceFile(a: Stats, b: Stats) {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.nlink === b.nlink &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}

export const SOURCE_BLOCK_SIZE = 64 * 1024;

/** Читаем [start, end) блоками через проверенный дескриптор. До завершения проверки данные не выдаём. */
export async function* sourceChunks(
  workspace: Workspace,
  entry: Awaited<ReturnType<typeof sourceEntry>>,
  signal: AbortSignal,
  start = 0,
  end = entry.info.size,
) {
  const { abs, rel, info } = entry;
  if (
    !info.isFile() ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start ||
    end > info.size
  )
    throw Error();
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await open(abs, flags);
  try {
    const verify = async () => {
      if (
        !sameSourceFile(info, await handle.stat()) ||
        !sameSourceFile(info, (await sourceEntry(workspace, rel)).info)
      )
        throw Error();
    };
    await verify();
    for (let offset = start; offset < end; offset += SOURCE_BLOCK_SIZE) {
      const chunk = Buffer.alloc(Math.min(SOURCE_BLOCK_SIZE, end - offset));
      for (let done = 0; done < chunk.length; ) {
        signal.throwIfAborted();
        const { bytesRead } = await handle.read(chunk, done, chunk.length - done, offset + done);
        if (!bytesRead) throw Error();
        done += bytesRead;
      }
      yield chunk;
    }
    await verify();
    signal.throwIfAborted();
  } finally {
    await handle.close();
  }
}

async function sourceBytes(ctx: ToolContext, entry: Awaited<ReturnType<typeof sourceEntry>>) {
  const data = Buffer.alloc(entry.info.size);
  let offset = 0;
  for await (const chunk of sourceChunks(ctx.workspace, entry, ctx.signal)) {
    data.set(chunk, offset);
    offset += chunk.length;
  }
  return data;
}

const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
export const escapeSourceMarkers = (text: string) => text.replace(/\[(?=S\d+\])/g, "［");

// Оставляем место для метки и предупреждения до обрезки результата ядром.
const SOURCE_READ_BUDGET = 29_800;
function markLines(
  ctx: ToolContext,
  rel: string,
  revision: string,
  start: number,
  end: number,
  text: string,
) {
  if (!ctx.sources || !ctx.turnId || !text.trim()) return "";
  const id = ctx.sources.issue({
    sessionId: ctx.sessionId,
    turnId: ctx.turnId,
    origin: { kind: "project", path: rel },
    displayName: basename(rel),
    revision,
    locator: { kind: "lines", start, end },
    fragmentHash: hash(text),
  });
  return `[${id}] `;
}

export const ls = defineTool({
  name: "ls",
  description: "List a directory (directories end with /).",
  params: z.object({
    path: z.string().default(".").describe("Directory relative to the project root."),
  }),
  async run({ path }, { workspace }) {
    const target = workspace.resolve(path);
    const info = await stat(target).catch(() => null);
    if (!info?.isDirectory()) return fail(`not a directory: ${path}`);
    const entries = await readdir(target, { withFileTypes: true });
    entries.sort(
      (a, b) =>
        Number(b.isDirectory()) - Number(a.isDirectory()) ||
        a.name.toLowerCase().localeCompare(b.name.toLowerCase()),
    );
    const rows: string[] = [];
    for (const e of entries) {
      const rel = shown(workspace, join(target, e.name));
      if (rel === null) continue;
      const isDir =
        e.isDirectory() || (e.isSymbolicLink() && (await isDirLink(join(target, e.name))));
      rows.push(isDir ? `${rel}/` : rel);
    }
    return ok(rows.join("\n") || "(empty directory)", `${rows.length} entries`);
  },
});

export const readFile = defineTool({
  name: "read_file",
  description: "Read a text file with line numbers, or an image.",
  params: z.object({
    file_path: z.string().describe("File relative to the project root."),
    offset: z.number().int().min(0).default(0).describe("First line to read (0-based)."),
    limit: z.number().int().min(1).default(READ_LIMIT).describe("Maximum number of lines."),
  }),
  async run({ file_path, offset, limit }, ctx) {
    const { workspace, state, sources } = ctx;
    const guarded = !!sources || !!roots.get(workspace)?.();
    const entry = guarded ? await sourceEntry(workspace, file_path).catch(() => null) : null;
    if (guarded && !entry) return fail("file unavailable");
    const target = entry?.abs ?? workspace.resolve(file_path);
    const rel = workspace.label(target);
    const mayRead = () => {
      const allowed = sourceAccess(workspace);
      return !allowed || allowed("read_file", rel);
    };
    if (!mayRead()) return fail("file unavailable");
    const info = entry?.info ?? (await stat(target).catch(() => null));
    if (!info?.isFile()) return fail(`file not found: ${rel}`);
    const media = IMAGE_TYPES[extension(target)];
    if (media && info.size > IMAGE_MAX) {
      return fail(
        `${rel} is too large to attach as an image (${info.size} bytes, limit ${IMAGE_MAX})`,
      );
    }
    if (entry && info.size > DOCUMENT_LIMIT) return fail("file exceeds document limit");
    const data = entry ? await sourceBytes(ctx, entry).catch(() => null) : await readBytes(target);
    if (!data || !mayRead()) return fail("file unavailable");
    if (media) {
      state.seen.add(rel);
      const image = { type: "image" as const, media_type: media, data: data.toString("base64") };
      if (sources && ctx.turnId && (media === "image/png" || media === "image/jpeg")) {
        const revision = hash(data);
        const marker = sources.issue({
          sessionId: ctx.sessionId,
          turnId: ctx.turnId,
          origin: { kind: "project", path: rel },
          displayName: basename(rel),
          locator: { kind: "image" },
          revision,
          fragmentHash: revision,
        });
        return {
          content: [{ type: "text", text: `[${marker}] image` }, image],
          isError: false,
          detail: `image ${rel}`,
        };
      }
      return {
        content: [image],
        isError: false,
        detail: `image ${rel}`,
      };
    }
    if (isBinary(data)) return fail(`${rel} is a binary file`);
    const lines = splitLines(new TextDecoder().decode(data));
    state.seen.add(rel);
    if (lines.length === 0) return ok("(empty file)", rel);
    if (offset >= lines.length) {
      return ok(
        `(offset ${offset} is past the end: the file has only ${lines.length} lines)`,
        `${rel} (${lines.length} lines)`,
      );
    }
    const out: string[] = [];
    // У короткой порции журнала каждая запись может быть самостоятельным источником.
    const logRows =
      sources && extension(rel) === ".log" && Math.min(lines.length - offset, limit) <= MAX_RESULTS;
    const budget = sources ? SOURCE_READ_BUDGET : READ_BUDGET;
    const fragments: string[] = [];
    let used = 0;
    let end = offset;
    for (let n = offset; n < Math.min(lines.length, offset + limit); n++) {
      let line = lines[n] ?? "";
      if (line.length > LINE_CLIP) line = `${clippedLine(line)} … [line clipped]`;
      const row = `${String(n + 1).padStart(logRows ? 0 : 6)}\t${line}`;
      const cost = row.length + (logRows ? 16 : 0);
      if (used + cost > budget && out.length > 0) break;
      if (sources) fragments.push(clippedLine(lines[n] ?? ""));
      out.push(sources ? escapeSourceMarkers(row) : row);
      used += cost + 1;
      end = n + 1;
    }
    if (end < lines.length) {
      out.push(`… ${lines.length - end} more lines; read again with offset=${end}`);
    }
    const detail = `${rel} ${offset + 1}-${end}`;
    if (!sources) return ok(out.join("\n"), detail);
    const revision = hash(data);
    const markers: string[] = [];
    for (let i = 0; i < fragments.length; ) {
      let next = fragments.length;
      if (logRows) {
        // Серия одинаковых сообщений (например, heartbeat) обходится одной меткой.
        next = i + 1;
        while (next < fragments.length && lines[offset + next] === lines[offset + i]) next++;
      }
      const prefix = markLines(
        ctx,
        rel,
        revision,
        offset + i + 1,
        offset + next,
        fragments.slice(i, next).join("\n"),
      );
      if (prefix) {
        markers.push(prefix.slice(1, -2));
        out[i] = prefix + out[i];
      }
      i = next;
    }
    if (markers.length && markers.every((id) => sources.visible?.has(id))) {
      const as = markers.length === 1 ? ` as ${markers[0]}` : "";
      return ok(`Already read${as} (unchanged lines ${offset + 1}–${end}).`, detail);
    }
    return ok(out.join("\n"), detail);
  },
});

export const glob = defineTool({
  name: "glob",
  description: "Find files by glob pattern, newest first.",
  params: z.object({
    pattern: z.string().describe('Glob such as "**/*.ts".'),
    path: z.string().default(".").describe("Directory to search from."),
  }),
  async run({ pattern, path }, { workspace, signal }) {
    const base = workspace.resolve(path);
    const hits: Array<{ mtime: number; rel: string }> = [];
    for await (const found of new Bun.Glob(pattern).scan({
      cwd: base,
      onlyFiles: true,
      dot: true,
    })) {
      if (signal.aborted) return cancelled("glob");
      const rel = shown(workspace, join(base, found));
      if (rel === null) continue; // ссылка или шаблон с ".." увёл наружу
      if (Workspace.ignored(rel)) continue;
      const info = await stat(join(base, found));
      hits.push({ mtime: info.mtimeMs, rel });
    }
    hits.sort((a, b) => b.mtime - a.mtime || a.rel.localeCompare(b.rel));
    const rows = hits.slice(0, MAX_RESULTS).map((h) => h.rel);
    return ok(
      rows.length ? rows.join("\n") + moreLine(hits.length) : "no matches",
      `${hits.length} files`,
    );
  },
});

export const grep = defineTool({
  name: "grep",
  description: "Search file contents with a JavaScript regular expression.",
  params: z.object({
    pattern: z.string().describe("Regular expression (JavaScript syntax)."),
    path: z.string().default(".").describe("File or directory to search."),
    glob: z.string().optional().describe('Only files whose name matches this glob (e.g. "*.ts").'),
    output_mode: z
      .enum(["files_with_matches", "content", "count"])
      .default("files_with_matches")
      .describe("Use content for exact matches (path:line:text)."),
    max_count: z.number().int().positive().optional().describe("Maximum matches per file."),
  }),
  async run(args, ctx) {
    const { workspace, signal, sources } = ctx;
    const guarded = !!sources || !!roots.get(workspace)?.();
    let regex: RegExp;
    try {
      regex = new RegExp(args.pattern);
    } catch (err) {
      return fail(`invalid regex: ${(err as Error).message}`);
    }
    const entry = guarded ? await sourceEntry(workspace, args.path).catch(() => null) : null;
    if (guarded && !entry) return fail("path unavailable");
    const base = entry?.abs ?? workspace.resolve(args.path);
    const info = await stat(base).catch(() => null);
    if (!info) return fail(`not found: ${args.path}`);
    const nameFilter = args.glob ? new Bun.Glob(args.glob) : null;
    const files = info.isFile()
      ? [entry?.abs ?? lexicalFile(workspace, args.path, base)]
      : await walk(base, signal);
    const currentAccess = access.get(workspace);
    const allowed = currentAccess?.();
    const rows: Array<{ rel: string; line: number; text: string; revision?: string }> = [];
    for (const file of files) {
      if (signal.aborted) return cancelled("grep");
      if (nameFilter && !nameFilter.match(basename(file))) continue;
      const source = guarded
        ? await sourceEntry(workspace, workspace.label(file)).catch(() => null)
        : null;
      if (guarded && !source) continue;
      const rel = source?.rel ?? shown(workspace, file);
      if (rel === null) continue;
      if (allowed && (!allowed("read_file", rel) || !allowed("grep", rel))) continue;
      if (
        guarded &&
        ctx.agent &&
        [readFile, grep].some(
          (tool) => ctx.agent?.policy.check(tool, { file_path: rel }).action !== "allow",
        )
      )
        continue;
      const size = source?.info ?? (await stat(file).catch(() => null));
      if (!size?.isFile() || size.size > GREP_MAX_FILE) continue;
      const data = await (source ? sourceBytes(ctx, source) : readBytes(file)).catch(() => null);
      if (!data || isBinary(data)) continue;
      let revision: string | undefined;
      let hits = 0;
      const lines = splitLines(new TextDecoder().decode(data));
      for (let n = 0; n < lines.length; n++) {
        const line = lines[n] ?? "";
        const match = line.search(regex);
        if (match < 0) continue;
        hits++;
        if (args.output_mode === "content") {
          if (sources) revision ??= hash(data);
          rows.push({
            rel,
            line: n + 1,
            text: sources ? matchedLine(line, match) : clippedLine(line),
            ...(revision ? { revision } : {}),
          });
        }
        if (args.max_count && hits >= args.max_count) break;
      }
      if (hits === 0) continue;
      if (args.output_mode === "files_with_matches") rows.push({ rel, line: 0, text: "" });
      if (args.output_mode === "count") rows.push({ rel, line: 0, text: String(hits) });
    }
    const latest = currentAccess?.();
    if (latest) {
      // До сортировки строки каждого файла идут подряд.
      let previous: string | undefined;
      for (const { rel } of rows) {
        if (rel === previous) continue;
        if (!latest("read_file", rel) || !latest("grep", rel)) return fail("file unavailable");
        previous = rel;
      }
    }
    rows.sort((a, b) => a.rel.localeCompare(b.rel) || a.line - b.line);
    if (sources && args.output_mode === "content") {
      signal.throwIfAborted();
      let body = "";
      let note = moreLine(rows.length);
      for (const { rel, line, text, revision } of rows.slice(0, MAX_RESULTS)) {
        if (!revision) continue;
        const row = escapeSourceMarkers(`${rel}:${line}:${text}`);
        if (body.length + row.length + 24 > SOURCE_READ_BUDGET) {
          note = "\n… truncated";
          break;
        }
        body += (body ? "\n" : "") + markLines(ctx, rel, revision, line, line, text) + row;
      }
      return ok(body ? body + note : "no matches", `${rows.length} results`);
    }
    const lines = rows.map((r) =>
      args.output_mode === "content"
        ? `${r.rel}:${r.line}:${r.text}`
        : args.output_mode === "count"
          ? `${r.rel}:${r.text}`
          : r.rel,
    );
    const head = lines.slice(0, MAX_RESULTS);
    let body = head.join("\n");
    let note = moreLine(lines.length);
    if (args.output_mode === "content" && body.length > READ_BUDGET) {
      body = body.slice(0, READ_BUDGET);
      note = `\n… truncated (output limited to ${READ_BUDGET} characters)`;
    }
    return ok(
      head.length ? (sources ? escapeSourceMarkers(body) : body) + note : "no matches",
      `${lines.length} results`,
    );
  },
});

/**
 * Все файлы под `base`. Явно названный каталог ищется всегда; IGNORED_DIRS
 * отсекают только то, что найдено ниже него.
 */
async function walk(base: string, signal: AbortSignal): Promise<string[]> {
  const out: string[] = [];
  for await (const found of new Bun.Glob("**/*").scan({ cwd: base, onlyFiles: true, dot: true })) {
    if (signal.aborted) break;
    const below = relative(base, join(base, found)).split(sep).join("/");
    if (Workspace.ignored(below)) continue;
    out.push(join(base, found));
  }
  return out.sort();
}

async function isDirLink(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null))?.isDirectory() ?? false;
}

/** Явно названный файл показываем под тем именем, что дал агент (ссылка не раскрывается). */
function lexicalFile(workspace: Workspace, path: string, resolved: string): string {
  const raw = path.trim();
  if (isAbsolute(raw) || raw.startsWith("~")) return resolved;
  const lexical = normalize(join(workspace.root, raw));
  return relative(workspace.root, lexical).startsWith("..") ? resolved : lexical;
}
