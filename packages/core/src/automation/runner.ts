import type {
  AutomationItem,
  AutomationRun,
  AutomationStepStatus,
  AutomationTrigger,
  AutomationValue,
} from "@luna/protocol";
import { LunaError } from "../errors.ts";
import { historyFor } from "../store/automation-history.ts";
import type { AutomationRuns } from "../store/automation-runs.ts";

export interface RunSpec {
  runId: string;
  automationId: string;
  sessionId: string;
  version: number;
  grantId: string;
  grantRevision: number;
  trigger: AutomationTrigger;
  /** Server classification of an immutable, chat-only workflow at creation time. */
  localDelivery?: boolean;
}

export interface RunState extends RunSpec {
  schemaVersion: 1;
  status: AutomationRun["status"];
  startedAt: number;
  finishedAt: number | null;
  total: number;
  started: number;
  succeeded: number;
  skipped: number;
  failed: number;
}

/** stepId уникален в запуске, включая ветку, объект и путь итерации. */
export interface Step {
  stepId: string;
  nodeId: string;
  input: AutomationItem;
  branch?: string;
  iterationPath?: number[];
  state?: AutomationValue;
}

export interface StepRef {
  runId: string;
  stepId: string;
  generation: number;
}

export interface CallCheckpoint {
  id: string;
  fingerprint: string;
  parameters?: AutomationValue;
  status: "pending" | "waiting" | "approved" | "submitted" | "confirmed" | "rejected" | "unknown";
  decision?: AutomationValue;
  receipt?: string;
  result?: AutomationValue;
}

/** Порядок вызовов — порядок протокола модели, включая ещё не начатые. */
export interface Continuation {
  schemaVersion?: 1;
  data: AutomationValue;
  batch?: {
    parentPath: readonly string[];
    sessionId: string;
    scope: AutomationValue;
    number: number;
    calls: readonly CallCheckpoint[];
  };
}

export interface StepWait extends StepRef {
  reason: string;
  wakeAt: number | null;
}

export interface StepState extends Step, StepRef {
  status: AutomationStepStatus;
  attempt: number;
  worker: string | null;
  expiresAt: number | null;
  result: AutomationValue;
  continuation: Continuation | null;
  effectKey: string | null;
}

export interface Lease extends StepRef {
  worker: string;
  expiresAt: number;
  run: RunSpec;
  step: StepState;
  signal: AbortSignal;
}

export interface CompletedStep {
  status: "succeeded" | "skipped" | "failed";
  result?: AutomationValue;
  /** Для слияния ветвей — синхронное чтение шагов своего запуска уже с этим результатом. */
  next?: readonly Step[] | ((read: (stepId: string) => StepState | null) => readonly Step[]);
}

export interface SuspendedStep {
  status: "waiting";
  reason: string;
  wakeAt?: number;
  continuation: Continuation;
}

export type Outcome = CompletedStep | SuspendedStep | { status: "uncertain" };

export interface Recovery {
  requeued: number;
  uncertain: number;
}

export interface AutomationRunnerOptions {
  now: () => number;
  /** Синхронная проверка сохранённой версии, входа и полномочий сервера. */
  authorize: (run: RunSpec, step: StepState | null) => boolean;
  /** Сверка уже записанных исходов без отправки, в транзакции восстановления. */
  reconcileEffects?: (runId: string) => void;
  leaseMs?: number;
  maxRuns?: number;
}

function validContinuation(
  { schemaVersion = 1, batch }: Continuation,
  pendingEffect: boolean,
): boolean {
  if (schemaVersion !== 1) return false;
  if (!batch) return true;
  const ids = new Set<string>();
  for (const call of batch.calls) {
    if (!call.id || ids.has(call.id)) return false;
    ids.add(call.id);
    if (!pendingEffect && (call.status === "submitted" || call.status === "unknown")) return false;
  }
  return true;
}

export class AutomationRunner {
  private readonly leaseMs: number;

  constructor(
    private readonly runs: AutomationRuns,
    private readonly options: AutomationRunnerOptions,
  ) {
    this.leaseMs = options.leaseMs ?? 30_000;
    if (!Number.isSafeInteger(this.leaseMs) || this.leaseMs <= 0) {
      throw new LunaError("Некорректный срок аренды");
    }
  }

  start(run: RunSpec, steps: readonly Step[]): boolean {
    if (this.runs.storageBlocked) return false;
    return this.runs.write(
      (tx) => this.options.authorize(run, null) && tx.insert(run, steps, this.options.now()),
    );
  }

