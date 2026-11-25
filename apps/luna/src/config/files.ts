import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

/**
 * Атомарно заменяет файл: текст кодируется до записи, пишется во временный файл рядом
 * (0600 с рождения, O_EXCL), fsync, rename. Symlink (stow) сохраняется: заменяется его цель.
 */
export function writePrivate(path: string, text: string): void {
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
  const fd = openSync(tmp, "wx", 0o600);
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

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Межпроцессная блокировка на файле-маркере (в Bun нет flock). */
export function withFileLock<T>(
  lockPath: string,
  fn: () => T,
  opts: { timeoutMs?: number; staleMs?: number } = {},
): T {
  const timeout = opts.timeoutMs ?? 10_000;
  const stale = opts.staleMs ?? 30_000;
  const deadline = Date.now() + timeout;
  mkdirSync(dirname(lockPath), { recursive: true });
  for (;;) {
    try {
      closeSync(openSync(lockPath, "wx", 0o600));
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > stale) unlinkSync(lockPath);
      } catch {
        // lock уже сняли
      }
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${lockPath}`);
      sleepSync(25);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lockPath, { force: true });
  }
}
