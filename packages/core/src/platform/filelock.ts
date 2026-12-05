import {
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, resolve } from "node:path";

export interface FileLockOptions {
  /** Сколько ждать чужой lock, мс (по умолчанию 10 000). */
  timeoutMs?: number;
  /**
   * Lock старше этого считается брошенным, мс (по умолчанию 30 000). Возраст считается по
   * времени создания, записанному в самом файле (у lock'а старого формата — по mtime).
   */
  staleMs?: number;
  /** Ошибка по истечении `timeoutMs`. */
  onTimeout?: (lockPath: string) => Error;
}

/** Сколько пустой или чужого формата lock считается «ещё пишется», прежде чем его заберут. */
const FOREIGN_GRACE_MS = 300;
/** Маркер перехвата держится микросекунды; старше этого — его владелец завис или упал. */
const BREAK_STALE_MS = 5_000;
const POLL_MS = 25;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_STALE_MS = 30_000;

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const errCode = (err: unknown) => (err as NodeJS.ErrnoException).code;

/** Жив ли процесс-владелец; при неопределённости считаем живым. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errCode(err) !== "ESRCH";
  }
}

function readLock(lockPath: string): string | null {
  try {
    return readFileSync(lockPath, "utf8");
  } catch {
    return null;
  }
}

const uniqueSuffix = () => `${process.pid}.${Math.random().toString(36).slice(2, 10)}`;

/** Содержимое lock-файла: pid владельца, его токен и время создания (мс эпохи). */
function newContent(): string {
  return `${process.pid}\n${Math.random().toString(36).slice(2)}${Date.now().toString(36)}\n${Date.now()}`;
}

/**
 * Атомарно создаёт `path` сразу с содержимым: временный файл рядом + `link` (не заменяет
 * существующий). Чужой процесс никогда не видит пустой lock. `false` — файл уже есть. Где
 * жёстких ссылок нет (FAT, некоторые сетевые ФС) — `open("wx")` и запись.
 */