  claim(now: number, worker: string, deliveryOnly = false): Lease | null {
    if (this.runs.storageBlocked || this.runs.inTransaction) return null;
    const expiresAt = now + this.leaseMs;
    if (!Number.isSafeInteger(now) || !Number.isSafeInteger(expiresAt) || !worker) {
      throw new LunaError("Некорректные параметры аренды");
    }
    const lease = this.runs.write((tx) => {
      for (;;) {
        const step = tx.ready(this.options.maxRuns ?? 3, deliveryOnly);
        if (!step) return null;
        const run = this.runs.run(step.runId);
        if (!run) return null;
        if (
          (!step.continuation || validContinuation(step.continuation, false)) &&
          this.options.authorize(run, step)
        ) {
          const acquired = tx.acquire(run, step, worker, expiresAt);
          // Pause dispatch in the same transaction. This lease alone remains valid.
          if (historyFor(this.runs)?.single(run.runId)) tx.pause(run.runId);
          return acquired;
        }
        tx.pause(step.runId);
      }
    });
    return lease && { ...lease, signal: this.runs.signals.attach(lease) };
  }

  pause(runId: string): boolean {
    return this.runs.write((tx) => tx.pause(runId));
  }

  step(runId: string): boolean {
    const history = historyFor(this.runs);
    if (!history || this.runs.storageBlocked) return false;
    return this.runs.write((tx) => {
      const run = this.runs.run(runId);
      if (
        run?.status !== "paused" ||
        !this.options.authorize(run, null) ||
        !history.armSingle(runId)
      )
        return false;
      if (tx.resume(runId, this.options.now(), this.options.maxRuns ?? 3)) return true;
      history.disarm(runId);
      return false;
    });
  }

  resume(runId: string): boolean {
    return this.runs.write((tx) => {
      const run = this.runs.run(runId);
      if (run?.status !== "paused" || !this.options.authorize(run, null)) return false;
      if (!tx.resume(runId, this.options.now(), this.options.maxRuns ?? 3)) return false;
      historyFor(this.runs)?.disarm(runId);
      this.options.reconcileEffects?.(runId);
      return true;
    });
  }

  cancel(runId: string): boolean {
    if (
      !this.runs.write((tx) => {
        if (!tx.cancel(runId, this.options.now())) return false;
        const run = this.runs.run(runId);
        historyFor(this.runs)?.disarm(runId);
        if (run) historyFor(this.runs)?.finished(run);
        return true;
      })
    )
      return false;
    // Сигнал может синхронно вызвать обработчик. Посылаем его после COMMIT.
    if (!this.runs.inTransaction) this.runs.signals.cancel(runId);
    else {
      const afterCommit = () => {
        try {
          if (this.runs.inTransaction) {
            setTimeout(afterCommit, 10).unref();
            return;
          }
          if (this.runs.run(runId)?.status === "cancelled") this.runs.signals.cancel(runId);
        } catch {
          /* The connection has already been closed. */
        }
      };
      queueMicrotask(afterCommit);
    }
    return true;
  }

  wake(ref: StepRef): boolean {
    if (this.runs.storageBlocked) return false;
    return this.runs.write((tx) => {
      const wait = this.runs.wait(ref.runId, ref.stepId);
      const now = this.options.now();
      if (
        !wait ||
        !Number.isSafeInteger(now) ||
        wait.generation !== ref.generation ||
        (wait.wakeAt !== null && wait.wakeAt > now)
      )
        return false;
      const run = this.runs.run(ref.runId);
      const step = this.runs.step(ref.runId, ref.stepId);
      if (
        !run ||
        run.status === "paused" ||
        step?.status !== "waiting" ||
        !step.continuation ||
        !validContinuation(step.continuation, false) ||
        !this.options.authorize(run, step)
      )
        return false;
      tx.wake(wait, now);
      return true;
    });
  }

  private current(lease: Lease, now: number, finishing = false): StepState | null {
    if (!Number.isSafeInteger(now)) return null;
    const step = this.runs.step(lease.runId, lease.stepId);
    if (
      step?.status !== "running" ||
      step.worker !== lease.worker ||
      step.generation !== lease.generation ||
      step.expiresAt === null ||
      step.expiresAt <= now
    )
      return null;
    const run = this.runs.run(step.runId);
    if (
      !run ||
      (run.status !== "running" &&
        !((finishing || historyFor(this.runs)?.single(run.runId)) && run.status === "paused"))
    )
      return null;
    return this.options.authorize(run, step) ? step : null;
  }

