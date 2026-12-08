import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { LunaError, ToolError } from "./errors.ts";
import { type AbsPath, type RelPath, realpathLoose } from "./platform/paths.ts";
import { isWithin } from "./util/fsx.ts";

const IS_WIN = process.platform === "win32";
const DRIVE_LETTER = /^[A-Za-z]:[\\/]/;
const UNC = /^\\\\/;
/** Корневая форма без диска — «виртуальный корень» агента. */
const ROOT_FORMS: ReadonlySet<string> = new Set(["", ".", "/"]);
/**
 * Длиннее путь не открыть ни на одной ОС (PATH_MAX Linux — 4096), а разбор такого пути
 * квадратичен: `"a/".repeat(100_000)` занимал секунды на каждый вызов.
 */
const MAX_PATH_LENGTH = 4096;

/** `\` — разделитель на любой ОС: все методы читают путь агента одинаково. */
const slashes = (path: string) => path.replaceAll("\\", "/");

export const IGNORED_DIRS: ReadonlySet<string> = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  ".luna",
  "dist",
  "build",
  ".tox",
]);

/** Корень проекта и правила, по которым пути агента разрешаются внутрь него. */
export class Workspace {
  readonly root: AbsPath;
  /** Пока `true` (уровень `full`), файловые пути могут указывать за пределы проекта. */
  private readonly allowOutside: () => boolean;

  constructor(root: string, opts: { allowOutside?: () => boolean } = {}) {
    this.root = realpathLoose(root) as AbsPath;
    this.allowOutside = opts.allowOutside ?? (() => false);
  }

  /** Абсолютный путь для пути агента или `ToolError` (`outside_workspace` / `invalid_path`). */
  resolve(path: string): AbsPath {
    const original = String(path ?? "").trim();
    const raw = slashes(original);
    if (raw.includes("\0")) {
      throw new ToolError(
        `invalid path: ${JSON.stringify(raw)} (embedded null byte)`,
        "invalid_path",
      );
    }
    if (raw.length > MAX_PATH_LENGTH) {
      throw new ToolError(
        `invalid path: ${JSON.stringify(raw)} (File name too long)`,
        "invalid_path",
      );
    }
    const foreign = DRIVE_LETTER.test(original) || UNC.test(original);
    if (foreign && !IS_WIN) throw this.outside(raw);
    if (ROOT_FORMS.has(raw)) return this.root;

    let candidate = expandHome(raw);
    if (this.allowOutside() && (foreign || isAbsolute(candidate) || raw.startsWith("/"))) {
      const real = this.real(candidate);
      // `full`: путь в проекте, путь с диском и существующий путь вне корня — настоящие пути
      if (foreign || this.under(real) || existsSync(real)) return real as AbsPath;
      // та же эвристика, что ниже `full`: `/src/app.ts` (первой части нет на хосте, но есть
      // в проекте или нет нигде) — путь в проекте, а не `C:\src\app.ts`; иначе путь агента
      // менял бы смысл при смене уровня
      const parts = posixParts(raw).slice(1);
      const first = parts[0] ?? "";
      const hostBase = raw.startsWith("~") ? homedir() : "/";
      const onHost = first !== "" && existsSync(join(hostBase, first));
      const inProject = first !== "" && existsSync(join(this.root, first));
      if (onHost && !inProject) return real as AbsPath;
      return this.real(join(this.root, ...parts)) as AbsPath;
    }
    if (foreign) {
      // настоящий абсолютный путь Windows: принимается внутри корня, не переназначается
    } else if (isAbsolute(candidate) || raw.startsWith("/")) {
      if (!this.under(this.real(candidate))) {
        // Python: `PurePosixPath(raw).parts[1:]` — первая часть (корень `/` или `~`)
        // отбрасывается, так что `~/.env` — это `<root>/.env`
        const parts = posixParts(raw).slice(1);
        const first = parts[0] ?? "";
        const onHost = first !== "" && existsSync(join("/", first));
        const inProject = first !== "" && existsSync(join(this.root, first));
        if (onHost && !inProject) throw this.outside(raw);
        candidate = join(this.root, ...parts);
      }
    } else {
      candidate = join(this.root, candidate);
    }
    const resolved = this.real(candidate);
    if (!this.under(resolved) && !this.allowOutside()) throw this.outside(raw);
    return resolved as AbsPath;
  }

  /** Как resolve, но последний компонент пути не раскрывается (для delete симлинка). */
  resolveEntry(path: string): AbsPath {
    const norm = slashes(path);
    const name = basename(norm.replace(/\/+$/, ""));
    if (name === "" || name === "." || name === "..") return this.resolve(norm);
    const parent = this.resolve(join(norm, ".."));
    const entry = join(parent, name);
    if (!this.under(entry) && !this.allowOutside()) throw this.outside(path);
    return entry as AbsPath;
  }

  /** Путь относительно корня, с `/`. */
  rel(path: string): RelPath {
    const norm = slashes(path);
    const absolute = isAbsolute(norm) ? this.real(norm) : this.resolve(norm);
    if (!this.under(absolute)) throw this.outside(path);
    const rel = relative(this.root, absolute).split(sep).join("/");
    return (rel || ".") as RelPath;
  }

  /**
   * Имя уже разрешённого пути (`resolve` / `resolveEntry`) для вывода и учёта прочитанного:
   * относительно корня с `/`, без раскрытия ссылок; вне проекта (только пока разрешено,
   * уровень `full`) — сам абсолютный путь с `/`, иначе `outside the project`.
   */
  label(abs: string): RelPath {
    if (this.under(abs)) return (relative(this.root, abs).split(sep).join("/") || ".") as RelPath;
    if (!this.allowOutside()) throw this.outside(abs);
    return abs.replaceAll("\\", "/") as RelPath;
  }

  static ignored(rel: string): boolean {
    return rel.split("/").some((part) => IGNORED_DIRS.has(part));
  }

  private real(path: string): string {
    try {
      return realpathLoose(path);
    } catch (err) {
      if (err instanceof LunaError) throw new ToolError(err.message, "invalid_path");
      throw err;
    }
  }

  /** Лежит ли уже разрешённый абсолютный путь внутри корня проекта (лексически). */
  contains(path: string): boolean {
    return isWithin(path, this.root);
  }

  private under(path: string): boolean {
    return this.contains(path);
  }

  private outside(raw: string): ToolError {
    return new ToolError(
      `outside the project: ${raw} (project root is ${this.root})`,
      "outside_workspace",
    );
  }
}

/** Python `PurePosixPath(raw).parts`: корень (`/`, ровно `//`) и непустые части без `.`. */
function posixParts(raw: string): string[] {
  const parts: string[] = [];
  if (raw.startsWith("/")) parts.push(raw.startsWith("//") && !raw.startsWith("///") ? "//" : "/");
  for (const part of raw.split("/")) if (part !== "" && part !== ".") parts.push(part);
  return parts;
}

function expandHome(raw: string): string {
  if (raw === "~") return homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return join(homedir(), raw.slice(2));
  return raw;
}
