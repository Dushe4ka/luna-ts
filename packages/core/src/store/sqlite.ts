/**
 * Открытие общей базы `luna.db`, которую одновременно открывают несколько процессов (сервер,
 * `luna run`, TUI).
 *
 * `busy_timeout` спасает не всё: переход свежей базы в WAL и подъём блокировки SHARED →
 * RESERVED, пока соседнее соединение меняет режим журнала, возвращают SQLITE_BUSY сразу, без
 * вызова обработчика ожидания. Поэтому открытие целиком — режим журнала, схема под
 * `BEGIN IMMEDIATE` и миграция — повторяется на SQLITE_BUSY с короткой паузой, в пределах
 * того же `busy_timeout`.
 */
import { Database } from "bun:sqlite";

/** `PRAGMA busy_timeout` общих баз Luna, мс. */
export const BUSY_TIMEOUT_MS = 30_000;

export interface OpenSqliteOptions {
  /** Перевести базу в WAL (`journal_mode=WAL`, `synchronous=NORMAL`). */
  wal?: boolean;
  /** DDL схемы; выполняется под `BEGIN IMMEDIATE`. */
  schema?: (db: Database) => void;
  /** После схемы, вне её транзакции (миграции со своей `BEGIN IMMEDIATE`). */
  after?: (db: Database) => void;
  /** Сколько всего повторять открытие на SQLITE_BUSY, мс. */
  timeoutMs?: number;
}

/** Ошибка SQLite «база занята» (`SQLITE_BUSY*`, `database is locked`). */
export function isBusy(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const { code, errno } = err as Error & { code?: unknown; errno?: unknown };
  return (
    errno === 5 ||
    (typeof code === "string" && code.startsWith("SQLITE_BUSY")) ||
    err.message.includes("database is locked")
  );
}

/**
 * Открыть базу `path` с `busy_timeout`, режимом журнала, схемой и миграцией; на SQLITE_BUSY
 * соединение закрывается и всё повторяется (пауза 5 → 200 мс) до `timeoutMs`. Другие ошибки
 * пробрасываются сразу.
 */
export function openSqlite(path: string, opts: OpenSqliteOptions = {}): Database {
  const deadline = Date.now() + (opts.timeoutMs ?? BUSY_TIMEOUT_MS);
  let pause = 5;
  for (;;) {
    const db = new Database(path, { create: true });
    try {
      // busy_timeout — первым: всё, что ниже, ждёт обычную блокировку, а не падает
      db.run(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`);
      if (opts.wal) {
        db.run("PRAGMA journal_mode=WAL");
        db.run("PRAGMA synchronous=NORMAL");
      }
      if (opts.schema) {
        db.run("BEGIN IMMEDIATE");
        try {
          opts.schema(db);
          db.run("COMMIT");
        } catch (err) {
          try {
            db.run("ROLLBACK");
          } catch {
            // транзакция уже закрыта
          }
          throw err;
        }
      }
      opts.after?.(db);
      return db;
    } catch (err) {
      db.close();
      if (!isBusy(err) || Date.now() >= deadline) throw err;
      Bun.sleepSync(pause);
      pause = Math.min(pause * 2, 200);
    }
  }
}
