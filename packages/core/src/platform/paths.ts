import { dlopen, ptr } from "bun:ffi";
import { lstatSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, win32 } from "node:path";
import { LunaError } from "../errors.ts";

declare const brand: unique symbol;
type Brand<T, B extends string> = T & { readonly [brand]: B };

/** Абсолютный нормализованный путь на этой машине. Создаётся только здесь и в `Workspace`. */
export type AbsPath = Brand<string, "AbsPath">;
/** Путь относительно корня проекта, всегда с `/`; корень — `"."`. */
export type RelPath = Brand<string, "RelPath">;

export function toAbsPath(path: string): AbsPath {
  if (!isAbsolute(path)) throw new LunaError(`not an absolute path: ${path}`);
  return realpathLoose(path) as AbsPath;
}

const MAX_SYMLINK_HOPS = 40;

// В Bun на macOS оба варианта fs.realpathSync открывают путь (openat).
// Даже список старых чатов тогда ждёт диалога доступа к «Документам».
// Обычный realpath из libSystem раскрывает ссылки по метаданным (getattrlist).
function loadDarwinRealpath() {
  try {
    return dlopen("/usr/lib/libSystem.B.dylib", {
      realpath: { args: ["ptr", "ptr"], returns: "ptr" },
    });
  } catch {
    return null;
  }
}

const darwin = process.platform === "darwin" ? loadDarwinRealpath() : null;
const DARWIN_PATH_MAX = 1024;

/** Каноническое имя существующего пути со строгой проверкой всех компонентов. */
export function canonicalPath(path: string): string {
  if (!darwin) return realpathSync.native(path);
  if (path.includes("\0")) throw new LunaError("invalid path");
  const input = Buffer.from(`${path}\0`);
  const output = Buffer.alloc(DARWIN_PATH_MAX);
  if (!darwin.symbols.realpath(ptr(input), ptr(output))) {
    throw new LunaError("cannot resolve path");
  }
  return output.toString("utf8", 0, output.indexOf(0));
}

/**
 * Как Python `Path.resolve()`: раскрывает симлинки существующей части пути,
 * а несуществующий хвост просто дописывает (realpath требует существования).
 * Битая ссылка (цель не существует) раскрывается по `readlink`, иначе через неё
 * можно выйти за корень проекта. Цикл ссылок — `LunaError`.
 */
export function realpathLoose(path: string, hops = 0): string {
  const absolute = resolve(path);
  const tail: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const real = canonicalPath(current);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch {
      if (isSymlink(current)) {
        if (hops >= MAX_SYMLINK_HOPS) throw new LunaError(`too many symlinks: ${path}`);
        const target = resolve(dirname(current), readlinkSync(current));
        const real = realpathLoose(target, hops + 1);
        return tail.length ? join(real, ...tail.reverse()) : real;
      }
      const parent = dirname(current);
      if (parent === current) return absolute;
      tail.push(basename(current));
      current = parent;
    }
  }
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

const PROFILE_FILES = new Set([
  "luna.db",
  "sessions.db",
  "config.toml",
  "credentials.toml",
  "mcp.json",
  "subagents.toml",
  "registry.toml",
  "disabled-extensions.json",
]);
const PROFILE_DIRS = new Set(["skills", "skill-overrides", "commands", "themes", "mcp-tokens"]);

/** В Roaming/Luna также живёт Electron. Проверяем только имена и типы данных агента. */
function hasAgentProfile(dir: string): boolean {
  try {
    return readdirSync(dir, { withFileTypes: true }).some((entry) => {
      const name = entry.name.toLowerCase();
      if (PROFILE_DIRS.has(name)) return entry.isDirectory() || entry.isSymbolicLink();
      return (
        (PROFILE_FILES.has(name) || name.endsWith(".dpapi")) &&
        (entry.isFile() || entry.isSymbolicLink())
      );
    });
  } catch (err) {
    // При ошибке доступа не переключаем пользователя на пустую базу.
    const code = (err as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

/** XDG имеет приоритет. На Windows сохраняем существующий профиль без переноса. */
export function userConfigDir(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, "luna");
  if (platform === "win32") {
    const home = env.USERPROFILE || env.HOME;
    if (env.APPDATA && (!home || hasAgentProfile(join(env.APPDATA, "luna")))) {
      return win32.join(env.APPDATA, "luna");
    }
    // Не смешиваем пользовательский mcp.json с проектным в ~/.luna.
    if (home) return win32.join(home, ".luna", "profile");
  }
  return join(env.HOME || homedir(), ".config", "luna");
}

/**
 * Каталог состояния Luna вне проектов (теневые git-репозитории и журналы /undo):
 * `$XDG_STATE_HOME/luna` → `%LOCALAPPDATA%\luna\state` → `~/.local/state/luna`.
 */
export function userStateDir(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (env.XDG_STATE_HOME) return join(env.XDG_STATE_HOME, "luna");
  if (platform === "win32" && env.LOCALAPPDATA)
    return win32.join(env.LOCALAPPDATA, "luna", "state");
  // как Python `expanduser("~")`: на POSIX — `$HOME`
  const home = (platform !== "win32" && env.HOME) || homedir();
  return join(home, ".local", "state", "luna");
}
