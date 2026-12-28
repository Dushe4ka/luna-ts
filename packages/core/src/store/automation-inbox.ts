import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  AutomationId,
  type AutomationItem,
  type AutomationNode,
  AutomationTrigger,
  parseAcceptedItem,
} from "@luna/protocol";
import type { RunSpec } from "../automation/runner.ts";
import { AutomationStore } from "./automation.ts";
import { AutomationRuns } from "./automation-runs.ts";

export type BatchId = string;
export interface SourceRef extends Omit<RunSpec, "runId"> {
  generation: number;
  fingerprint: string;
}
export interface ObservationPage {
  batchId: BatchId;
  page: number;
  items: readonly AutomationItem[];
  cursor: string;
  last: boolean;
  now: number;
  /** Ревизия, с которой начато асинхронное чтение. */
  expectedRevision?: number;
}
export interface BatchProgress {
  batchId: BatchId;
  version: number;
  accepted: number;
  batchEnd: boolean;
}
export interface RunRef extends RunSpec {
  batchId: BatchId;
  count: number;
}

interface Position {
  generation: number;
  fingerprint: string;
  revision: number;
  cursor: string;
  openBatch: string | null;
}

interface Batch {
  batchId: string;
  ref: string;
  receipts: string;
  state: "open" | "ready" | "drained" | "cancelled";
  acceptedAt: number;
}

const schema = `
CREATE TABLE IF NOT EXISTS automation_sources(
  automationId TEXT NOT NULL, nodeId TEXT NOT NULL, sessionId TEXT NOT NULL,
  generation INTEGER NOT NULL, fingerprint TEXT NOT NULL, revision INTEGER NOT NULL,
  cursor TEXT NOT NULL, openBatch TEXT, PRIMARY KEY(automationId,nodeId)
);
CREATE INDEX IF NOT EXISTS automation_source_session ON automation_sources(sessionId);
CREATE TABLE IF NOT EXISTS automation_inbox_batches(
  batchId TEXT PRIMARY KEY, sessionId TEXT NOT NULL, automationId TEXT NOT NULL,
  version INTEGER NOT NULL, ref TEXT NOT NULL, receipts TEXT NOT NULL,
  acceptedAt INTEGER NOT NULL, state TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS automation_batch_session ON automation_inbox_batches(sessionId);
CREATE INDEX IF NOT EXISTS automation_batch_barrier ON automation_inbox_batches(automationId,version,state);
CREATE INDEX IF NOT EXISTS automation_batch_ready ON automation_inbox_batches(acceptedAt) WHERE state='ready';
CREATE TABLE IF NOT EXISTS automation_inbox(
  seq INTEGER PRIMARY KEY, sessionId TEXT NOT NULL, automationId TEXT NOT NULL,
  version INTEGER NOT NULL, eventKey TEXT NOT NULL UNIQUE, batchId TEXT,
  itemId TEXT NOT NULL, payload TEXT, advanced INTEGER NOT NULL DEFAULT 0,
  UNIQUE(batchId,itemId)
);
CREATE INDEX IF NOT EXISTS automation_inbox_session ON automation_inbox(sessionId);
CREATE INDEX IF NOT EXISTS automation_inbox_barrier ON automation_inbox(automationId,version,batchId)
  WHERE advanced=0;
CREATE TRIGGER IF NOT EXISTS delete_session_automation_inbox AFTER DELETE ON sessions BEGIN
  DELETE FROM automation_inbox WHERE sessionId=OLD.id;
  DELETE FROM automation_inbox_batches WHERE sessionId=OLD.id;
  DELETE FROM automation_sources WHERE sessionId=OLD.id;
END;
`;

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Изменение частоты опроса не меняет сам источник. */
export function sourceFingerprint(node: AutomationNode) {
  const { intervalSeconds: _interval, ...identity } = node.config;
  return digest([
    node.type,
    Object.entries(identity).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  ]);
}

function signalKey(ref: SourceRef, name: string, eventId: string) {
  return digest([ref.sessionId, ref.automationId, ref.trigger.nodeId, "signal", name, eventId]);
}

