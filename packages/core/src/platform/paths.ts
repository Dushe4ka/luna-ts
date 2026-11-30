import { lstatSync, readlinkSync, realpathSync } from "node:fs";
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
      const real = realpathSync.native(current);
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

/** Каталог настроек Luna (тот же, что у Python-версии). */
export function userConfigDir(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, "luna");
  if (platform === "win32" && env.APPDATA) return win32.join(env.APPDATA, "luna");
  return join(homedir(), ".config", "luna");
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
