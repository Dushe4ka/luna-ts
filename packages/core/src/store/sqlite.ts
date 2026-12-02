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

/** Самая длинная пауза между попытками, мс: синхронный сон держит цикл событий. */
const MAX_PAUSE_MS = 50;

/**
 * Открыть базу `path` с `busy_timeout`, режимом журнала, схемой и миграцией; на SQLITE_BUSY
 * соединение закрывается и всё повторяется (пауза 5 → 50 мс) до `timeoutMs`. Другие ошибки
 * пробрасываются сразу.
 *
 * Срок общий: `busy_timeout` каждой попытки — не больше оставшегося времени, а открытая база
 * получает полный {@link BUSY_TIMEOUT_MS}. API синхронное (его зовут конструкторы `EventLog` и
 * `ProjectIndex`), поэтому пауза — `Bun.sleepSync`, но короткая. Открытие под конкуренцией
 * блокирует цикл событий вызывающего: журнал сервера открывается один раз до прослушивания
 * порта, но проверка доверия сервера (`server/trust.ts`) открывает `ProjectIndex` на каждый
 * запрос, и такой запрос может держать цикл до `timeoutMs` — ожидание блокировки внутри
 * SQLite синхронно и без пауз. Асинхронное открытие для этого пути отложено (фаза 4b/6).
 */
export function openSqlite(path: string, opts: OpenSqliteOptions = {}): Database {
  const deadline = Date.now() + (opts.timeoutMs ?? BUSY_TIMEOUT_MS);
  let pause = 5;
  for (;;) {
    const remaining = Math.max(1, deadline - Date.now());
    const db = new Database(path, { create: true });
    try {
      // busy_timeout — первым: всё, что ниже, ждёт обычную блокировку, а не падает
      db.run(`PRAGMA busy_timeout=${Math.min(BUSY_TIMEOUT_MS, remaining)}`);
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
      db.run(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`);
      return db;
    } catch (err) {
      db.close();
      const left = deadline - Date.now();
      if (!isBusy(err) || left <= 0) throw err;
      Bun.sleepSync(Math.min(pause, left));
      pause = Math.min(pause * 2, MAX_PAUSE_MS);
    }
  }
}
