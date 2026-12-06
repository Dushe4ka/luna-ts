/**
 * Общие проверки файловой системы: одна реализация на всё ядро и приложение.
 */
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readSync,
  statSync,
} from "node:fs";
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

/**
 * Python `Path.read_text(encoding="utf-8")` с пределом: не больше `maxBytes` байт, строгий
 * UTF-8 (BOM сохраняется, как в Python). Ошибки — как у `fs` (нет файла — `ENOENT`); не обычный
 * файл (каталог, FIFO — открывается без ожидания писателя) или файл больше предела — `Error`.
 */
export function readTextBounded(path: string, maxBytes: number): string {
  const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error(`${path} is not a regular file`);
    if (info.size > maxBytes) throw new Error(`${path} is larger than ${maxBytes} bytes`);
    const buf = Buffer.alloc(maxBytes + 1);
    let size = 0;
    for (let n = 1; n > 0 && size < buf.length; size += n) {
      n = readSync(fd, buf, size, buf.length - size, null);
    }
    if (size > maxBytes) throw new Error(`${path} is larger than ${maxBytes} bytes`);
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf.subarray(0, size));
  } finally {
    closeSync(fd);
  }
}