function eventKey(ref: SourceRef, item: AutomationItem) {
  const { sessionId, automationId, trigger, generation } = ref;
  if (trigger.type === "signal") {
    const { name, eventId } = item.fields;
    if (typeof name !== "string" || typeof eventId !== "string") conflict();
    return signalKey(ref, name, eventId);
  }
  return digest([
    sessionId,
    automationId,
    trigger.nodeId,
    trigger.type,
    generation,
    item.id,
    item.version ?? item.id,
  ]);
}

function conflict(): never {
  throw new Error("Источник или снимок автоматизации изменился.");
}

/** Положение, квитанции страниц и задания используют соединение EventLog. */
export class AutomationInbox {
  private readonly runs: AutomationRuns;
  private readonly definitions: AutomationStore;
  constructor(private readonly db: Database) {
    this.runs = new AutomationRuns(db);
    this.definitions = new AutomationStore(db);
    db.transaction(() => db.run(schema)).immediate();
  }

  position(ref: Pick<SourceRef, "automationId" | "sessionId" | "trigger">) {
    const row = this.db
      .query<Position, [string, string, string]>(
        "SELECT * FROM automation_sources WHERE sessionId=? AND automationId=? AND nodeId=?",
      )
      .get(ref.sessionId, ref.automationId, ref.trigger.nodeId);
    return (
      row ?? { revision: 0, generation: 0, fingerprint: "", cursor: undefined, openBatch: null }
    );
  }

  private batch(batchId: string) {
    return this.db
      .query<Batch, [string]>("SELECT * FROM automation_inbox_batches WHERE batchId=?")
      .get(batchId);
  }

  private check(ref: SourceRef, current: boolean) {
    const { sessionId, automationId, version } = ref;
    const definition = this.definitions.get(sessionId, automationId);
    const grant = this.definitions.grant(sessionId, automationId, version);
    const node = this.definitions
      .version(sessionId, automationId, version)
      ?.content.graph.nodes.find((n) => n.nodeId === ref.trigger.nodeId);
    if (
      definition?.state !== "active" ||
      node?.version !== 1 ||
      node.type !== ref.trigger.type ||
      sourceFingerprint(node) !== ref.fingerprint ||
      !Number.isSafeInteger(ref.generation) ||
      ref.generation < 1 ||
      ref.generation > version ||
      (current && definition.currentVersion !== version) ||
      !grant ||
      grant.id !== ref.grantId ||
      grant.revision !== ref.grantRevision
    )
      conflict();
  }

  private save(ref: SourceRef, cursor: string, openBatch: string | null) {
    this.db
      .query(`INSERT INTO automation_sources
      (automationId,nodeId,sessionId,generation,fingerprint,revision,cursor,openBatch)
      VALUES(?,?,?,?,?,1,?,?) ON CONFLICT(automationId,nodeId) DO UPDATE SET
      generation=excluded.generation,fingerprint=excluded.fingerprint,revision=revision+1,
      cursor=excluded.cursor,openBatch=excluded.openBatch`)
      .run(
        ref.automationId,
        ref.trigger.nodeId,
        ref.sessionId,
        ref.generation,
        ref.fingerprint,
        cursor,
        openBatch,
      );
  }

  /** Пустые проверки не создают ни запуска, ни бессрочной истории пустых партий. */
  checkpoint(ref: SourceRef, revision: number, cursor: string) {
    this.db
      .transaction(() => {
        this.check(ref, true);
        const prev = this.position(ref);
        if (prev.revision !== revision || prev.openBatch || prev.generation > ref.generation)
          conflict();
        if (cursor !== prev.cursor || ref.fingerprint !== prev.fingerprint)
          this.save(ref, cursor, null);
      })
      .immediate();
  }

  seen(ref: SourceRef, item: AutomationItem): boolean {
    return !!this.db
      .query("SELECT 1 FROM automation_inbox WHERE eventKey=?")
      .get(eventKey(ref, item));
  }

