import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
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

/**
 * Как Python `Path.resolve()`: раскрывает симлинки существующей части пути,
 * а несуществующий хвост просто дописывает (realpath требует существования).
 */
export function realpathLoose(path: string): string {
  const absolute = resolve(path);
  const tail: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const real = realpathSync.native(current);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      tail.push(basename(current));
      current = parent;
    }
  }
}
