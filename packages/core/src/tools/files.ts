import { readFile as readBytes, readdir, stat } from "node:fs/promises";
import { basename, isAbsolute, join, normalize, relative, sep } from "node:path";
import { z } from "zod";
import { Workspace } from "../workspace.ts";
import { defineTool, fail, ok } from "./base.ts";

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
  async run({ file_path, offset, limit }, { workspace, state }) {
    const target = workspace.resolve(file_path);
    const rel = workspace.label(target);
    const info = await stat(target).catch(() => null);
    if (!info?.isFile()) return fail(`file not found: ${rel}`);
    const media = IMAGE_TYPES[extension(target)];
    if (media && info.size > IMAGE_MAX) {
      return fail(
        `${rel} is too large to attach as an image (${info.size} bytes, limit ${IMAGE_MAX})`,
      );
    }
    const data = await readBytes(target);
    if (media) {
      state.seen.add(rel);
      return {
        content: [{ type: "image", media_type: media, data: data.toString("base64") }],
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
    let used = 0;
    let end = offset;
    for (let n = offset; n < Math.min(lines.length, offset + limit); n++) {
      let line = lines[n] ?? "";
      if (line.length > LINE_CLIP) line = `${line.slice(0, LINE_CLIP)} … [line clipped]`;
      const row = `${String(n + 1).padStart(6)}\t${line}`;
      if (used + row.length > READ_BUDGET && out.length > 0) break;
      out.push(row);
      used += row.length + 1;
      end = n + 1;
    }
    if (end < lines.length) {
      out.push(`… ${lines.length - end} more lines; read again with offset=${end}`);
    }
    return ok(out.join("\n"), `${rel} ${offset + 1}-${end}`);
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
      .describe("files_with_matches, content (path:line:text) or count."),
    max_count: z.number().int().positive().optional().describe("Maximum matches per file."),
  }),
  async run(args, { workspace, signal }) {
    let regex: RegExp;
    try {
      regex = new RegExp(args.pattern);
    } catch (err) {
      return fail(`invalid regex: ${(err as Error).message}`);
    }
    const base = workspace.resolve(args.path);
    const info = await stat(base).catch(() => null);
    if (!info) return fail(`not found: ${args.path}`);
    const nameFilter = args.glob ? new Bun.Glob(args.glob) : null;
    const files = info.isFile()
      ? [lexicalFile(workspace, args.path, base)]
      : await walk(base, signal);
    const rows: Array<{ rel: string; line: number; text: string }> = [];
    for (const file of files) {
      if (signal.aborted) return cancelled("grep");
      if (nameFilter && !nameFilter.match(basename(file))) continue;
      const rel = shown(workspace, file);
      if (rel === null) continue;
      const size = await stat(file).catch(() => null);
      if (!size?.isFile() || size.size > GREP_MAX_FILE) continue;
      const data = await readBytes(file).catch(() => null);
      if (!data || isBinary(data)) continue;
      let hits = 0;
      const lines = splitLines(new TextDecoder().decode(data));
      for (let n = 0; n < lines.length; n++) {
        const line = lines[n] ?? "";
        if (!regex.test(line)) continue;
        hits++;
        if (args.output_mode === "content")
          rows.push({ rel, line: n + 1, text: line.slice(0, LINE_CLIP) });
        if (args.max_count && hits >= args.max_count) break;
      }
      if (hits === 0) continue;
      if (args.output_mode === "files_with_matches") rows.push({ rel, line: 0, text: "" });
      if (args.output_mode === "count") rows.push({ rel, line: 0, text: String(hits) });
    }
    rows.sort((a, b) => a.rel.localeCompare(b.rel) || a.line - b.line);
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
    return ok(head.length ? body + note : "no matches", `${lines.length} results`);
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
