import type { Database } from "bun:sqlite";
import type { AutomationSettings, AutomationValue } from "@luna/protocol";
import { redactAutomation } from "../automation/redact.ts";
import type { Outcome, RunSpec, RunState, StepState } from "../automation/runner.ts";
import { AutomationRuns } from "./automation-runs.ts";

const day = 86400000;
const quota = 500000000;
type Kind = "pin" | "record" | "detail" | "error" | "metric" | "summary";
type Scope = Omit<RunSpec, "trigger">;
type Mode = NonNullable<AutomationSettings["history"]>;
export type Seq = number;
export interface StepRecord extends RunSpec {
  stepId: string;
  nodeId: string;
  status: StepState["status"];
  at: number;
  attempt: number;
  mode?: Mode;
  input?: unknown;
  output?: unknown;
  branch?: string;
  error?: string;
  durationMs?: number;
  model?: string;
  tokens?: number;
  cost?: number | null;
  preview?: boolean;
  replay?: { ref: string; version: string; expiresAt: number };
}
export interface StatsFilter {
  sessionId: string;
  automationId: string;
  authorize: (scope: Scope) => boolean;
  from?: number;
  to?: number;
}
interface Filter extends StatsFilter {
  runId?: string;
  nodeId?: string;
  source?: string;
  status?: string;
  search?: string;
  before?: number;
  limit?: number;
  preview?: boolean;
}
export interface PruneResult {
  bytes: number;
  full: boolean;
  overLimit: boolean;
  removed: number;
}
interface Row extends Scope {
  seq: number;
  payload: string;
  at: number;
  kind: Kind;
}
interface Options {
  measure?: (value: string, kind: Kind) => number;
  limit?: number;
}
const histories = new WeakMap<object, AutomationHistory>();
export function historyFor(runs: AutomationRuns) {
  return histories.get(runs.signals);
}

const schema = `
CREATE TABLE IF NOT EXISTS automation_history(
 seq INTEGER PRIMARY KEY AUTOINCREMENT,sessionId TEXT NOT NULL,automationId TEXT NOT NULL,
 version INTEGER NOT NULL,grantId TEXT NOT NULL,grantRevision INTEGER NOT NULL,runId TEXT NOT NULL,
 kind TEXT NOT NULL,at INTEGER NOT NULL,expires INTEGER,parent INTEGER,pin TEXT,
 payload TEXT NOT NULL,bytes INTEGER NOT NULL,
 UNIQUE(sessionId,automationId,pin));
CREATE INDEX IF NOT EXISTS automation_history_page ON automation_history(sessionId,automationId,kind,seq);
CREATE INDEX IF NOT EXISTS automation_history_parent ON automation_history(parent);
CREATE INDEX IF NOT EXISTS automation_history_expiry ON automation_history(expires);
CREATE INDEX IF NOT EXISTS automation_history_age ON automation_history(kind,at);
CREATE TABLE IF NOT EXISTS automation_history_size(id INTEGER PRIMARY KEY, bytes INTEGER NOT NULL);
INSERT OR REPLACE INTO automation_history_size SELECT 1,coalesce(sum(bytes),0) FROM automation_history;
CREATE TRIGGER IF NOT EXISTS history_add AFTER INSERT ON automation_history BEGIN
 UPDATE automation_history_size SET bytes=bytes+NEW.bytes WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS history_remove AFTER DELETE ON automation_history BEGIN
 UPDATE automation_history_size SET bytes=bytes-OLD.bytes WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS history_session AFTER DELETE ON sessions BEGIN
 DELETE FROM automation_history WHERE sessionId=OLD.id; END;
CREATE TRIGGER IF NOT EXISTS history_revoke AFTER DELETE ON automation_grants BEGIN
 DELETE FROM automation_history WHERE kind='pin' AND grantId=OLD.grantId; END;
`;

