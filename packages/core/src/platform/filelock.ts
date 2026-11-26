import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { dirname, resolve } from "node:path";

export interface FileLockOptions {
  /** Сколько ждать чужой lock, мс (по умолчанию 10 000). */
  timeoutMs?: number;
  /** Lock старше этого (по mtime) считается брошенным, мс (по умолчанию 30 000). */
  staleMs?: number;
  /** Ошибка по истечении `timeoutMs`. */
  onTimeout?: (lockPath: string) => Error;
}

/** Сколько пустой lock считается «ещё пишется», прежде чем его заберут. */
const FOREIGN_GRACE_MS = 300;
const POLL_MS = 25;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_STALE_MS = 30_000;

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

function newToken(): string {
  return `${process.pid}\n${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
}

/**
 * Одна попытка захвата: `"acquired"` — lock наш; `"retry"` — брошенный lock забран, можно
 * сразу пробовать снова; `"busy"` — lock держит живой владелец.
 */
function attempt(lockPath: string, token: string, stale: number): "acquired" | "retry" | "busy" {
  // Каталог lock'а мог исчезнуть, пока мы ждали (gc удаляет журнал целиком).
  mkdirSync(dirname(lockPath), { recursive: true });
  try {
    const fd = openSync(lockPath, "wx", 0o600);
    try {
      writeSync(fd, token);
    } finally {
      closeSync(fd);
    }
    return "acquired";
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const content = readLock(lockPath);
    if (content !== null) {
      const [first = "", owner = ""] = content.split("\n");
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
      const foreign = !(Number.isInteger(pid) && pid > 0 && owner) && age > FOREIGN_GRACE_MS;
      if (old || dead || foreign) {
        takeOver(lockPath, content);
        return "retry";
      }
    }
    return "busy";
  }
}

function release(lockPath: string, token: string): void {
  if (readLock(lockPath) === token) rmSync(lockPath, { force: true });
}

function timeoutError(lockPath: string, opts: FileLockOptions): Error {
  return opts.onTimeout?.(lockPath) ?? new Error(`timed out waiting for ${lockPath}`);
}

/**
 * Межпроцессная блокировка на файле-маркере (в Bun нет flock). В файле — pid и токен
 * владельца: чужой lock забирается, только если владелец мёртв или lock старше `staleMs`;
 * снимается lock только со своим токеном. Ожидание блокирует поток (`Atomics.wait`).
 *
 * Не реентерабелен. Не смешивайте с `withFileLockAsync` на одном пути в одном процессе:
 * синхронное ожидание блокирует event loop, async-держатель не может отпустить lock, и оба
 * стоят до `timeoutMs`.
 */
export function withFileLock<T>(lockPath: string, fn: () => T, opts: FileLockOptions = {}): T {
  const stale = opts.staleMs ?? DEFAULT_STALE_MS;
  const deadline = Date.now() + (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const token = newToken();
  for (;;) {
    const state = attempt(lockPath, token, stale);
    if (state === "acquired") break;
    if (state === "retry") continue;
    if (Date.now() > deadline) throw timeoutError(lockPath, opts);
    sleepSync(POLL_MS);
  }
  try {
    return fn();
  } finally {
    release(lockPath, token);
  }
}

/** Хвост очереди держателей на каждый lock-файл этого процесса. */
const queues = new Map<string, Promise<void>>();

/**
 * Асинхронный вариант `withFileLock`. Внутри процесса вызовы на один путь выстраиваются в
 * очередь промисов (ждут друг друга, не блокируя event loop), между процессами — тот же
 * lock-файл с pid и токеном; ожидание чужого владельца — `await sleep`. `timeoutMs`
 * отсчитывается от начала ожидания lock-файла, очередь своего процесса ждётся без срока.
 *
 * Не реентерабелен: вложенный вызов на тот же путь из `fn` ждёт сам себя вечно. Смешивать
 * с синхронным `withFileLock` на одном пути в одном процессе нельзя (взаимная блокировка).
 */
export async function withFileLockAsync<T>(
  lockPath: string,
  fn: () => Promise<T>,
  opts: FileLockOptions = {},
): Promise<T> {
  const key = resolve(lockPath);
  const previous = queues.get(key) ?? Promise.resolve();
  let done!: () => void;
  const mine = new Promise<void>((r) => {
    done = r;
  });
  const tail = previous.then(() => mine);
  queues.set(key, tail);
  await previous;
  try {
    const stale = opts.staleMs ?? DEFAULT_STALE_MS;
    const deadline = Date.now() + (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const token = newToken();
    for (;;) {
      const state = attempt(lockPath, token, stale);
      if (state === "acquired") break;
      if (state === "retry") continue;
      if (Date.now() > deadline) throw timeoutError(lockPath, opts);
      await Bun.sleep(POLL_MS);
    }
    try {
      return await fn();
    } finally {
      release(lockPath, token);
    }
  } finally {
    done();
    if (queues.get(key) === tail) queues.delete(key);
  }
}

/** Сколько раз подряд неблокирующий захват может забрать брошенный lock. */
const TRY_ROUNDS = 3;

/**
 * Неблокирующий захват: функция снятия, либо `null`, если lock держит живой владелец
 * (в том числе этот же процесс).
 */
export function tryFileLock(
  lockPath: string,
  opts: { staleMs?: number } = {},
): (() => void) | null {
  const stale = opts.staleMs ?? DEFAULT_STALE_MS;
  const token = newToken();
  for (let round = 0; round < TRY_ROUNDS; round++) {
    const state = attempt(lockPath, token, stale);
    if (state === "busy") return null;
    if (state === "acquired") return () => release(lockPath, token);
  }
  return null;
}
