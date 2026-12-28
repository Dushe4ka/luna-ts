import type { Database } from "bun:sqlite";

export type EffectDecision = "verified" | "abandon" | "retry";
export interface EffectReceipt {
  key: string;
  attempt: number;
  state: "submitted" | "unknown" | "confirmed" | "rejected";
  decision: EffectDecision | null;
}

/** One immutable identity per destination, one retained receipt per attempt. */
export class AutomationEffects {
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {
    db.run(`CREATE TABLE IF NOT EXISTS automation_effects(
 key TEXT NOT NULL, attempt INTEGER NOT NULL, sessionId TEXT NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL,
 submittedAt INTEGER NOT NULL, finishedAt INTEGER, decision TEXT, resolvedAt INTEGER, actor TEXT, PRIMARY KEY(key,attempt))`);
    db.run(
      "CREATE INDEX IF NOT EXISTS automation_effects_session ON automation_effects(sessionId,state)",
    );
  }
  read(key: string) {
    return this.db
      .query<EffectReceipt, [string]>(
        "SELECT key,attempt,state,decision FROM automation_effects WHERE key=? ORDER BY attempt DESC LIMIT 1",
      )
      .get(key);
  }
  begin(key: string, sessionId: string, digest: string, current: () => boolean) {
    if (this.db.inTransaction) throw new Error("uncommitted_effect");
    return this.db
      .transaction(() => {
        if (!current()) throw new Error("revoked");
        const last = this.read(key);
        if (last) {
          if (
            !this.db
              .query(
                "SELECT 1 FROM automation_effects WHERE key=? AND attempt=? AND sessionId=? AND digest=?",
              )
              .get(key, last.attempt, sessionId, digest)
          )
            throw new Error("effect_changed");
          if (last.state !== "rejected" && last.decision !== "retry")
            return { receipt: last, fresh: false };
        }
        const attempt = (last?.attempt ?? 0) + 1;
        this.db.run(
          "INSERT INTO automation_effects(key,attempt,sessionId,digest,state,submittedAt) VALUES(?,?,?,?,'submitted',?)",
          [key, attempt, sessionId, digest, this.now()],
        );
        const receipt: EffectReceipt = { key, attempt, state: "submitted", decision: null };
        return { receipt, fresh: true };
      })
      .immediate();
  }
  finish(r: EffectReceipt, state: "confirmed" | "rejected" | "unknown") {
    return (
      this.db
        .query(
          "UPDATE automation_effects SET state=?,finishedAt=? WHERE key=? AND attempt=? AND state='submitted'",
        )
        .run(state, this.now(), r.key, r.attempt).changes === 1
    );
  }
  resolve(r: EffectReceipt, actor: string, decision: EffectDecision) {
    return (
      this.db
        .query(`UPDATE automation_effects SET decision=?,actor=?,resolvedAt=?
 WHERE key=? AND attempt=? AND state='unknown' AND decision IS NULL AND sessionId=?`)
        .run(decision, actor, this.now(), r.key, r.attempt, actor).changes === 1
    );
  }
  recover() {
    return this.db
      .query("UPDATE automation_effects SET state='unknown',finishedAt=? WHERE state='submitted'")
      .run(this.now()).changes;
  }
}
