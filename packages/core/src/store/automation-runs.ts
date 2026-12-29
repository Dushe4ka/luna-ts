import type { Database } from "bun:sqlite";
import type {
  CompletedStep,
  Continuation,
  Lease,
  RunSpec,
  RunState,
  Step,
  StepRef,
  StepState,
  StepWait,
  SuspendedStep,
} from "../automation/runner.ts";
import { LunaError } from "../errors.ts";

const schema = `
CREATE TABLE IF NOT EXISTS automation_local_delivery(runId TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS automation_runs(
  schemaVersion INTEGER NOT NULL DEFAULT 1,
  runId TEXT PRIMARY KEY, automationId TEXT NOT NULL, sessionId TEXT NOT NULL,
  version INTEGER NOT NULL, grantId TEXT NOT NULL, grantRevision INTEGER NOT NULL,
  trigger TEXT NOT NULL, status TEXT NOT NULL, startedAt INTEGER NOT NULL, finishedAt INTEGER,
  total INTEGER NOT NULL, started INTEGER NOT NULL DEFAULT 0,
  succeeded INTEGER NOT NULL DEFAULT 0, skipped INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS automation_run_history ON automation_runs(automationId,startedAt);
CREATE INDEX IF NOT EXISTS automation_runs_unknown ON automation_runs(runId) WHERE schemaVersion!=1;
CREATE INDEX IF NOT EXISTS automation_run_session ON automation_runs(sessionId);
CREATE INDEX IF NOT EXISTS automation_active_runs ON automation_runs(status) WHERE status='running';
CREATE TRIGGER IF NOT EXISTS automation_local_cleanup AFTER DELETE ON automation_runs
BEGIN DELETE FROM automation_local_delivery WHERE runId=OLD.runId; END;
CREATE TABLE IF NOT EXISTS automation_steps(
  seq INTEGER PRIMARY KEY, runId TEXT NOT NULL, stepId TEXT NOT NULL, body TEXT NOT NULL,
  status TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 0, attempt INTEGER NOT NULL DEFAULT 1,
  worker TEXT, expiresAt INTEGER, result TEXT, continuation TEXT, effectKey TEXT, leaf INTEGER NOT NULL DEFAULT 0,
  UNIQUE(runId,stepId)
);
CREATE INDEX IF NOT EXISTS automation_ready ON automation_steps(seq) WHERE status='ready';
CREATE INDEX IF NOT EXISTS automation_step_state ON automation_steps(runId,status);
CREATE INDEX IF NOT EXISTS automation_expiry ON automation_steps(expiresAt) WHERE status='running';
CREATE TABLE IF NOT EXISTS automation_waits(
  runId TEXT NOT NULL, stepId TEXT NOT NULL, generation INTEGER NOT NULL,
  reason TEXT NOT NULL, wakeAt INTEGER, PRIMARY KEY(runId,stepId)
);
CREATE INDEX IF NOT EXISTS automation_step_due ON automation_waits(wakeAt) WHERE wakeAt IS NOT NULL;
CREATE TRIGGER IF NOT EXISTS delete_automation_run_steps AFTER DELETE ON automation_runs BEGIN
  DELETE FROM automation_waits WHERE runId=OLD.runId;
  DELETE FROM automation_steps WHERE runId=OLD.runId;
END;
`;

type RunRow = Omit<RunState, "trigger"> & { trigger: string };
type StepRow = Omit<StepState, keyof Step | "result" | "continuation"> & {
  stepId: string;
  body: string;
  result: string | null;
  continuation: string | null;
};

function decode(row: StepRow): StepState {
  return {
    ...JSON.parse(row.body),
    runId: row.runId,
    stepId: row.stepId,
    generation: row.generation,
    status: row.status,
    attempt: row.attempt,
    worker: row.worker,
    expiresAt: row.expiresAt,
    effectKey: row.effectKey,
    result: row.result === null ? null : JSON.parse(row.result),
    continuation: row.continuation === null ? null : JSON.parse(row.continuation),
  };
}

function leaseKey({ runId, stepId, generation }: StepRef) {
  return JSON.stringify([runId, stepId, generation]);
}

class LeaseSignals {
  private readonly active = new Map<string, { runId: string; controller: AbortController }>();

  attach(ref: StepRef): AbortSignal {
    const controller = new AbortController();
    this.active.set(leaseKey(ref), { runId: ref.runId, controller });
    return controller.signal;
  }

  release(ref: StepRef): AbortController | undefined {
    const key = leaseKey(ref);
    const active = this.active.get(key);
    this.active.delete(key);
    return active?.controller;
  }

