import type { Database } from "bun:sqlite";
import { AutomationItem } from "@luna/protocol";
import {
  type AutomationGroupRef,
  automationGroupKey,
  collectionDue,
} from "../automation/collect.ts";

export interface AutomationGroupState {
  id: string;
  count: number;
  failed: number;
  skipped: number;
  due: number | null;
  state: "open" | "hold" | "pending" | "sent" | "cancelled";
}
type Row = AutomationGroupState & { spec: string; expected: number | null; total: number };
const view = (r: Row) => ({
  id: r.id,
  count: r.count,
  failed: r.failed,
  skipped: r.skipped,
  due: r.due,
  state: r.state,
});

/** A closed group is its own durable continuation. Acknowledge only after downstream commit. */
export class AutomationGroups {
  constructor(private readonly db: Database) {
    db.run(`CREATE TABLE IF NOT EXISTS automation_groups(
 id TEXT PRIMARY KEY, automationId TEXT NOT NULL, version INTEGER NOT NULL, bucket TEXT NOT NULL,
 spec TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'open', due INTEGER, expected INTEGER,
 issued INTEGER NOT NULL DEFAULT 0, count INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, skipped INTEGER NOT NULL DEFAULT 0,
 total INTEGER NOT NULL DEFAULT 0)`);
    db.run(
      "CREATE UNIQUE INDEX IF NOT EXISTS automation_open_bucket ON automation_groups(bucket) WHERE state='open'",
    );
    db.run("CREATE INDEX IF NOT EXISTS automation_group_due ON automation_groups(state,due)");
    db.run(
      "CREATE INDEX IF NOT EXISTS automation_group_run ON automation_groups(json_extract(spec,'$.runId')) WHERE state='open'",
    );
    db.run(
      "CREATE INDEX IF NOT EXISTS automation_group_version ON automation_groups(automationId,version,state)",
    );
    db.run(`CREATE TABLE IF NOT EXISTS automation_members(
 bucket TEXT NOT NULL, identity TEXT NOT NULL, groupId TEXT NOT NULL, accepted INTEGER NOT NULL, status TEXT NOT NULL,
 payload TEXT NOT NULL, PRIMARY KEY(bucket,identity))`);
    db.run(
      "CREATE INDEX IF NOT EXISTS automation_open_by_run ON automation_groups(json_extract(spec,'$.runId')) WHERE state='open'",
    );
    db.run(`CREATE INDEX IF NOT EXISTS automation_missing_key ON automation_groups(automationId,version)
      WHERE state IN ('open','hold') AND failed>0 AND json_extract(spec,'$.key')='missing'`);
    db.run(
      "CREATE INDEX IF NOT EXISTS automation_group_members ON automation_members(groupId,accepted,identity)",
    );
  }
  private get(id: string) {
    const row = this.db.query<Row, [string]>("SELECT * FROM automation_groups WHERE id=?").get(id);
    if (!row) throw new Error("unknown_group");
    return row;
  }
  private end(row: Row, action?: "partial" | "cancel") {
    const ref: AutomationGroupRef = JSON.parse(row.spec);
    // Неизвестный ключ может принадлежать любой из ещё открытых групп
    // этого источника. Уже закрытые окна остаются неизменными.
    const missing =
      ref.strict &&
      !action &&
      this.db
        .query(`SELECT 1 FROM automation_groups
      WHERE automationId=? AND version=? AND state IN ('open','hold') AND failed>0
      AND json_extract(spec,'$.key')='missing' AND json_extract(spec,'$.nodeId')=?
      AND json_extract(spec,'$.scope')=? AND json_extract(spec,'$.recipient')=?
      AND (? IS NULL OR json_extract(spec,'$.runId')=?) LIMIT 1`)
        .get(
          ref.automationId,
          ref.version,
          ref.nodeId,
          ref.scope,
          ref.recipient,
          ref.policy.kind === "batch" ? ref.runId : null,
          ref.runId,
        );
    const state =
      action === "cancel" || row.count + row.failed === 0
        ? "cancelled"
        : ref.strict && (row.failed || missing) && action !== "partial"
          ? "hold"
          : "pending";
    this.db.run("UPDATE automation_groups SET state=? WHERE id=? AND state IN ('open','hold')", [
      state,
      row.id,
    ]);
    return { ...view(row), state };
  }
  private complete(row: Row) {
    const { policy }: AutomationGroupRef = JSON.parse(row.spec);
    return policy.kind === "batch"
      ? row.expected !== null && row.total === row.expected
      : policy.kind === "count" && row.count + row.failed >= policy.n;
  }
  acceptMember(
    ref: AutomationGroupRef,
    item: AutomationItem,
    now: number,
    status: "ok" | "skipped" | "failed" = "ok",
    path = "",
  ) {
    const bucket = automationGroupKey(ref),
      identity = JSON.stringify([ref.runId, item.id, path]);
    const payload = JSON.stringify(AutomationItem.parse(item));
    const due = collectionDue(ref.policy, now);
    return this.db
      .transaction(() => {
        const prev = this.db
          .query<{ groupId: string }, [string, string]>(
            "SELECT groupId FROM automation_members WHERE bucket=? AND identity=?",
          )
          .get(bucket, identity);
        if (prev) return view(this.get(prev.groupId));
        let row = this.db
          .query<Row, [string]>("SELECT * FROM automation_groups WHERE bucket=? AND state='open'")
          .get(bucket);
        if (row && ((row.due !== null && row.due <= now) || this.complete(row))) {
          if (ref.policy.kind === "batch") throw new Error("batch_sealed");
          this.end(row);
          row = null;
        }
        if (!row) {
          const id = crypto.randomUUID();
          this.db.run(
            "INSERT INTO automation_groups(id,automationId,version,bucket,spec,due) VALUES(?,?,?,?,?,?)",
            [id, ref.automationId, ref.version, bucket, JSON.stringify(ref), due],
          );
          row = this.get(id);
        }
        this.db.run("INSERT INTO automation_members VALUES(?,?,?,?,?,?)", [
          bucket,
          identity,
          row.id,
          now,
          status,
          payload,
        ]);
        const total = row.total + 1;
        const ready =
          (ref.policy.kind === "count" &&
            row.count + row.failed + Number(status !== "skipped") >= ref.policy.n) ||
          (ref.policy.kind === "batch" && row.expected === total);
        this.db.run(
          `UPDATE automation_groups SET total=?,count=count+?,failed=failed+?,skipped=skipped+?,due=? WHERE id=?`,
          [
            total,
            Number(status === "ok"),
            Number(status === "failed"),
            Number(status === "skipped"),
            ready ? now : due,
            row.id,
          ],
        );
        // Нельзя ждать ещё одной ошибки ради заполнения счётчика.
        if (
          ref.strict &&
          ref.key === "missing" &&
          status === "failed" &&
          ref.policy.kind === "count"
        ) {
          this.db.run("UPDATE automation_groups SET state='hold',due=NULL WHERE id=?", [row.id]);
        }
        return view(this.get(row.id));
      })
      .immediate();
  }
  /** A batch ends only when all branches (including filtered ones) have settled. */
  sealRun(runId: string) {
    this.db
      .query(`UPDATE automation_groups SET expected=total, due=0
      WHERE state='open' AND json_extract(spec,'$.runId')=?
      AND json_extract(spec,'$.policy.kind')='batch' AND expected IS NULL`)
      .run(runId);
  }
  seal(id: string, expected: number) {
    if (!Number.isSafeInteger(expected) || expected < 0) throw new Error("invalid_expected");
    const update = this.db.query(
      `UPDATE automation_groups SET expected=?,due=CASE WHEN total=? THEN 0 ELSE NULL END WHERE id=? AND state='open' AND total<=? AND (expected IS NULL OR expected=?) AND json_extract(spec,'$.policy.kind')='batch'`,
    );
    if (!update.run(expected, expected, id, expected, expected).changes)
      throw new Error("seal_conflict");
  }
  finish(id: string, action: "partial" | "cancel") {
    this.db
      .transaction(() => {
        const row = this.get(id);
        if (row.state !== "open" && row.state !== "hold") throw new Error("group_closed");
        this.end(row, action);
      })
      .immediate();
  }
  closeDue(now: number, limit = 50) {
    return this.db
      .transaction(() => {
        const ready = this.db
          .query<Row, [number, number]>(
            "SELECT * FROM automation_groups WHERE state='open' AND due<=? ORDER BY due,id LIMIT ?",
          )
          .all(now, limit);
        for (const row of ready) this.end(row);
        const result = this.db
          .query<Row, [number]>(
            "SELECT * FROM automation_groups WHERE state='pending' AND issued=0 ORDER BY due,id LIMIT ?",
          )
          .all(limit);
        for (const row of result)
          this.db.run("UPDATE automation_groups SET issued=1 WHERE id=?", [row.id]);
        return result.map((row) => ({
          ...view(row),
          ref: JSON.parse(row.spec) as AutomationGroupRef,
        }));
      })
      .immediate();
  }
  held(automationId: string, version: number, scope: string, id?: string) {
    return this.db
      .query<Row, [string, number, string, string | null]>(`SELECT * FROM automation_groups WHERE
      state='hold' AND automationId=?1 AND version=?2 AND json_extract(spec,'$.scope')=?3
      AND (?4 IS NULL OR id=?4) ORDER BY rowid LIMIT 50`)
      .all(automationId, version, scope, id ?? null)
      .map((row) => {
        const { nodeId, key, runId }: AutomationGroupRef = JSON.parse(row.spec);
        return {
          id: row.id,
          version,
          nodeId,
          count: row.count,
          failed: row.failed,
          skipped: row.skipped,
          runId,
          missingKey: key === "missing",
        };
      });
  }
  pending(limit = 50) {
    return this.db
      .query<Row, [number]>(
        "SELECT * FROM automation_groups WHERE state='pending' ORDER BY due,id LIMIT ?",
      )
      .all(limit)
      .map((row) => ({ ...view(row), ref: JSON.parse(row.spec) as AutomationGroupRef }));
  }
  members(id: string, offset = 0, limit = 50) {
    return this.db
      .query<{ payload: string; status: string }, [string, number, number]>(
        "SELECT payload,status FROM automation_members WHERE groupId=? ORDER BY accepted,identity LIMIT ? OFFSET ?",
      )
      .all(id, limit, offset)
      .map((r) => ({ item: AutomationItem.parse(JSON.parse(r.payload)), status: r.status }));
  }
  acknowledge(id: string) {
    return (
      this.db
        .query("UPDATE automation_groups SET state='sent' WHERE id=? AND state='pending'")
        .run(id).changes > 0
    );
  }
  hasOpen(automationId: string, version: number) {
    return !!this.db
      .query(
        "SELECT 1 FROM automation_groups WHERE automationId=? AND version=? AND state IN ('open','hold') LIMIT 1",
      )
      .get(automationId, version);
  }
}
