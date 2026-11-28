import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { LunaError } from "../errors.ts";
import type { AbsPath } from "../platform/paths.ts";

export const EVENT_SCHEMA_VERSION = 1;

export type RecordType =
  | "turn_started"
  | "user"
  | "assistant"
  | "tool_results"
  | "turn_done"
  | "turn_error"
  | "cancelled"
  | "approval"
  | "todos"
  | "compacted";

export interface SessionInfo {
  id: string;
  workdir: AbsPath;
  title: string;
  created: number;
  updated: number;
  parentId: string | null;
  forkSeq: number | null;
}

export interface EventRecord {
  seq: number;
  ts: number;
  type: RecordType;
  payload: Record<string, unknown>;
}

const DDL = [
  `CREATE TABLE IF NOT EXISTS sessions(
     id TEXT PRIMARY KEY, workdir TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
     created REAL NOT NULL, updated REAL NOT NULL, parent_id TEXT, fork_seq INTEGER,
     meta TEXT NOT NULL DEFAULT '{}')`,
  `CREATE TABLE IF NOT EXISTS events(
     session_id TEXT NOT NULL, seq INTEGER NOT NULL, ts REAL NOT NULL, type TEXT NOT NULL,
     payload TEXT NOT NULL, v INTEGER NOT NULL, PRIMARY KEY (session_id, seq))`,
  "CREATE INDEX IF NOT EXISTS sessions_by_workdir ON sessions(workdir, updated)",
];

interface SessionRow {
  id: string;
  workdir: string;
  title: string;
  created: number;
  updated: number;
  parent_id: string | null;
  fork_seq: number | null;
}

interface EventRow {
  seq: number;
  ts: number;
  type: string;
  payload: string;
}

const now = () => Date.now() / 1000;

/** Append-only журнал сессий в SQLite (WAL, одна транзакция IMMEDIATE на запись). */
export class EventLog {
  private readonly db: Database;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    this.db.run("PRAGMA journal_mode=WAL");
    this.db.run("PRAGMA synchronous=NORMAL");
    this.db.run("PRAGMA busy_timeout=30000");
    for (const statement of DDL) this.db.run(statement);
  }

  create(
    workdir: AbsPath,
    opts: { title?: string; parentId?: string; forkSeq?: number; id?: string } = {},
  ): string {
    const id = opts.id ?? crypto.randomUUID().replaceAll("-", "").slice(0, 16);
    const ts = now();
    this.db
      .query(
        "INSERT INTO sessions(id, workdir, title, created, updated, parent_id, fork_seq, meta) VALUES (?, ?, ?, ?, ?, ?, ?, '{}')",
      )
      .run(id, workdir, opts.title ?? "", ts, ts, opts.parentId ?? null, opts.forkSeq ?? null);
    return id;
  }

  info(id: string): SessionInfo | null {
    const row = this.db.query<SessionRow, [string]>("SELECT * FROM sessions WHERE id = ?").get(id);
    return row ? toInfo(row) : null;
  }

  list(workdir: AbsPath): SessionInfo[] {
    return this.db
      .query<SessionRow, [string]>(
        "SELECT * FROM sessions WHERE workdir = ? ORDER BY updated DESC, created DESC",
      )
      .all(workdir)
      .map(toInfo);
  }

  append(sessionId: string, type: RecordType, payload: Record<string, unknown>): number {
    const write = this.db.transaction(() => {
      const exists = this.db.query("SELECT 1 FROM sessions WHERE id = ?").get(sessionId);
      if (!exists) {
        throw new LunaError(
          `no session ${JSON.stringify(sessionId)} (it was deleted or never existed)`,
        );
      }
      const row = this.db
        .query<{ next: number }, [string]>(
          "SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM events WHERE session_id = ?",
        )
        .get(sessionId);
      const seq = row?.next ?? 1;
      const ts = now();
      this.db
        .query(
          "INSERT INTO events(session_id, seq, ts, type, payload, v) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(sessionId, seq, ts, type, JSON.stringify(payload), EVENT_SCHEMA_VERSION);
      this.db.query("UPDATE sessions SET updated = ? WHERE id = ?").run(ts, sessionId);
      return seq;
    });
    return write.immediate();
  }

  records(sessionId: string, afterSeq = 0): EventRecord[] {
    return this.db
      .query<EventRow, [string, number]>(
        "SELECT seq, ts, type, payload FROM events WHERE session_id = ? AND seq > ? ORDER BY seq",
      )
      .all(sessionId, afterSeq)
      .map((row) => ({
        seq: row.seq,
        ts: row.ts,
        type: row.type as RecordType,
        payload: JSON.parse(row.payload) as Record<string, unknown>,
      }));
  }

  setTitle(id: string, title: string): void {
    this.db.query("UPDATE sessions SET title = ? WHERE id = ?").run(title, id);
  }

  close(): void {
    this.db.close();
  }
}

function toInfo(row: SessionRow): SessionInfo {
  return {
    id: row.id,
    workdir: row.workdir as AbsPath,
    title: row.title,
    created: row.created,
    updated: row.updated,
    parentId: row.parent_id,
    forkSeq: row.fork_seq,
  };
}