  cancel(runId: string): void {
    for (const [key, active] of this.active) {
      if (active.runId !== runId) continue;
      this.active.delete(key);
      active.controller.abort();
    }
  }
}

// У всех обёрток одного соединения общие сигналы и блокировка после SQLITE_FULL.
const connections = new WeakMap<Database, { signals: LeaseSignals; blocked: boolean }>();

/** Одна БД с EventLog. Вложенная запись (например, из inbox) использует savepoint. */
export class AutomationRuns {
  private readonly connection;

  constructor(private readonly db: Database) {
    this.connection = connections.get(db) ?? { signals: new LeaseSignals(), blocked: false };
    connections.set(db, this.connection);
    db.transaction(() => {
      if (
        db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='automation_runs'").get()
      ) {
        this.checkFormat();
      }
      db.run(schema);
      if (db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sessions'").get()) {
        db.run(`CREATE TRIGGER IF NOT EXISTS delete_session_automation_runs AFTER DELETE ON sessions BEGIN
          DELETE FROM automation_runs WHERE sessionId=OLD.id;
        END`);
      }
    }).immediate();
  }

  private checkFormat(): void {
    if (this.db.query("SELECT 1 FROM automation_runs WHERE schemaVersion!=1 LIMIT 1").get()) {
      throw new LunaError("Неподдерживаемый формат контрольных точек автоматизации");
    }
  }

  write<T>(change: (tx: RunTransaction) => T): T {
    try {
      return this.db
        .transaction(() => {
          this.checkFormat();
          return change(new RunTransaction(this.db, this));
        })
        .immediate();
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "SQLITE_FULL")
        this.connection.blocked = true;
      throw error;
    }
  }

  get storageBlocked(): boolean {
    return this.connection.blocked;
  }

  get signals(): LeaseSignals {
    return this.connection.signals;
  }

  get inTransaction(): boolean {
    return this.db.inTransaction;
  }

  resumeAfterSpaceCheck(): void {
    this.connection.blocked = false;
  }

  run(runId: string): RunState | null {
    const row = this.db
      .query<RunRow, [string]>("SELECT * FROM automation_runs WHERE runId=?")
      .get(runId);
    return row && { ...row, trigger: JSON.parse(row.trigger) };
  }

  step(runId: string, stepId: string): StepState | null {
    const row = this.db
      .query<StepRow, [string, string]>("SELECT * FROM automation_steps WHERE runId=? AND stepId=?")
      .get(runId, stepId);
    return row && decode(row);
  }

  wait(runId: string, stepId: string): StepWait | null {
    return this.db
      .query<StepWait, [string, string]>(
        "SELECT * FROM automation_waits WHERE runId=? AND stepId=?",
      )
      .get(runId, stepId);
  }

  due(now: number, limit = 50): StepWait[] {
    return this.db
      .query<StepWait, [number, number]>(`SELECT w.* FROM automation_waits w
      JOIN automation_runs r ON r.runId=w.runId WHERE w.wakeAt<=? AND r.status!='paused'
      ORDER BY w.wakeAt,w.rowid LIMIT ?`)
      .all(now, limit);
  }

  nextExpiry(): number | null {
    return (
      this.db
        .query<{ at: number | null }, []>(`SELECT min(expiresAt) AS at
      FROM automation_steps WHERE status='running'`)
        .get()?.at ?? null
    );
  }
}

class RunTransaction {
  constructor(
    private readonly db: Database,
    private readonly runs: AutomationRuns,
  ) {}

  insert(run: RunSpec, steps: readonly Step[], now: number): boolean {
    const added = this.db.run(
      `INSERT INTO automation_runs
      (runId,automationId,sessionId,version,grantId,grantRevision,trigger,status,startedAt,finishedAt,total)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(runId) DO NOTHING`,
      [
        run.runId,
        run.automationId,
        run.sessionId,
        run.version,
        run.grantId,
        run.grantRevision,
        JSON.stringify(run.trigger),
        steps.length ? "ready" : "skipped",
        now,
        steps.length ? null : now,
        steps.length,
      ],
    );
    if (!added.changes) return false;
    if (run.localDelivery)
      this.db.run("INSERT INTO automation_local_delivery VALUES(?)", [run.runId]);
    this.append(run.runId, steps);
    return true;
  }

  private append(runId: string, steps: readonly Step[]) {
    const insert = this.db.query(`INSERT INTO automation_steps(runId,stepId,body,status)
      VALUES(?,?,?,'ready')`);
    for (const { stepId, nodeId, input, branch, iterationPath, state } of steps) {
      insert.run(runId, stepId, JSON.stringify({ nodeId, input, branch, iterationPath, state }));
    }
  }

