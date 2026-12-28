import type { Database } from "bun:sqlite";
import type { ScheduledTask } from "@luna/protocol";
import { AutomationStoreError, type VersionRef } from "./automation.ts";

export function initCutoverSchema(db: Database) {
  db.run(`CREATE TABLE IF NOT EXISTS automation_cutovers(
taskId TEXT PRIMARY KEY, sessionId TEXT NOT NULL, automationId TEXT NOT NULL UNIQUE,
requestId TEXT NOT NULL, fingerprint TEXT NOT NULL, snapshot TEXT NOT NULL,
cursor TEXT, semanticSeen TEXT NOT NULL, cancelled INTEGER NOT NULL, cancellation TEXT,
createdAt INTEGER NOT NULL, result TEXT, UNIQUE(sessionId,requestId));
CREATE TABLE IF NOT EXISTS planner_delivery_decisions(
runId TEXT NOT NULL, attempt INTEGER NOT NULL, sessionId TEXT NOT NULL,
outcome TEXT NOT NULL, decision TEXT NOT NULL, actor TEXT NOT NULL, resolvedAt INTEGER NOT NULL,
PRIMARY KEY(runId,attempt));
CREATE INDEX IF NOT EXISTS planner_decisions_session ON planner_delivery_decisions(sessionId);
CREATE TRIGGER IF NOT EXISTS delete_session_cutovers AFTER DELETE ON sessions BEGIN
DELETE FROM automation_cutovers WHERE sessionId=OLD.id;
DELETE FROM planner_delivery_decisions WHERE sessionId=OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS prevent_planner_revival BEFORE INSERT ON planner_tasks
WHEN EXISTS(SELECT 1 FROM automation_cutovers WHERE taskId=NEW.id)
BEGIN SELECT RAISE(ABORT,'legacy_converted'); END;`);
}

/** Проекция остаётся черновиком, даже если другой клиент вызовет обычную публикацию. */
export function guardLegacyPublication(db: Database) {
  db.run(`CREATE TRIGGER IF NOT EXISTS require_legacy_cutover BEFORE INSERT ON automation_versions
WHEN EXISTS(SELECT 1 FROM json_each(NEW.content,'$.graph.nodes') AS n
WHERE json_extract(n.value,'$.config.legacyTaskId') IS NOT NULL
AND NOT EXISTS(SELECT 1 FROM automation_cutovers WHERE automationId=NEW.automationId
AND sessionId=NEW.sessionId AND taskId=json_extract(n.value,'$.config.legacyTaskId')))
BEGIN SELECT RAISE(ABORT,'legacy_confirmation_required'); END`);
}

interface Snapshot {
  task: ScheduledTask;
  cursor: string | null;
  semanticSeen: string[];
  cancelled: number;
  cancellation: string | null;
}
export class AutomationCutover {
  constructor(private db: Database) {}
  deliveries(id: string, offset: number) {
    if (!Number.isSafeInteger(offset) || offset < 0)
      throw new AutomationStoreError(422, "invalid_page");
    return this.db
      .query<{ runId: string; attempt: number; telegram: string }, [string, number]>(`
      SELECT r.id AS runId,r.attempt,r.telegram FROM planner_runs r
      WHERE r.taskId=? AND r.telegram IN ('pending','sending','unknown')
        AND NOT EXISTS(SELECT 1 FROM planner_delivery_decisions d
          WHERE d.runId=r.id AND d.attempt=r.attempt)
      ORDER BY r.at DESC,r.id LIMIT 50 OFFSET ?`)
      .all(id, offset);
  }
  assertIdle(id: string) {
    if (
      this.db
        .query(`SELECT 1 FROM planner_runs r WHERE taskId=?1 AND
(status='running' OR telegram IN ('pending','sending') OR
(telegram='unknown' AND NOT EXISTS(SELECT 1 FROM planner_delivery_decisions d
WHERE d.runId=r.id AND d.attempt=r.attempt AND d.decision IN ('verified','abandon'))))
UNION ALL SELECT 1 FROM planner_signals WHERE taskId=?1 AND text IS NOT NULL LIMIT 1`)
        .get(id)
    )
      throw new AutomationStoreError(409, "legacy_busy");
  }
  previous(sessionId: string, requestId: string, fingerprint: string): VersionRef | null {
    const row = this.db
      .query<{ fingerprint: string; result: string }, [string, string]>(
        "SELECT fingerprint,result FROM automation_cutovers WHERE sessionId=? AND requestId=?",
      )
      .get(sessionId, requestId);
    if (!row) return null;
    if (row.fingerprint !== fingerprint || !row.result)
      throw new AutomationStoreError(409, "request_reused");
    return JSON.parse(row.result);
  }
  history(sessionId: string, automationId: string): Snapshot | null {
    const row = this.db
      .query<
        {
          snapshot: string;
          cursor: string | null;
          semanticSeen: string;
          cancelled: number;
          cancellation: string | null;
        },
        [string, string]
      >(
        "SELECT snapshot,cursor,semanticSeen,cancelled,cancellation FROM automation_cutovers WHERE sessionId=? AND automationId=?",
      )
      .get(sessionId, automationId);
    if (!row) return null;
    return {
      task: JSON.parse(row.snapshot),
      cursor: row.cursor,
      semanticSeen: JSON.parse(row.semanticSeen),
      cancelled: row.cancelled,
      cancellation: row.cancellation,
    };
  }
  /** Вызывается под BEGIN IMMEDIATE журнала. Снимок предшествует триггерам удаления D9.3. */
  switch(
    snapshot: Snapshot,
    automationId: string,
    requestId: string,
    fingerprint: string,
    publish: () => VersionRef,
  ) {
    const { task, cursor, semanticSeen, cancelled, cancellation } = snapshot;
    if (!this.db.inTransaction) throw Error("cutover_transaction_required");
    this.db
      .query(`INSERT INTO automation_cutovers(taskId,sessionId,automationId,requestId,fingerprint,snapshot,cursor,semanticSeen,cancelled,cancellation,createdAt)
VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      .run(
        task.id,
        task.sessionId,
        automationId,
        requestId,
        fingerprint,
        JSON.stringify(task),
        cursor,
        JSON.stringify(semanticSeen),
        cancelled,
        cancellation,
        Date.now(),
      );
    const ref = publish();
    this.assertIdle(task.id);
    const removed = this.db
      .query(`DELETE FROM planner_tasks WHERE id=? AND sessionId=? AND revision=? AND runId IS NULL
AND NOT EXISTS(SELECT 1 FROM planner_event_cursors WHERE taskId=planner_tasks.id AND pending IS NOT NULL)
AND (SELECT cursor FROM planner_event_cursors WHERE taskId=planner_tasks.id) IS ? RETURNING id`)
      .get(task.id, task.sessionId, task.revision, cursor);
    if (!removed) throw new AutomationStoreError(409, "changed");
    this.db
      .query("UPDATE automation_cutovers SET result=? WHERE taskId=?")
      .run(JSON.stringify(ref), task.id);
    return ref;
  }
}