  /** Повторная проверка прямо в транзакции журнала квитанций. */
  isCurrent(lease: Lease): boolean {
    return (
      !this.runs.storageBlocked &&
      this.runs.write(() => this.current(lease, this.options.now()) !== null)
    );
  }

  /** До обращения к адаптеру. Нельзя отправлять из ещё не зафиксированной транзакции. */
  beginEffect(lease: Lease, effectKey: string): boolean {
    if (!effectKey || this.runs.storageBlocked || this.runs.inTransaction) return false;
    return this.runs.write((tx) => {
      const step = this.current(lease, this.options.now());
      if (!step || step.effectKey !== null) return false;
      tx.markEffect(step, effectKey);
      return true;
    });
  }

  /** Только для сервиса сверки после получения квитанции или решения владельца. */
  resolveUncertain(ref: StepRef, effectKey: string, outcome: CompletedStep): boolean {
    return this.runs.write((tx) => {
      const run = this.runs.run(ref.runId);
      const step = this.runs.step(ref.runId, ref.stepId);
      if (
        !run ||
        run.finishedAt !== null ||
        run.status === "paused" ||
        step?.status !== "uncertain" ||
        step.generation !== ref.generation ||
        step.effectKey !== effectKey ||
        !this.options.authorize(run, step)
      )
        return false;
      const now = this.options.now();
      tx.finish(step, outcome, now);
      const updated = this.runs.run(step.runId);
      if (updated) historyFor(this.runs)?.committed(updated, step, outcome, now, 0);
      return true;
    });
  }

  renew(lease: Lease): number | null {
    return this.runs.write((tx) => {
      const now = this.options.now();
      const step = this.current(lease, now);
      return step && Number.isSafeInteger(now + this.leaseMs)
        ? tx.extend(step, now + this.leaseMs)
        : null;
    });
  }

  /** settledEffect передаёт адаптер после фиксации квитанции конкретного вызова. */
  checkpoint(lease: Lease, continuation: Continuation, settledEffect?: string): boolean {
    return this.runs.write((tx) => {
      const step = this.current(lease, this.options.now(), true);
      if (!step || (settledEffect !== undefined && settledEffect !== step.effectKey)) return false;
      const key = settledEffect === undefined ? step.effectKey : null;
      if (!validContinuation(continuation, key !== null)) return false;
      tx.checkpoint(step, continuation, key);
      return true;
    });
  }

  commitStep(lease: Lease, outcome: Outcome): boolean {
    const accepted = this.runs.write((tx) => {
      const now = this.options.now();
      const step = this.current(lease, now, true);
      if (!step) return false;
      if (outcome.status === "waiting") {
        if (
          step.effectKey !== null ||
          (outcome.reason === "retry" && step.attempt >= 3) ||
          !validContinuation(outcome.continuation, false) ||
          (outcome.wakeAt !== undefined && !Number.isSafeInteger(outcome.wakeAt))
        )
          return false;
        tx.suspend(step, outcome, now);
      } else if (outcome.status === "uncertain") {
        if (step.effectKey === null) return false;
        tx.uncertain(step, now);
      } else tx.finish(step, outcome, now);
      const history = historyFor(this.runs);
      history?.disarm(step.runId);
      const run = history && this.runs.run(step.runId);
      if (run)
        history.committed(
          run,
          step,
          outcome,
          now,
          Math.max(0, now - lease.expiresAt + this.leaseMs),
        );
      return true;
    });
    if (accepted) this.runs.signals.release(lease);
    return accepted;
  }

  recover(now: number): Recovery {
    if (!Number.isSafeInteger(now)) throw new LunaError("Некорректное время восстановления");
    const { rows, requeued, uncertain } = this.runs.write((tx) => {
      const rows = tx.expire(now);
      for (const ref of rows) historyFor(this.runs)?.disarm(ref.runId);
      const pending = rows.filter((r) => r.status === "uncertain");
      const requeued = rows.length - pending.length;
      if (!this.options.reconcileEffects) return { rows, requeued, uncertain: pending.length };
      for (const runId of new Set(pending.map((r) => r.runId)))
        this.options.reconcileEffects(runId);
      const uncertain = pending.filter(
        (r) => this.runs.step(r.runId, r.stepId)?.status === "uncertain",
      ).length;
      return { rows, requeued, uncertain };
    });
    for (const ref of rows) this.runs.signals.release(ref)?.abort();
    return { requeued, uncertain };
  }
}
