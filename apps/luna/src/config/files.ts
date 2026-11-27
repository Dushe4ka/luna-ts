import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

/**
 * Атомарно заменяет файл: текст кодируется до записи, пишется во временный файл рядом
 * (права `mode` с рождения, O_EXCL), fsync, rename. Symlink (stow) сохраняется: заменяется
 * его цель.
 */
function replaceFile(path: string, text: string, mode: number): void {
  const data = new TextEncoder().encode(text);
  let target = path;
  try {
    target = realpathSync(path);
  } catch {
    // файла ещё нет
  }
  mkdirSync(dirname(target), { recursive: true });
  const suffix = Math.random().toString(36).slice(2, 10);
  const tmp = join(dirname(target), `.${basename(target)}.${process.pid}.${suffix}.tmp`);
  const fd = openSync(tmp, "wx", mode);
  try {
    try {
      let offset = 0;
      while (offset < data.length) offset += writeSync(fd, data, offset);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, target);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** Файл с секретами: 0600 с рождения временного файла. */
export function writePrivate(path: string, text: string): void {
  replaceFile(path, text, 0o600);
}

/**
 * Обычный файл настроек (config.toml): права существующего файла сохраняются, у нового —
 * 0644 с учётом umask.
 */
export function writeAtomic(path: string, text: string): void {
  let mode = 0o644;
  try {
    mode = statSync(realpathSync(path)).mode & 0o777;
  } catch {
    // файла ещё нет
  }
  replaceFile(path, text, mode);
}

/** Межпроцессный lock переехал в ядро; приложение импортирует его отсюда, как раньше. */
export { withFileLock } from "@luna/core";
