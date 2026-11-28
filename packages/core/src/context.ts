/** Сборка системного промпта и вложения `@path` (Python `context.py`). */

import {
  closeSync,
  type Dirent,
  constants as fsConstants,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
} from "node:fs";
import { machine, type } from "node:os";
import { basename, join } from "node:path";
import type { ImageBlock } from "@luna/protocol";
import { LunaError, ToolError } from "./errors.ts";
import { memoryFiles } from "./memory.ts";
import type { AbsPath } from "./platform/paths.ts";
import { describeShell } from "./platform/process.ts";
import {
  comparePy,
  localIsoDate,
  pyLen,
  pyLower,
  pySlice,
  rstrip,
  splitWords,
  strip,
} from "./policy/pystr.ts";
import { ShlexError, shlexSplit } from "./policy/shlex.ts";
import type { SkillInfo } from "./skills.ts";
import { Workspace } from "./workspace.ts";

export const MAX_ATTACH = 100_000;
export const MAX_MEMORY = 20_000;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const IMAGES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

export const DEFAULT_SYSTEM_PROMPT = `You are a coding agent working in the user's repository through file and shell tools.
Read before you write, make the smallest change that achieves the goal, run the
project's tests when they exist, and report plainly what you did and what failed.
Paths are relative to the project root; you cannot touch files outside it.`;

/** Файл, ставший ссылкой после разрешения пути, не открывается (на Windows флага нет). */
const READ_FLAGS =
  fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
/** Кодовая точка UTF-8 — не больше 4 байт. */
const MAX_UTF8 = 4;

/** Файловые вызовы `readCapped` (подменяются в тесте). */
export interface ReadIO {
  openSync(path: string, flags: number): number;
  fstatSync(fd: number): { isFile(): boolean };
  readSync(fd: number, buffer: Uint8Array, offset: number, length: number, position: null): number;
  closeSync(fd: number): void;
}

const NODE_IO: ReadIO = { openSync, fstatSync, readSync, closeSync };

/**
 * Python `_read`: не больше `limit` символов (кодовых точек), файл целиком не читается —
 * только `(limit + 1) * 4` байт, которых хватает на `limit + 1` символ. Как текстовый режим
 * Python: битый UTF-8 — U+FFFD, `\r\n` и `\r` — `\n`, BOM остаётся. Ошибка чтения, каталог,
 * FIFO — пустая строка.
 */
export function readCapped(path: string, limit: number, io: ReadIO = NODE_IO): string {
  try {
    return readCappedStrict(path, limit, io);
  } catch {
    return "";
  }
}

/**
 * Как `readCapped`, но ошибка открытия или чтения — исключение, а не пустая строка
 * (не обычный файл — `LunaError`).
 */
export function readCappedStrict(path: string, limit: number, io: ReadIO = NODE_IO): string {
  const fd = io.openSync(path, READ_FLAGS);
  let raw: Buffer;
  try {
    if (!io.fstatSync(fd).isFile()) throw new LunaError(`${path} is not a regular file`);
    raw = Buffer.alloc((limit + 1) * MAX_UTF8);
    let got = 0;
    while (got < raw.length) {
      const n = io.readSync(fd, raw, got, raw.length - got, null);
      if (n <= 0) break;
      got += n;
    }
    raw = raw.subarray(0, got);
  } finally {
    io.closeSync(fd);
  }
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(raw).replace(/\r\n?/g, "\n");
  return pyLen(text) > limit ? `${pySlice(text, 0, limit)}\n… (truncated)` : text;
}