  ready(maxRuns: number, deliveryOnly = false): StepState | null {
    if (deliveryOnly) {
      const row = this.db
        .query<StepRow, []>(`SELECT s.* FROM automation_steps s
        JOIN automation_local_delivery d ON d.runId=s.runId JOIN automation_runs r ON r.runId=s.runId
        WHERE s.status='ready' AND r.status IN ('ready','running') ORDER BY s.seq LIMIT 1`)
        .get();
      return row && decode(row);
    }
    // Все ветви одного запуска занимают один слот. Проверка и бронь — под BEGIN IMMEDIATE.
    const row = this.db
      .query<StepRow, [number]>(`SELECT s.* FROM automation_steps s
      JOIN automation_runs r ON r.runId=s.runId WHERE s.status='ready' AND
      (r.status='running' OR (r.status='ready' AND
        (SELECT count(*) FROM automation_runs WHERE status='running') < ?))
      ORDER BY s.seq LIMIT 1`)
      .get(maxRuns);
    return row && decode(row);
  }

  acquire(
    run: RunState,
    step: StepState,
    worker: string,
    expiresAt: number,
  ): Omit<Lease, "signal"> {
    const { runId, stepId } = step;
    const { automationId, sessionId, version, grantId, grantRevision, trigger } = run;
    const generation = step.generation + 1;
    this.db.run(
      `UPDATE automation_steps SET status='running',worker=?,generation=?,expiresAt=?
      WHERE runId=? AND stepId=?`,
      [worker, generation, expiresAt, runId, stepId],
    );
    this.db.run("UPDATE automation_runs SET status='running',started=started+? WHERE runId=?", [
      generation === 1 ? 1 : 0,
      runId,
    ]);
    return {
      runId,
      stepId,
      worker,
      generation,
      expiresAt,
      run: { runId, automationId, sessionId, version, grantId, grantRevision, trigger },
      step: { ...step, status: "running", worker, generation, expiresAt },
    };
  }

  extend(step: StepState, at: number): number {
    const expiresAt = Math.max(step.expiresAt ?? at, at);
    this.db.run("UPDATE automation_steps SET expiresAt=? WHERE runId=? AND stepId=?", [
      expiresAt,
      step.runId,
      step.stepId,
    ]);
    return expiresAt;
  }

  pause(runId: string): boolean {
    return (
      this.db.run(
        `UPDATE automation_runs SET status='paused'
      WHERE runId=? AND finishedAt IS NULL AND status!='paused'`,
        [runId],
      ).changes === 1
    );
  }

  resume(runId: string, now: number, maxRuns: number): boolean {
    // До безопасной границы у приостановленного запуска ещё может быть живая аренда.
    const change = this.db.run(
      `UPDATE automation_runs SET status='ready' WHERE runId=?1 AND
      (NOT EXISTS(SELECT 1 FROM automation_steps WHERE runId=?1 AND status='running')
       OR (SELECT count(*) FROM automation_runs WHERE status='running') < ?2)`,
      [runId, maxRuns],
    );
    if (!change.changes) return false;
    this.refresh(runId, now);
    return true;
  }

  cancel(runId: string, now: number): boolean {
    if (
      !this.db.run(
        `UPDATE automation_runs SET status='cancelled',finishedAt=?
      WHERE runId=? AND finishedAt IS NULL`,
        [now, runId],
      ).changes
    )
      return false;
    this.db.run(
      `UPDATE automation_steps SET status=CASE WHEN effectKey IS NULL THEN 'cancelled'
      ELSE 'uncertain' END,worker=NULL,expiresAt=NULL
      WHERE runId=? AND status IN ('ready','running','waiting')`,
      [runId],
    );
    this.db.run("DELETE FROM automation_waits WHERE runId=?", [runId]);
    return true;
  }

  checkpoint(step: StepState, continuation: Continuation, effectKey: string | null = null) {
    this.db.run(
      "UPDATE automation_steps SET continuation=?,effectKey=? WHERE runId=? AND stepId=?",
      [JSON.stringify(continuation), effectKey, step.runId, step.stepId],
    );
  }

  markEffect(step: StepState, key: string) {
    this.db.run("UPDATE automation_steps SET effectKey=? WHERE runId=? AND stepId=?", [
      key,
      step.runId,
      step.stepId,
    ]);
  }