  /** До удаления прежнего правила в транзакции переключения владельца. */
  copySignalReceipts(ref: SourceRef, taskId: string): number {
    return this.db
      .transaction(() => {
        const { automationId, sessionId, version, trigger } = ref;
        const node = this.definitions
          .version(sessionId, automationId, version)
          ?.content.graph.nodes.find((n) => n.nodeId === trigger.nodeId);
        const name = node?.config.name;
        if (
          trigger.type !== "signal" ||
          node?.type !== "signal" ||
          typeof name !== "string" ||
          !this.db
            .query(`SELECT 1 FROM planner_tasks WHERE id=? AND sessionId=? AND runId IS NULL
          AND json_extract(spec,'$.rule.source.type')='signal'
          AND json_extract(spec,'$.rule.source.name')=?`)
            .get(taskId, sessionId, name)
        )
          conflict();
        const rows = this.db
          .query<{ id: string; pending: number }, [string]>(
            "SELECT id,text IS NOT NULL AS pending FROM planner_signals WHERE taskId=?",
          )
          .all(taskId);
        if (rows.some((row) => row.pending)) conflict();
        const insert = this.db.query(`INSERT INTO automation_inbox
        (sessionId,automationId,version,eventKey,itemId,advanced)
        VALUES(?,?,?,?,?,1) ON CONFLICT(eventKey) DO NOTHING`);
        let copied = 0;
        for (const { id } of rows) {
          const key = signalKey(ref, name, id);
          copied += insert.run(sessionId, automationId, version, key, key).changes;
        }
        return copied;
      })
      .immediate();
  }

  acceptPage(source: SourceRef, page: ObservationPage): BatchProgress {
    return this.db
      .transaction(() => {
        const { batchId, cursor, items, last, now } = page;
        AutomationId.parse(batchId);
        AutomationTrigger.parse(source.trigger);
        if (
          !Number.isSafeInteger(page.page) ||
          page.page < 0 ||
          !Number.isSafeInteger(now) ||
          typeof last !== "boolean" ||
          typeof cursor !== "string"
        )
          conflict();
        const batch = this.batch(batchId);
        const ref: SourceRef = batch ? JSON.parse(batch.ref) : source;
        if (
          ref.automationId !== source.automationId ||
          ref.sessionId !== source.sessionId ||
          ref.trigger.nodeId !== source.trigger.nodeId ||
          ref.trigger.type !== source.trigger.type ||
          ref.generation !== source.generation ||
          ref.fingerprint !== source.fingerprint
        )
          conflict();
        const { version, sessionId, automationId } = ref;
        const receipts: string[] = batch ? JSON.parse(batch.receipts) : [];
        const receipt = digest([cursor, items, last]);
        if (page.page < receipts.length) {
          if (receipts[page.page] !== receipt) conflict();
          return { batchId, version, accepted: 0, batchEnd: false };
        }
        const prev = this.position(ref);
        if (
          page.page !== receipts.length ||
          (batch && batch.state !== "open") ||
          prev.openBatch !== (batch ? batchId : null) ||
          prev.generation > ref.generation ||
          (prev.generation === ref.generation && ref.fingerprint !== prev.fingerprint) ||
          (page.expectedRevision !== undefined && page.expectedRevision !== prev.revision)
        )
          conflict();
        this.check(ref, !batch);
        const insert = this.db.query(`INSERT INTO automation_inbox
        (sessionId,automationId,version,eventKey,batchId,itemId,payload)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(eventKey) DO NOTHING`);
        let accepted = 0;
        for (const raw of items) {
          const item = parseAcceptedItem({
            type: ref.trigger.type,
            version: raw.id,
            ...raw,
            sourceId: ref.trigger.nodeId,
            status: "ready",
          });
          accepted += insert.run(
            sessionId,
            automationId,
            version,
            eventKey(ref, item),
            batchId,
            item.id,
            JSON.stringify(item),
          ).changes;
        }
        receipts.push(receipt);
        this.db
          .query(`INSERT INTO automation_inbox_batches
        (batchId,sessionId,automationId,version,ref,receipts,acceptedAt,state)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(batchId) DO UPDATE SET
        receipts=excluded.receipts,state=excluded.state`)
          .run(
            batchId,
            sessionId,
            automationId,
            version,
            JSON.stringify(ref),
            JSON.stringify(receipts),
            now,
            last ? "ready" : "open",
          );
        this.save(ref, cursor, last ? null : batchId);
        return { batchId, version, accepted, batchEnd: last };
      })
      .immediate();
  }

