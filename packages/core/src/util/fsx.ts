/**
 * Общие проверки файловой системы: одна реализация на всё ядро и приложение.
 */
import { statSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { realpathLoose } from "../platform/paths.ts";

/** Python `Path.is_file()`: ссылка — по цели; ошибка (нет файла, нет прав) — `false`. */
export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Python `Path.is_dir()`: ссылка — по цели; ошибка — `false`. */
export function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Python `Path.is_relative_to` для уже разрешённых путей: `child` совпадает с `parent` или
 * лежит внутри. Сравнение лексическое, ссылки не раскрываются.
 */
export function isWithin(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

const FOLD_CASE = process.platform === "win32" || process.platform === "darwin";

/**
 * {@link isWithin} по реальным путям (ссылки раскрыты) и без учёта регистра на macOS/Windows,
 * где файловая система его обычно не различает.
 */
export function isWithinReal(child: string, parent: string): boolean {
  const norm = (p: string) => (FOLD_CASE ? realpathLoose(p).toLowerCase() : realpathLoose(p));
  return isWithin(norm(child), norm(parent));
}