  uncertain(step: StepState, now: number) {
    this.db.run(
      `UPDATE automation_steps SET status='uncertain',worker=NULL,expiresAt=NULL
      WHERE runId=? AND stepId=?`,
      [step.runId, step.stepId],
    );
    this.refresh(step.runId, now);
  }

  suspend(step: StepState, outcome: SuspendedStep, now: number) {
    this.checkpoint(step, outcome.continuation);
    this.db.run(
      `UPDATE automation_steps SET status='waiting',worker=NULL,expiresAt=NULL
      WHERE runId=? AND stepId=?`,
      [step.runId, step.stepId],
    );
    this.db.run(
      `INSERT INTO automation_waits(runId,stepId,generation,reason,wakeAt)
      VALUES(?,?,?,?,?)`,
      [step.runId, step.stepId, step.generation, outcome.reason, outcome.wakeAt ?? null],
    );
    this.refresh(step.runId, now);
  }

  wake(wait: StepWait, now: number) {
    this.db.run(
      `UPDATE automation_steps SET status='ready',attempt=attempt+?
      WHERE runId=? AND stepId=?`,
      [wait.reason === "retry" ? 1 : 0, wait.runId, wait.stepId],
    );
    this.db.run("DELETE FROM automation_waits WHERE runId=? AND stepId=?", [
      wait.runId,
      wait.stepId,
    ]);
    this.refresh(wait.runId, now);
  }

  finish(step: StepState, outcome: CompletedStep, now: number) {
    this.db.run(
      `UPDATE automation_steps SET status=?,worker=NULL,expiresAt=NULL,result=?
      WHERE runId=? AND stepId=?`,
      [outcome.status, JSON.stringify(outcome.result ?? null), step.runId, step.stepId],
    );
    const next =
      typeof outcome.next === "function"
        ? outcome.next((id) => this.runs.step(step.runId, id))
        : (outcome.next ?? []);
    if (next.length) this.append(step.runId, next);
    else if (typeof outcome.next !== "function")
      this.db.run("UPDATE automation_steps SET leaf=1 WHERE runId=? AND stepId=?", [
        step.runId,
        step.stepId,
      ]);
    this.db.run(
      `UPDATE automation_runs SET total=total+?,succeeded=succeeded+(?2='succeeded'),
      failed=failed+(?2='failed'),skipped=skipped+(?2='skipped') WHERE runId=?3`,
      [next.length, outcome.status, step.runId],
    );
    this.refresh(step.runId, now);
  }

  private refresh(runId: string, now: number) {
    // Успешный промежуточный узел не превращает провал всех конечных веток в partial.
    this.db.run(
      `UPDATE automation_runs SET status=CASE
      WHEN status='paused' AND EXISTS(SELECT 1 FROM automation_steps WHERE runId=?1
        AND status IN ('running','ready','waiting','uncertain')) THEN 'paused'
      WHEN EXISTS(SELECT 1 FROM automation_steps WHERE runId=?1 AND status='running') THEN 'running'
      WHEN EXISTS(SELECT 1 FROM automation_steps WHERE runId=?1 AND status='ready') THEN 'ready'
      WHEN EXISTS(SELECT 1 FROM automation_steps WHERE runId=?1 AND status='uncertain') THEN 'uncertain'
      WHEN EXISTS(SELECT 1 FROM automation_steps WHERE runId=?1 AND status='waiting') THEN 'waiting'
      WHEN EXISTS(SELECT 1 FROM automation_steps WHERE runId=?1 AND leaf=1 AND status='failed')
        THEN CASE WHEN EXISTS(SELECT 1 FROM automation_steps WHERE runId=?1 AND leaf=1 AND status='succeeded')
          THEN 'partial' ELSE 'failed' END
      WHEN EXISTS(SELECT 1 FROM automation_steps WHERE runId=?1 AND leaf=1 AND status='succeeded') THEN 'ok'
      ELSE 'skipped' END WHERE runId=?1`,
      [runId],
    );
    this.db.run(
      `UPDATE automation_runs SET finishedAt=? WHERE runId=? AND status IN
      ('ok','partial','failed','skipped')`,
      [now, runId],
    );
  }

  expire(now: number) {
    const expired = this.db
      .query<StepRef & { status: "ready" | "uncertain" }, [number]>(
        `UPDATE automation_steps SET status=CASE WHEN effectKey IS NULL THEN 'ready' ELSE 'uncertain' END,
        worker=NULL,expiresAt=NULL WHERE status='running' AND expiresAt<=?
        RETURNING runId,stepId,generation,status`,
      )
      .all(now);
    for (const runId of new Set(expired.map((row) => row.runId))) this.refresh(runId, now);
    return expired;
  }
}