  /** Владелец согласовал отмену именно этого ещё не закрытого снимка. */
  cancelSnapshot(ref: SourceRef, batchId: BatchId, revision: number): boolean {
    return this.db
      .transaction(() => {
        const prev = this.position(ref);
        if (
          prev.openBatch !== batchId ||
          prev.revision !== revision ||
          prev.generation !== ref.generation ||
          prev.fingerprint !== ref.fingerprint ||
          prev.cursor === undefined
        )
          return false;
        const changed = this.db
          .query(`UPDATE automation_inbox_batches SET state='cancelled'
        WHERE batchId=? AND automationId=? AND version=? AND state='open'`)
          .run(batchId, ref.automationId, ref.version);
        if (!changed.changes) return false;
        this.db
          .query("UPDATE automation_inbox SET advanced=1,payload=NULL WHERE batchId=?")
          .run(batchId);
        this.save(ref, prev.cursor, null);
        return true;
      })
      .immediate();
  }

  ready(limit = 50): BatchId[] {
    return this.db
      .query<{ batchId: string }, [number]>(`SELECT batchId FROM automation_inbox_batches
      WHERE state='ready' ORDER BY acceptedAt,rowid LIMIT ?`)
      .all(limit)
      .map((row) => row.batchId);
  }

  /** Восстановление перед повторным I/O. Права на сохранённые пути проверяет наблюдатель. */
  pending(ref: SourceRef) {
    const row = this.db
      .query<{ batchId: string }, [string, string, number, string, number]>(
        `SELECT batchId FROM automation_inbox_batches
       WHERE sessionId=? AND automationId=? AND version=? AND state='ready'
         AND json_extract(ref,'$.trigger.nodeId')=? AND json_extract(ref,'$.generation')=?
       ORDER BY acceptedAt,rowid LIMIT 1`,
      )
      .get(ref.sessionId, ref.automationId, ref.version, ref.trigger.nodeId, ref.generation);
    return row && { batchId: row.batchId, items: this.readItems(row.batchId) };
  }

  private readItems(batchId: BatchId) {
    return this.db
      .query<{ payload: string }, [string]>(
        "SELECT payload FROM automation_inbox WHERE batchId=? ORDER BY seq",
      )
      .all(batchId)
      .map(({ payload }) => parseAcceptedItem(JSON.parse(payload)));
  }

  /** Запуск и все начальные шаги видны только после закрытия снимка. */
  drain(batchId: BatchId): RunRef[] {
    return this.runs.write((tx) => {
      const batch = this.batch(batchId);
      if (batch?.state !== "ready") return [];
      const ref: SourceRef = JSON.parse(batch.ref);
      this.check(ref, false);
      if (this.runs.storageBlocked) throw new Error("Хранилище недоступно.");
      const steps = this.readItems(batchId).map((input) => ({
        stepId: input.id,
        nodeId: ref.trigger.nodeId,
        input,
      }));
      const { automationId, sessionId, version, grantId, grantRevision, trigger } = ref;
      const run = {
        runId: batchId,
        automationId,
        sessionId,
        version,
        grantId,
        grantRevision,
        trigger,
      };
      if (steps.length && !tx.insert(run, steps, batch.acceptedAt)) conflict();
      this.db
        .query("UPDATE automation_inbox_batches SET state='drained' WHERE batchId=?")
        .run(batchId);
      this.db.query("UPDATE automation_inbox SET payload=NULL WHERE batchId=?").run(batchId);
      return steps.length ? [{ ...run, batchId, count: steps.length }] : [];
    });
  }

  /** Вызывает обработчик после фиксации всех путей объекта к сбору в той же транзакции. */
  markAdvanced(runId: string, itemId: string) {
    return (
      this.db
        .query(`UPDATE automation_inbox SET advanced=1
      WHERE batchId=? AND itemId=? AND advanced=0 AND payload IS NULL`)
        .run(runId, itemId).changes === 1
    );
  }

  advancesPending(automationId: string, version: number): boolean {
    return !!this.db
      .query(`SELECT 1 FROM automation_inbox_batches
      WHERE automationId=?1 AND version=?2 AND state IN ('open','ready')
      UNION ALL SELECT 1 FROM automation_inbox i JOIN automation_runs r ON r.runId=i.batchId
      WHERE i.automationId=?1 AND i.version=?2 AND i.advanced=0 AND r.finishedAt IS NULL LIMIT 1`)
      .get(automationId, version);
  }
}
