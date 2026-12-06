/**
 * Журнал сборок (порт `luna_core.assemblies`): по строке на запуск субагента, версии
 * автопрофилей, уведомления.
 *
 * Живёт в том же файле SQLite, что и журнал событий сессий (`luna.db`), но через своё
 * соединение, чтобы раннер писал в него, не трогая блокировку журнала событий. Хранится только
 * то, что написал *родитель*: сборка (prompt, tools, skills, model, context) и начало задачи.
 * Вывод инструментов и ответ субагента в журнал не попадают.
 *
 * Отличия от Python: процессной блокировки (`threading.Lock`) нет — `bun:sqlite` синхронный,
 * а JS однопоточный; межпроцессную атомарность даёт `BEGIN IMMEDIATE`, как и в Python.
 */
import type { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { pyJsonDumps, pyJsonDumpsAscii, pySlice } from "../policy/pystr.ts";
import { openSqlite } from "../store/sqlite.ts";

/** Сколько кодовых точек текста задачи хранит журнал. */
export const TASK_HEAD = 200;

const DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS subagent_runs(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts REAL NOT NULL,
    workdir TEXT NOT NULL,
    parent_session TEXT NOT NULL,
    child_session TEXT NOT NULL,
    base_profile TEXT NOT NULL,
    dynamic INTEGER NOT NULL,
    spec_json TEXT NOT NULL,
    task_head TEXT NOT NULL,
    ok INTEGER NOT NULL,
    cancelled INTEGER NOT NULL,
    hit_max_steps INTEGER NOT NULL,
    steps INTEGER NOT NULL,
    cost REAL NOT NULL,
    mutating_json TEXT NOT NULL DEFAULT '[]',
    profile_name TEXT
)`,
  "CREATE INDEX IF NOT EXISTS subagent_runs_pending ON subagent_runs(profile_name, id)",
  "CREATE INDEX IF NOT EXISTS subagent_runs_by_profile ON subagent_runs(base_profile, id)",
  `CREATE TABLE IF NOT EXISTS subagent_profile_versions(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts REAL NOT NULL,
    name TEXT NOT NULL,
    path TEXT NOT NULL,
    action TEXT NOT NULL,
    version INTEGER NOT NULL,
    spec_json TEXT,
    prev_json TEXT,
    note TEXT NOT NULL DEFAULT '',
    undone INTEGER NOT NULL DEFAULT 0
)`,
  `CREATE TABLE IF NOT EXISTS luna_notices(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts REAL NOT NULL,
    level TEXT NOT NULL,
    text TEXT NOT NULL
)`,
  "CREATE TABLE IF NOT EXISTS subagent_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)",
];

const RUN_COLS =
  "id, ts, workdir, parent_session, child_session, base_profile, dynamic, spec_json, " +
  "task_head, ok, cancelled, hit_max_steps, steps, cost, mutating_json, profile_name";
const VER_COLS = "id, ts, name, path, action, version, spec_json, prev_json, note, undone";

/** Один запуск субагента, как его хранит журнал. */
export interface RunRecord {
  id: number;
  ts: number;
  workdir: string;
  parentSession: string;
  childSession: string;
  baseProfile: string;
  dynamic: boolean;
  spec: Record<string, unknown>;
  taskHead: string;
  ok: boolean;
  cancelled: boolean;
  hitMaxSteps: boolean;
  steps: number;
  cost: number;
  mutating: readonly string[];
  profileName: string | null;
}

/** Python `RunRecord.success`: без ошибки, отмены и упора в шаги (грубая мера). */
export const runSuccess = (r: RunRecord): boolean => r.ok && !r.cancelled && !r.hitMaxSteps;

/** Одно сохранённое изменение профиля (для истории и отката). */
export interface ProfileVersion {
  id: number;
  ts: number;
  name: string;
  path: string;
  action: string;
  version: number;
  spec: Record<string, unknown> | null;
  prev: Record<string, unknown> | null;
  note: string;
  undone: boolean;
}

export interface RecordInput {
  workdir: string;
  parentSession: string;
  childSession: string;
  baseProfile: string;
  dynamic: boolean;
  spec: Record<string, unknown>;
  task: string;
  ok: boolean;
  cancelled: boolean;
  hitMaxSteps: boolean;
  steps: number;
  cost: number;
  mutating?: readonly string[];
  /** Время записи, секунды Unix (по умолчанию — сейчас). */
  now?: number;
}

export interface VersionInput {
  name: string;
  path: string;
  action: string;
  version: number;
  spec: Record<string, unknown> | null;
  prev: Record<string, unknown> | null;
  note?: string;
  now?: number;
}

interface RunRow {
  id: number;
  ts: number;
  workdir: string;
  parent_session: string;
  child_session: string;
  base_profile: string;
  dynamic: number;
  spec_json: string;
  task_head: string;
  ok: number;
  cancelled: number;
  hit_max_steps: number;
  steps: number;
  cost: number;
  mutating_json: string;
  profile_name: string | null;
}

interface VersionRow {
  id: number;
  ts: number;
  name: string;
  path: string;
  action: string;
  version: number;
  spec_json: string | null;
  prev_json: string | null;
  note: string;
  undone: number;
}

type Binding = string | number | null;

const nowSeconds = (): number => Date.now() / 1000;

const loads = (text: string | null): Record<string, unknown> | null =>
  text === null ? null : (JSON.parse(text) as Record<string, unknown>);

function toRun(row: RunRow): RunRecord {
  return {
    id: row.id,
    ts: row.ts,
    workdir: row.workdir,
    parentSession: row.parent_session,
    childSession: row.child_session,
    baseProfile: row.base_profile,
    dynamic: Boolean(row.dynamic),
    spec: JSON.parse(row.spec_json) as Record<string, unknown>,
    taskHead: row.task_head,
    ok: Boolean(row.ok),
    cancelled: Boolean(row.cancelled),
    hitMaxSteps: Boolean(row.hit_max_steps),
    steps: row.steps,
    cost: row.cost,
    mutating: JSON.parse(row.mutating_json) as string[],
    profileName: row.profile_name,
  };
}

function toVersion(row: VersionRow): ProfileVersion {
  return {
    id: row.id,
    ts: row.ts,
    name: row.name,
    path: row.path,
    action: row.action,
    version: row.version,
    spec: loads(row.spec_json),
    prev: loads(row.prev_json),
    note: row.note,
    undone: Boolean(row.undone),
  };
}

/** Журнал сборок над `path` (обычно `luna.db`, общий с журналом событий). */
export class AssemblyLog {
  private readonly db: Database;
  private closed = false;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    // открытие повторяется на SQLITE_BUSY: см. `openSqlite`
    this.db = openSqlite(path, {
      wal: true,
      schema: (db) => {
        for (const statement of DDL) db.run(statement);
      },
    });
  }

  /** Одна транзакция `BEGIN IMMEDIATE` (атомарно между процессами). */
  private write<T>(fn: (db: Database) => T): T {
    this.db.run("BEGIN IMMEDIATE");
    try {
      const out = fn(this.db);
      this.db.run("COMMIT");
      return out;
    } catch (err) {
      if (this.db.inTransaction) this.db.run("ROLLBACK");
      throw err;
    }
  }

  private all<R>(sql: string, ...args: Binding[]): R[] {
    return this.db.query<R, Binding[]>(sql).all(...args);
  }

  // --- запуски ---------------------------------------------------------------

  /** Добавить запуск и вернуть его. */
  record(input: RecordInput): RunRecord {
    const ts = input.now ?? nowSeconds();
    const head = pySlice(input.task, 0, TASK_HEAD);
    const muts = [...(input.mutating ?? [])];
    const id = this.write(
      (db) =>
        db
          .query<unknown, Binding[]>(
            "INSERT INTO subagent_runs(ts, workdir, parent_session, child_session, " +
              "base_profile, dynamic, spec_json, task_head, ok, cancelled, hit_max_steps, " +
              "steps, cost, mutating_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
          )
          .run(
            ts,
            input.workdir,
            input.parentSession,
            input.childSession,
            input.baseProfile,
            Number(input.dynamic),
            pyJsonDumps(input.spec),
            head,
            Number(input.ok),
            Number(input.cancelled),
            Number(input.hitMaxSteps),
            input.steps,
            input.cost,
            pyJsonDumpsAscii(muts),
          ).lastInsertRowid,
    );
    return {
      id: Number(id),
      ts,
      workdir: input.workdir,
      parentSession: input.parentSession,
      childSession: input.childSession,
      baseProfile: input.baseProfile,
      dynamic: input.dynamic,
      spec: input.spec,
      taskHead: head,
      ok: input.ok,
      cancelled: input.cancelled,
      hitMaxSteps: input.hitMaxSteps,
      steps: input.steps,
      cost: input.cost,
      mutating: muts,
      profileName: null,
    };
  }

  /** Запуск `id` или `null`. */
  get(id: number): RunRecord | null {
    const rows = this.all<RunRow>(`SELECT ${RUN_COLS} FROM subagent_runs WHERE id = ?`, id);
    return rows[0] ? toRun(rows[0]) : null;
  }

  /** Новейшие `limit` запусков, ещё не свёрнутых в профиль, — старые первыми. */
  pending(limit = 200): RunRecord[] {
    return this.all<RunRow>(
      `SELECT ${RUN_COLS} FROM subagent_runs WHERE profile_name IS NULL ORDER BY id DESC LIMIT ?`,
      limit,
    )
      .reverse()
      .map(toRun);
  }

  /** Id новейшего запуска (0 — журнал пуст). */
  lastId(): number {
    return this.all<{ n: number }>("SELECT COALESCE(MAX(id), 0) AS n FROM subagent_runs")[0]
      ?.n as number;
  }

  /** Сколько запусков записано после `id`. */
  countAfter(id: number): number {
    return this.all<{ n: number }>("SELECT COUNT(*) AS n FROM subagent_runs WHERE id > ?", id)[0]
      ?.n as number;
  }

  /** Отметить запуски как свёрнутые в профиль `profileName`. */
  mark(ids: Iterable<number>, profileName: string): void {
    const list = [...ids];
    this.write((db) => {
      const stmt = db.query<unknown, Binding[]>(
        "UPDATE subagent_runs SET profile_name = ? WHERE id = ?",
      );
      for (const id of list) stmt.run(profileName, id);
    });
  }

  /**
   * Новейшие запуски, у которых базовый профиль — `name`. Необязательные фильтры: только
   * записанные после `afterTs`, только динамические (или только нет), только в `workdir`.
   */
  recentFor(
    name: string,
    limit = 10,
    opts: { afterTs?: number | null; dynamic?: boolean; workdir?: string } = {},
  ): RunRecord[] {
    let sql = `SELECT ${RUN_COLS} FROM subagent_runs WHERE base_profile = ?`;
    const args: Binding[] = [name];
    if (opts.afterTs !== undefined && opts.afterTs !== null) {
      sql += " AND ts > ?";
      args.push(opts.afterTs);
    }
    if (opts.dynamic !== undefined) {
      sql += " AND dynamic = ?";
      args.push(Number(opts.dynamic));
    }
    if (opts.workdir !== undefined) {
      sql += " AND workdir = ?";
      args.push(opts.workdir);
    }
    return this.all<RunRow>(`${sql} ORDER BY id DESC LIMIT ?`, ...args, limit).map(toRun);
  }

  // --- версии профилей -------------------------------------------------------

  /** Записать изменение профиля `name` в файле `path`. */
  addVersion(v: VersionInput): ProfileVersion {
    const ts = v.now ?? nowSeconds();
    const note = v.note ?? "";
    const id = this.write(
      (db) =>
        db
          .query<unknown, Binding[]>(
            "INSERT INTO subagent_profile_versions(ts, name, path, action, version, " +
              "spec_json, prev_json, note) VALUES (?,?,?,?,?,?,?,?)",
          )
          .run(
            ts,
            v.name,
            v.path,
            v.action,
            v.version,
            v.spec === null ? null : pyJsonDumps(v.spec),
            v.prev === null ? null : pyJsonDumps(v.prev),
            note,
          ).lastInsertRowid,
    );
    return {
      id: Number(id),
      ts,
      name: v.name,
      path: v.path,
      action: v.action,
      version: v.version,
      spec: v.spec,
      prev: v.prev,
      note,
      undone: false,
    };
  }

  /** Изменения профилей, новые первыми (всех профилей, если `name` не задан). */
  versions(name: string | null = null, limit = 50): ProfileVersion[] {
    const rows =
      name === null
        ? this.all<VersionRow>(
            `SELECT ${VER_COLS} FROM subagent_profile_versions ORDER BY id DESC LIMIT ?`,
            limit,
          )
        : this.all<VersionRow>(
            `SELECT ${VER_COLS} FROM subagent_profile_versions WHERE name = ? ` +
              "ORDER BY id DESC LIMIT ?",
            name,
            limit,
          );
    return rows.map(toVersion);
  }

  /** Отметить изменение как откаченное. */
  setUndone(id: number): void {
    this.write((db) =>
      db.query("UPDATE subagent_profile_versions SET undone = 1 WHERE id = ?").run(id),
    );
  }

  // --- уведомления и meta ----------------------------------------------------

  /** Поставить уведомление в очередь до следующего законченного хода (любой сессии). */
  pushNotice(level: string, text: string): void {
    this.write((db) =>
      db
        .query("INSERT INTO luna_notices(ts, level, text) VALUES (?,?,?)")
        .run(nowSeconds(), level, text),
    );
  }

  /** Забрать все уведомления (старые первыми); каждое возвращается один раз. */
  drainNotices(): Array<[string, string]> {
    const rows = this.write((db) => {
      const got = db
        .query<{ id: number; level: string; text: string }, []>(
          "SELECT id, level, text FROM luna_notices ORDER BY id",
        )
        .all();
      const last = got.at(-1);
      if (last) db.query("DELETE FROM luna_notices WHERE id <= ?").run(last.id);
      return got;
    });
    return rows.map((r): [string, string] => [r.level, r.text]);
  }

  /** Сохранённое значение или `null`. */
  getMeta(key: string): string | null {
    const rows = this.all<{ value: string }>("SELECT value FROM subagent_meta WHERE key = ?", key);
    return rows[0]?.value ?? null;
  }

  /** Сохранить `value` под `key`. */
  setMeta(key: string, value: string): void {
    this.write((db) => upsertMeta(db, key, value));
  }

  /** Записать `value`, только если сейчас `key` равен `expect` (`null` — ключа нет). */
  claimMeta(key: string, opts: { expect: string | null; value: string }): boolean {
    return this.write((db) => {
      const row = db
        .query<{ value: string }, [string]>("SELECT value FROM subagent_meta WHERE key = ?")
        .get(key);
      if ((row?.value ?? null) !== opts.expect) return false;
      upsertMeta(db, key, opts.value);
      return true;
    });
  }

  /** Закрыть соединение (повторный вызов ничего не делает). */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

function upsertMeta(db: Database, key: string, value: string): void {
  db.query(
    "INSERT INTO subagent_meta(key, value) VALUES (?, ?) " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, value);
}
