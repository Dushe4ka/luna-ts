import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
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

/** Сколько пустой lock считается «ещё пишется», прежде чем его заберут. */
const FOREIGN_GRACE_MS = 300;

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Жив ли процесс-владелец; при неопределённости считаем живым. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function readLock(lockPath: string): string | null {
  try {
    return readFileSync(lockPath, "utf8");
  } catch {
    return null;
  }
}

/**
 * Забирает брошенный lock: переименование в уникальное имя выигрывает ровно один процесс,
 * затем файл удаляется. Если под именем оказался уже чужой (свежий) lock — возвращаем его.
 */
function takeOver(lockPath: string, observed: string): void {
  const grave = `${lockPath}.stale.${process.pid}.${Math.random().toString(36).slice(2, 10)}`;
  try {
    renameSync(lockPath, grave);
  } catch {
    return; // другой процесс успел раньше
  }
  if (readLock(grave) !== observed && !existsSync(lockPath)) {
    try {
      renameSync(grave, lockPath);
      return;
    } catch {
      // уже занят — просто удаляем
    }
  }
  rmSync(grave, { force: true });
}

/**
 * Межпроцессная блокировка на файле-маркере (в Bun нет flock). В файле — pid и токен
 * владельца: чужой lock забирается, только если владелец мёртв или lock старше `staleMs`;
 * снимается lock только со своим токеном.
 */
export function withFileLock<T>(
  lockPath: string,
  fn: () => T,
  opts: { timeoutMs?: number; staleMs?: number; onTimeout?: (lockPath: string) => Error } = {},
): T {
  const timeout = opts.timeoutMs ?? 10_000;
  const stale = opts.staleMs ?? 30_000;
  const deadline = Date.now() + timeout;
  const token = `${process.pid}\n${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  mkdirSync(dirname(lockPath), { recursive: true });
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeSync(fd, token);
      } finally {
        closeSync(fd);
      }
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const content = readLock(lockPath);
      if (content !== null) {
        const [first = "", token = ""] = content.split("\n");
        const pid = Number.parseInt(first, 10);
        let age = 0;
        try {
          age = Date.now() - statSync(lockPath).mtimeMs;
        } catch {
          // lock уже сняли
        }
        const old = age > stale;
        const dead = Number.isInteger(pid) && pid > 0 && pid !== process.pid && !pidAlive(pid);
        // Пустой или чужого формата lock (например, оставленный flock-версией на Python) —
        // брошенный. Короткая отсрочка: наш же lock между открытием и записью токена пуст.
        const foreign = !(Number.isInteger(pid) && pid > 0 && token) && age > FOREIGN_GRACE_MS;
        if (old || dead || foreign) {
          takeOver(lockPath, content);
          continue;
        }
      }
      if (Date.now() > deadline) {
        throw opts.onTimeout?.(lockPath) ?? new Error(`timed out waiting for ${lockPath}`);
      }
      sleepSync(25);
    }
  }
  try {
    return fn();
  } finally {
    if (readLock(lockPath) === token) rmSync(lockPath, { force: true });
  }
}
