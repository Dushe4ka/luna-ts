import type { Database } from "bun:sqlite";
import type { StepRef } from "../automation/runner.ts";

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
  /** После создания таблиц запусков. Смена статуса и квитанции атомарна даже
   * при аварийном завершении процесса. Живые отправки сохраняют submitted. */
  trackUncertainSteps() {
    this.db.run(`CREATE TRIGGER IF NOT EXISTS automation_uncertain_receipt
      AFTER UPDATE OF status ON automation_steps
      WHEN NEW.status='uncertain' AND NEW.effectKey IS NOT NULL
      BEGIN
        UPDATE automation_effects SET state='unknown',
          finishedAt=CAST(unixepoch('subsec')*1000 AS INTEGER)
        WHERE key=NEW.effectKey AND state='submitted'
          AND sessionId=(SELECT sessionId FROM automation_runs WHERE runId=NEW.runId);
      END`);
    // Восстановить и шаги, которые стали uncertain до установки триггера.
    this.db.run(
      `UPDATE automation_effects SET state='unknown',finishedAt=?
      WHERE state='submitted' AND (key,sessionId) IN (
        SELECT s.effectKey,r.sessionId FROM automation_steps s JOIN automation_runs r USING(runId)
        WHERE s.status='uncertain' AND s.effectKey IS NOT NULL
      )`,
      [this.now()],
    );
  }

  read(key: string) {
    return this.db
      .query<EffectReceipt, [string]>(
        "SELECT key,attempt,state,decision FROM automation_effects WHERE key=? ORDER BY attempt DESC LIMIT 1",
      )
      .get(key);
  }
  /** Старая метка без квитанции допускает только ручную сверку.
   * Чужая квитанция или другой текст никогда не подтверждают доставку. */
  recoverReceipt(key: string, sessionId: string, digest: string) {
    if (!this.db.inTransaction) throw Error("recovery_requires_transaction");
    const receipt = this.read(key);
    if (!receipt) {
      this.db.run(
        `INSERT INTO automation_effects(key,attempt,sessionId,digest,state,submittedAt,finishedAt)
         VALUES(?,1,?,?,'unknown',?,?)`,
        [key, sessionId, digest, this.now(), this.now()],
      );
      return;
    }
    if (this.matches(receipt, sessionId, digest)) return receipt;
  }

  private matches(receipt: EffectReceipt, sessionId: string, digest: string) {
    return this.db
      .query(
        "SELECT 1 FROM automation_effects WHERE key=? AND attempt=? AND sessionId=? AND digest=?",
      )
      .get(receipt.key, receipt.attempt, sessionId, digest);
  }

  begin(key: string, sessionId: string, digest: string, current: () => boolean, step?: StepRef) {
    if (this.db.inTransaction) throw new Error("uncommitted_effect");
    return this.db
      .transaction(() => {
        if (!current()) throw new Error("revoked");
        // Метка шага не может пережить откат вставки квитанции. Внешняя
        // отправка разрешена только после фиксации обеих записей.
        if (
          step &&
          this.db.run(
            `UPDATE automation_steps SET effectKey=? WHERE runId=? AND stepId=? AND generation=?
           AND status='running' AND effectKey IS NULL`,
            [key, step.runId, step.stepId, step.generation],
          ).changes !== 1
        )
          throw Error("expired_lease");
        const last = this.read(key);
        if (last) {
          if (!this.matches(last, sessionId, digest)) throw new Error("effect_changed");
          if (step || (last.state !== "rejected" && last.decision !== "retry"))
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