/** Файл проекта через `Workspace`: путь наружу (в том числе ссылкой) — `null`. */
function inside(workspace: Workspace, rel: string): string | null {
  try {
    return workspace.resolve(rel);
  } catch (err) {
    if (err instanceof ToolError) return null;
    throw err;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Python `PurePath.suffix`. */
function suffix(path: string): string {
  const name = basename(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(dot) : "";
}

const SYSTEMS: Readonly<Record<string, string>> = {
  darwin: "Darwin",
  linux: "Linux",
  win32: "Windows",
};
const WIN_MACHINES: Readonly<Record<string, string>> = {
  x86_64: "AMD64",
  arm64: "ARM64",
  aarch64: "ARM64",
  i686: "x86",
  i386: "x86",
};

/** Python `f"{platform.system()} {platform.machine()}"`. */
function platformLine(): string {
  const system = SYSTEMS[process.platform] ?? type();
  const arch = machine();
  return `${system} ${process.platform === "win32" ? (WIN_MACHINES[arch] ?? arch) : arch}`;
}

export interface SystemPromptOptions {
  root: AbsPath;
  skills?: readonly SkillInfo[];
  /** Файлы памяти от корня; без них — `memoryFiles(root)`. */
  memory?: readonly string[];
  extra?: string;
  now?: Date;
}

/**
 * Системный промпт: стабильные части первыми (кэш промпта). `AGENTS.md` и файлы памяти
 * читаются через `Workspace`: ссылка за пределы корня не читается (Python читает её).
 */
export function buildSystemPrompt(base: string, opts: SystemPromptOptions): string {
  const { root } = opts;
  const workspace = new Workspace(root);
  const env =
    `# Environment\n\nWorking directory: ${root}\n` +
    `Platform: ${platformLine()}\n` +
    `Shell: ${describeShell()}\nDate: ${localIsoDate(opts.now)}`;
  const parts = [rstrip(base), env];
  const agents = inside(workspace, "AGENTS.md");
  if (agents !== null && isFile(agents)) {
    parts.push(`# Project instructions (AGENTS.md)\n\n${readCapped(agents, MAX_MEMORY)}`);
  }
  const files = opts.memory ?? memoryFiles(root);
  if (files.length) {
    const read = (rel: string) => {
      const path = inside(workspace, rel);
      return path === null ? "" : readCapped(path, MAX_MEMORY);
    };
    const notes = files.map((rel) => `## ${rel}\n${read(rel)}`).join("\n\n");
    parts.push(`# Memory\n\n${notes}`);
  }
  const skills = opts.skills ?? [];
  if (skills.length) {
    const index = skills.map((s) => `- ${s.name}: ${s.description}`).join("\n");
    parts.push(`# Skills\n\nLoad one with the \`skill\` tool before following it.\n${index}`);
  }
  const extra = opts.extra ?? "";
  if (extra) parts.push(strip(extra));
  return `${parts.join("\n\n")}\n`;
}

/**
 * Картинка не больше `MAX_IMAGE_BYTES`: размер известен до чтения, читается не больше лимита.
 * Ошибку открытия Python не ловит (исключение) — здесь это `cannot be read: <code>`.
 */
function readImage(path: string): ImageRead {
  let fd: number;
  try {
    fd = openSync(path, READ_FLAGS);
  } catch (err) {
    return { error: errCode(err) };
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) return { error: "not a regular file" };
    if (info.size > MAX_IMAGE_BYTES) return { size: info.size };
    const buf = Buffer.alloc(MAX_IMAGE_BYTES + 1);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, null);
      if (n <= 0) break;
      got += n;
    }
    // файл вырос после fstat: настоящий размер — по новому fstat
    if (got > MAX_IMAGE_BYTES) return { size: Math.max(got, fstatSync(fd).size) };
    return { size: got, data: buf.subarray(0, got) };
  } catch (err) {
    return { error: errCode(err) };
  } finally {
    closeSync(fd);
  }
}

type ImageRead = { size: number; data?: Buffer } | { error: string };

const errCode = (err: unknown): string =>
  (err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.message : String(err));

/** Python `sorted(p.name + ("/" if p.is_dir() else "") for p in path.iterdir())`. */
function listDir(path: string): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(path, { withFileTypes: true });
  } catch {
    return [];
  }
  const dirMark = (e: Dirent) =>
    e.isDirectory() || (e.isSymbolicLink() && isDir(join(path, e.name))) ? "/" : "";
  return entries.map((e) => e.name + dirMark(e)).sort(comparePy);
}

/** Вложить файлы и каталоги `@path`; картинки становятся блоками изображений. */
export function expandMentions(
  text: string,
  workspace: Workspace,
): { text: string; images: ImageBlock[] } {
  let tokens: string[];
  try {
    tokens = shlexSplit(text);
  } catch (err) {
    if (!(err instanceof ShlexError)) throw err;
    tokens = splitWords(text);
  }
  let extra = "";
  const images: ImageBlock[] = [];
  for (const token of tokens) {
    if (!token.startsWith("@") || pyLen(token) < 2) continue;
    const rel = token.slice(1);
    let path: string;
    try {
      path = workspace.resolve(rel);
    } catch (err) {
      if (!(err instanceof ToolError)) throw err;
      extra +=
        err.kind === "outside_workspace"
          ? `\n(@${rel}: outside the project)`
          : `\n(@${rel}: invalid path)`;
      continue;
    }
    const media = IMAGES[pyLower(suffix(path))];
    if (isDir(path)) {
      extra += `\n\n<dir ${rel}>\n${listDir(path).join("\n")}\n</dir>`;
    } else if (isFile(path) && media !== undefined) {
      const image = readImage(path);
      if ("error" in image) {
        extra += `\n(@${rel}: cannot be read: ${image.error})`;
      } else if (image.data === undefined) {
        extra += `\n(@${rel}: image too large, ${(image.size / 1_048_576).toFixed(1)} MB)`;
      } else {
        images.push({ type: "image", media_type: media, data: image.data.toString("base64") });
        extra += `\n<image: ${rel}>`;
      }
    } else if (isFile(path)) {
      extra += `\n\n<attached: ${rel}>\n${readCapped(path, MAX_ATTACH)}\n</attached>`;
    } else {
      extra += `\n(@${rel}: not found)`;
    }
  }
  return { text: text + extra, images };
}

/** Файлы, которые заново, свежими с диска, прикладываются к каждому ходу. */
export class PinnedFiles {
  private readonly pinned = new Set<string>();

  add(...paths: string[]): void {
    for (const p of paths) this.pinned.add(p);
  }

  drop(...paths: string[]): void {
    for (const p of paths) this.pinned.delete(p);
  }

  /** Закреплённые пути по порядку. */
  get paths(): string[] {
    return [...this.pinned].sort(comparePy);
  }
}

/**
 * Текущее содержимое каждого существующего закреплённого файла. Путь разрешается через
 * `Workspace`: вне корня (в том числе ссылкой) — пропускается (Python читал бы его).
 */
export function renderPinned(pinned: PinnedFiles, root: string): string {
  const workspace = new Workspace(root);
  let out = "";
  for (const rel of pinned.paths) {
    const path = inside(workspace, rel);
    if (path !== null && isFile(path)) {
      out += `\n\n<attached: ${rel}>\n${readCapped(path, MAX_ATTACH)}\n</attached>`;
    }
  }
  return out;
}