export class AutomationHistory {
  private limit: number;
  constructor(
    private db: Database,
    private options: Options = {},
  ) {
    this.limit = options.limit ?? quota;
    const runs = new AutomationRuns(db);
    db.transaction(() => db.run(schema)).immediate();
    histories.set(runs.signals, this);
  }
  bytes() {
    return (
      this.db
        .query<{ bytes: number }, []>("SELECT bytes FROM automation_history_size WHERE id=1")
        .get()?.bytes ?? 0
    );
  }
  private insert(
    s: Scope,
    kind: Kind,
    at: number,
    data: unknown,
    days: number | null,
    parent: number | null = null,
    pin: string | null = null,
  ) {
    const payload = JSON.stringify(data);
    const bytes = this.options.measure?.(payload, kind) ?? Buffer.byteLength(payload);
    const res = this.db.run(
      "INSERT INTO automation_history(sessionId,automationId,version,grantId,grantRevision,runId,kind,at,expires,parent,pin,payload,bytes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
      [
        s.sessionId,
        s.automationId,
        s.version,
        s.grantId,
        s.grantRevision,
        s.runId,
        kind,
        at,
        days === null ? null : at + days * day,
        parent,
        pin,
        payload,
        bytes,
      ],
    );
    return Number(res.lastInsertRowid);
  }
  pin(s: Scope, key: string, value: AutomationValue, now: number) {
    this.db
      .transaction(() => {
        this.unpin(s, key);
        this.insert(s, "pin", now, redactAutomation(value), null, null, key);
        if (this.prune(now).overLimit) throw Error("history_full");
      })
      .immediate();
  }
  unpin(s: Pick<Scope, "sessionId" | "automationId">, key: string) {
    this.db.run("DELETE FROM automation_history WHERE sessionId=? AND automationId=? AND pin=?", [
      s.sessionId,
      s.automationId,
      key,
    ]);
  }
  sample(f: StatsFilter, key: string): AutomationValue | undefined {
    const row = this.db
      .query<Row, [string, string, string]>(
        "SELECT * FROM automation_history WHERE sessionId=? AND automationId=? AND pin=?",
      )
      .get(f.sessionId, f.automationId, key);
    return row && f.authorize(row) ? JSON.parse(row.payload) : undefined;
  }
  appendRecord(e: StepRecord): Seq {
    return this.db
      .transaction(() => {
        const { at, attempt, status, durationMs, preview = false, cost, tokens } = e;
        const nodeId = redactAutomation(e.nodeId);
        const error = e.error && /^[a-z][a-z0-9_]{0,63}$/.test(e.error) ? e.error : undefined;
        const metric = { nodeId, status, durationMs, preview, cost, tokens, error };
        this.insert(e, "metric", at, metric, 365);
        const seq = this.insert(
          e,
          "record",
          at,
          {
            ...metric,
            error: undefined,
            attempt,
            stepId: redactAutomation(e.stepId),
            source: redactAutomation(e.trigger.nodeId),
            model: redactAutomation(e.model),
            branch: redactAutomation(e.branch),
          },
          90,
        );
        if (error) this.insert(e, "error", at, { error }, 30, seq);
        const detail: Record<string, unknown> = {};
        if (e.mode !== "minimal") {
          if (e.input !== undefined) detail.input = redactAutomation(e.input, e.mode !== "full");
          if (e.output !== undefined) detail.output = redactAutomation(e.output, e.mode !== "full");
        }
        if (e.replay && e.replay.expiresAt > at && /^[\w-]{1,256}$/.test(e.replay.ref))
          detail.replay = redactAutomation({
            ...e.replay,
            expiresAt: Math.min(at + 14 * day, e.replay.expiresAt),
          });
        if (Object.keys(detail).length) this.insert(e, "detail", at, detail, 14, seq);
        this.prune(at);
        return seq;
      })
      .immediate();
  }
  /** Called inside the lease transaction, after the state transition. */
  committed(run: RunState, step: StepState, outcome: Outcome, at: number, durationMs: number) {
    const mode =
      this.db
        .query<{ mode: Mode | null }, [string, string, number]>(
          "SELECT json_extract(content,'$.settings.history') mode FROM automation_versions WHERE sessionId=? AND automationId=? AND version=?",
        )
        .get(run.sessionId, run.automationId, run.version)?.mode ?? "balanced";
    this.appendRecord({
      ...run,
      stepId: step.stepId,
      nodeId: step.nodeId,
      status: outcome.status,
      at,
      durationMs,
      mode,
      attempt: step.attempt,
      input: step.input.fields,
      ...(step.input.version !== undefined
        ? {
            replay: {
              ref: step.input.id,
              version: String(step.input.version),
              expiresAt: at + 14 * day,
            },
          }
        : {}),
      output: "result" in outcome ? outcome.result : undefined,
      ...(step.branch ? { branch: step.branch } : {}),
      ...(outcome.status === "failed" ? { error: "step_failed" } : {}),
    });
    if (run.finishedAt !== null) this.finished(run);
  }
  finished(run: RunState) {
    if (run.finishedAt === null) return;
    const objects =
      this.db
        .query<{ n: number }, [string]>(
          "SELECT count(DISTINCT json_extract(body,'$.input.id')) n FROM automation_steps WHERE runId=?",
        )
        .get(run.runId)?.n ?? 0;
    this.insert(
      run,
      "summary",
      run.finishedAt,
      { objects, status: run.status, durationMs: run.finishedAt - run.startedAt },
      365,
    );
    // Completed leases are no longer a source of inputs. Keep only identifiers
    // and statuses. Uncertain calls still need their reconciliation checkpoint.
    this.db.run(
      `UPDATE automation_steps SET continuation=NULL,result=NULL,
      body=json_object('nodeId',json_extract(body,'$.nodeId'),'input',json_object('id',stepId,'fields',json('{}')))
      WHERE runId=? AND status IN ('failed','succeeded','skipped','cancelled')`,
      [run.runId],
    );
    this.prune(run.finishedAt);
  }
  prune(now: number, limit = this.limit): PruneResult {
    return this.db
      .transaction(() => {
        let removed = this.db.run("DELETE FROM automation_history WHERE expires<=?", [now]).changes;
        let bytes = this.bytes();
        for (const kind of ["detail", "error", "record", "metric", "summary"]) {
          while (bytes > limit) {
            const row = this.db
              .query<{ seq: number; bytes: number }, [string]>(
                "SELECT seq,bytes FROM automation_history WHERE kind=? ORDER BY at,seq LIMIT 1",
              )
              .get(kind);
            if (!row) break;
            this.db.run("DELETE FROM automation_history WHERE seq=?", [row.seq]);
            bytes -= row.bytes;
            removed++;
          }
        }
        return { bytes, removed, full: bytes >= limit, overLimit: bytes > limit };
      })
      .immediate();
  }
  private *rows(f: Filter, records: boolean) {
    const query = this.db.query<Row, [string, string, number, number, number]>(
      `SELECT * FROM automation_history WHERE sessionId=? AND automationId=? AND kind IN (${records ? "'record'" : "'summary','metric'"}) AND at BETWEEN ? AND ? AND seq<? ORDER BY seq DESC LIMIT 128`,
    );
    let before = f.before ?? Number.MAX_SAFE_INTEGER;
    while (true) {
      const batch = query.all(
        f.sessionId,
        f.automationId,
        f.from ?? 0,
        f.to ?? Number.MAX_SAFE_INTEGER,
        before,
      );
      for (const row of batch) {
        before = row.seq;
        if (f.authorize(row)) yield row;
      }
      if (batch.length < 128) return;
    }
  }
  records(f: Filter, now = Date.now()) {
    const items: (Omit<StepRecord, "trigger" | "grantId" | "grantRevision"> & {
      seq: number;
      source: string;
    })[] = [];
    const limit = Math.min(100, Math.max(1, f.limit ?? 50));
    for (const row of this.rows(f, true)) {
      if (row.at + 90 * day <= now || (f.runId && row.runId !== f.runId)) continue;
      const data = JSON.parse(row.payload);
      if (
        data.preview !== (f.preview ?? false) ||
        (f.nodeId && data.nodeId !== f.nodeId) ||
        (f.source && data.source !== f.source) ||
        (f.status && data.status !== f.status)
      )
        continue;
      for (const child of this.db
        .query<{ payload: string }, [number, number]>(
          "SELECT payload FROM automation_history WHERE parent=? AND expires>?",
        )
        .all(row.seq, now))
        Object.assign(data, JSON.parse(child.payload));
      if (data.replay?.expiresAt <= now) delete data.replay;
      const { sessionId, automationId, version, seq, at, runId } = row;
      const item = { sessionId, automationId, version, seq, at, runId, ...data };
      if (f.search && !JSON.stringify(item).toLowerCase().includes(f.search.toLowerCase()))
        continue;
      if (items.length === limit) return { items, next: items.at(-1)?.seq };
      items.push(item);
    }
    return { items, next: undefined };
  }
  stats(f: StatsFilter) {
    let runs = 0,
      partial = 0,
      objects = 0,
      ok = 0,
      duration = 0,
      cost = 0,
      unknown = 0,
      previewCost = 0,
      tokens = 0;
    const errors = new Map<string, number>();
    const blocks = new Map<string, { ms: number; n: number }>();
    for (const r of this.rows(f, false)) {
      const m = JSON.parse(r.payload);
      if (r.kind === "summary") {
        runs++;
        partial += Number(m.status === "partial");
        ok += Number(m.status === "ok");
        objects += m.objects;
        duration += m.durationMs;
      } else if (m.preview) previewCost += m.cost ?? 0;
      else {
        cost += m.cost ?? 0;
        tokens += m.tokens ?? 0;
        if (m.cost === null || (m.tokens && m.cost === undefined)) unknown++;
        if (m.error) errors.set(m.error, (errors.get(m.error) ?? 0) + 1);
        const b = blocks.get(m.nodeId) ?? { ms: 0, n: 0 };
        b.ms += m.durationMs ?? 0;
        b.n++;
        blocks.set(m.nodeId, b);
      }
    }
    return {
      runs,
      partial,
      ok,
      objects,
      cost,
      unknown,
      tokens,
      previewCost,
      averageMs: runs ? duration / runs : 0,
      errors: [...errors].sort((a, b) => b[1] - a[1]),
      slow: [...blocks]
        .map(([nodeId, b]) => ({ nodeId, ms: b.ms / b.n }))
        .sort((a, b) => b.ms - a.ms),
    };
  }
}
export type Stats = ReturnType<AutomationHistory["stats"]>;