function createExclusive(path: string, content: string): boolean {
  const tmp = `${path}.${uniqueSuffix()}.tmp`;
  try {
    writeFileSync(tmp, content, { mode: 0o600, flag: "wx" });
    try {
      linkSync(tmp, path);
      return true;
    } catch (err) {
      if (errCode(err) === "EEXIST") return false;
    }
  } catch (err) {
    if (errCode(err) === "EEXIST") return false;
    throw err;
  } finally {
    rmSync(tmp, { force: true });
  }
  try {
    const fd = openSync(path, "wx", 0o600);
    try {
      writeSync(fd, content);
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (err) {
    if (errCode(err) === "EEXIST") return false;
    throw err;
  }
}

/**
 * Удаляет `path`, только если в нём всё ещё `observed`: переименование в уникальное имя,
 * сверка и, если под именем оказался чужой (новый) lock, возврат его на место без замены.
 */
function removeIfUnchanged(path: string, observed: string): void {
  const grave = `${path}.stale.${uniqueSuffix()}`;
  try {
    renameSync(path, grave);
  } catch {
    return; // файл уже снят или переименован другим процессом
  }
  try {
    if (readLock(grave) !== observed) {
      try {
        linkSync(grave, path);
      } catch (err) {
        if (errCode(err) !== "EEXIST" && !existsSync(path)) {
          try {
            renameSync(grave, path);
          } catch {
            // уже занят — новый владелец есть
          }
        }
      }
    }
  } finally {
    rmSync(grave, { force: true });
  }
}

interface LockInfo {
  pid: number;
  /** pid и токен на месте; иначе lock пустой или чужого формата. */
  wellFormed: boolean;
  ageMs: number;
}

function inspect(path: string, content: string): LockInfo {
  const [first = "", owner = "", created = ""] = content.split("\n");
  const pid = Number.parseInt(first, 10);
  const createdMs = Number(created);
  let ageMs = 0;
  if (created !== "" && Number.isFinite(createdMs)) {
    ageMs = Date.now() - createdMs;
  } else {
    try {
      ageMs = Date.now() - statSync(path).mtimeMs;
    } catch {
      // lock уже сняли
    }
  }
  return { pid, wellFormed: Number.isInteger(pid) && pid > 0 && owner !== "", ageMs };
}

const isDead = (pid: number) =>
  Number.isInteger(pid) && pid > 0 && pid !== process.pid && !pidAlive(pid);

/**
 * Забирает брошенный lock. Удаляет его только держатель маркера `<lock>.break` (создаётся
 * атомарно, как сам lock) и только если в lock'е всё ещё то, что видели: два процесса,
 * увидевшие один брошенный lock, не снимут lock, который тем временем занял третий.
 * `true` — брошенный lock снят; `false` — его перехватывает другой процесс.
 */
function takeOver(lockPath: string, observed: string): boolean {
  const breakPath = `${lockPath}.break`;
  const mine = newContent();
  if (!createExclusive(breakPath, mine)) {
    const held = readLock(breakPath);
    if (held !== null) {
      const info = inspect(breakPath, held);
      const abandoned = isDead(info.pid) || info.ageMs > BREAK_STALE_MS;
      if (abandoned || (!info.wellFormed && info.ageMs > FOREIGN_GRACE_MS)) {
        removeIfUnchanged(breakPath, held);
      }
    }
    return false;
  }
  try {
    if (readLock(lockPath) !== observed) return true; // уже сняли — пробуем захватить снова
    removeIfUnchanged(lockPath, observed);
    return true;
  } finally {
    removeIfUnchanged(breakPath, mine);
  }
}

/**
 * Одна попытка захвата: `"acquired"` — lock наш; `"retry"` — брошенный lock снят, можно
 * сразу пробовать снова; `"busy"` — lock держит живой владелец (или его сейчас перехватывает
 * другой процесс).
 */
function attempt(lockPath: string, content: string, stale: number): "acquired" | "retry" | "busy" {
  // Каталог lock'а мог исчезнуть, пока мы ждали (gc удаляет журнал целиком).
  mkdirSync(dirname(lockPath), { recursive: true });
  if (createExclusive(lockPath, content)) return "acquired";
  const held = readLock(lockPath);
  if (held === null) return "retry"; // сняли между попытками
  const info = inspect(lockPath, held);
  const old = info.ageMs > stale;
  // Пустой или чужого формата lock (например, оставленный flock-версией на Python) —
  // брошенный, после короткой отсрочки на случай записи без жёстких ссылок.
  const foreign = !info.wellFormed && info.ageMs > FOREIGN_GRACE_MS;
  if (old || isDead(info.pid) || foreign) return takeOver(lockPath, held) ? "retry" : "busy";
  return "busy";
}

function release(lockPath: string, token: string): void {
  removeIfUnchanged(lockPath, token);
}

function timeoutError(lockPath: string, opts: FileLockOptions): Error {
  return opts.onTimeout?.(lockPath) ?? new Error(`timed out waiting for ${lockPath}`);
}

/**
 * Межпроцессная блокировка на файле-маркере (в Bun нет flock). Файл создаётся атомарно
 * (`link` готового временного файла), в нём — pid, токен владельца и время создания: чужой
 * lock забирается, только если владелец мёртв или lock старше `staleMs`, и только одним
 * процессом (маркер `<lock>.break`); снимается lock только со своим токеном. Ожидание блокирует поток (`Atomics.wait`).
 *
 * Не реентерабелен. Не смешивайте с `withFileLockAsync` на одном пути в одном процессе:
 * синхронное ожидание блокирует event loop, async-держатель не может отпустить lock, и оба
 * стоят до `timeoutMs`.
 */
export function withFileLock<T>(lockPath: string, fn: () => T, opts: FileLockOptions = {}): T {
  const stale = opts.staleMs ?? DEFAULT_STALE_MS;
  const deadline = Date.now() + (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const token = newContent();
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
    const token = newContent();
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
  const token = newContent();
  for (let round = 0; round < TRY_ROUNDS; round++) {
    const state = attempt(lockPath, token, stale);
    if (state === "busy") return null;
    if (state === "acquired") return () => release(lockPath, token);
  }
  return null;
}
