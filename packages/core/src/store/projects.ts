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

  constructor(readonly dbPath: string) {
    let db: Database | null = null;
    let openError: string | null = null;
    try {
      if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
      db = new Database(dbPath, { create: true });
      // busy_timeout — до WAL: иначе параллельное открытие свежей базы — SQLITE_BUSY сразу
      db.run("PRAGMA busy_timeout=30000");
      db.run("PRAGMA journal_mode=WAL");
      db.run(DDL);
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

  close(): void {
    this.db?.close();
  }
}
