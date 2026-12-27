/**
 * Индекс проектов: точные каталоги запуска и доверие к ним (порт `PY/luna/core/projects.py`).
 *
 * Таблица `luna_projects` живёт в том же `luna.db`, что и журнал сессий. Fail closed:
 * недоступная база — папка не доверена, а не доверена молча.
 */
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { LunaError } from "../errors.ts";
import { type AbsPath, realpathLoose } from "../platform/paths.ts";
import { BUSY_TIMEOUT_MS, openSqlite } from "./sqlite.ts";

const DDL =
  "CREATE TABLE IF NOT EXISTS luna_projects(" +
  "path TEXT PRIMARY KEY, trusted_at REAL, last_opened REAL NOT NULL)";

const now = () => Date.now() / 1000;
/**
 * Ключ — реальный путь. `realpathSync.native` на macOS ещё и приводит регистр к записанному
 * на диске (`/tmp/Proj` и `/tmp/proj` — одна папка), это строже `Path.resolve()` Python.
 */
const key = (path: AbsPath) => realpathLoose(path);
const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Таблица `luna_projects` внутри `luna.db`. */
export class ProjectIndex {
  private readonly db: Database | null;
  private readonly openError: string | null;

  /**
   * `readonly` — только чтение (проверка доверия сервера): без создания базы, режима журнала
   * и схемы под `BEGIN IMMEDIATE`, поэтому соединение не ждёт пишущих (WAL) и его можно
   * держать открытым; чужие записи видны на следующем запросе. Нет базы — индекс закрыт.
   */
  constructor(
    readonly dbPath: string,
    opts: { readonly?: boolean } = {},
  ) {
    let db: Database | null = null;
    let openError: string | null = null;
    try {
      if (opts.readonly) {
        db = new Database(dbPath, { readonly: true });
        db.run(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`);
      } else {
        if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
        // открытие повторяется на SQLITE_BUSY: см. `openSqlite`
        db = openSqlite(dbPath, { wal: true, schema: (d) => d.run(DDL) });
      }
    } catch (err) {
      db?.close();
      db = null;
      openError = reason(err);
    }
    this.db = db;
    this.openError = openError;
  }

  /** Доверена ли папка; при любой ошибке базы — `false`. */
  isTrusted(path: AbsPath): boolean {
    if (this.db === null) return false;
    try {
      const row = this.db
        .query<{ trusted_at: number | null }, [string]>(
          "SELECT trusted_at FROM luna_projects WHERE path = ?",
        )
        .get(key(path));
      return row !== null && row.trusted_at !== null;
    } catch {
      return false;
    }
  }

  /** Отмечает папку доверенной и открытой сейчас; ошибка базы — {@link LunaError}. */
  trust(path: AbsPath): void {
    const fail = (why: string) =>
      new LunaError(`cannot save folder trust: database ${this.dbPath} is unavailable (${why})`);
    if (this.db === null) throw fail(this.openError ?? "not open");
    const t = now();
    try {
      this.db
        .query(
          "INSERT INTO luna_projects VALUES (?, ?, ?) ON CONFLICT(path) DO UPDATE " +
            "SET trusted_at = excluded.trusted_at, last_opened = excluded.last_opened",
        )
        .run(key(path), t, t);
    } catch (err) {
      throw fail(reason(err));
    }
  }

  /** Все известные папки (доверенные и нет), недавние первыми; без базы — пусто. */
  list(): Array<{ path: AbsPath; trusted: boolean; lastUsed: number }> {
    if (this.db === null) return [];
    try {
      return this.db
        .query<{ path: string; trusted_at: number | null; last_opened: number }, []>(
          "SELECT path, trusted_at, last_opened FROM luna_projects ORDER BY last_opened DESC",
        )
        .all()
        .map((r) => ({
          path: r.path as AbsPath,
          trusted: r.trusted_at !== null,
          lastUsed: r.last_opened,
        }));
    } catch {
      return [];
    }
  }

  /** Снимает доверие (строка остаётся, `last_opened` сохраняется); ошибка базы — {@link LunaError}. */
  untrust(path: AbsPath): void {
    this.untrustStored(key(path));
  }

  /** Удаление по ключу из list(). Папку могли перенести или заменить ссылкой. */
  untrustStored(path: string): void {
    const fail = (why: string) =>
      new LunaError(`cannot remove folder trust: database ${this.dbPath} is unavailable (${why})`);
    if (this.db === null) throw fail(this.openError ?? "not open");
    try {
      this.db.query("UPDATE luna_projects SET trusted_at = NULL WHERE path = ?").run(path);
    } catch (err) {
      throw fail(reason(err));
    }
  }

  /** Обновляет `last_opened` (без базы — ничего). */
  touch(path: AbsPath): void {
    if (this.db === null) return;
    try {
      this.db
        .query("UPDATE luna_projects SET last_opened = ? WHERE path = ?")
        .run(now(), key(path));
    } catch {
      // best-effort, как в Python
    }
  }

  /** Открыта ли база (иначе любой ответ — fail closed). */
  get isOpen(): boolean {
    return this.db !== null;
  }

  /** Почему база не открылась (`null` — открыта). */
  get openFailure(): string | null {
    return this.db === null ? (this.openError ?? "not open") : null;
  }

  close(): void {
    this.db?.close();
  }
}
