import type { AutomationRuns, AutomationWaits } from "@luna/core";
import { type AutomationSettings, nextInterval, nextSchedule, ScheduleRule } from "@luna/protocol";

type StoredWake = NonNullable<ReturnType<AutomationWaits["due"]>>;
type WakePlan = NonNullable<StoredWake["plan"]>;
export type Wake = StoredWake["wake"];

const BATCH = 50;
const SECOND = 1000;

export interface WakeSchedule extends Pick<AutomationSettings, "miss" | "zone"> {
  id: string;
  rule: Exclude<ScheduleRule, { type: "event" }> | { type: "delay" | "interval"; seconds: number };
  queueLimit?: number;
  localDelivery?: boolean;
}

/** Служба принимает сроки в общей транзакции. Запуск внешней работы — только после commit. */
export interface PlannerAutomation {
  clock: Pick<AutomationClock, "nextWake" | "dispatchDue">;
  accept: (batch: readonly Wake[]) => undefined;
  active?: () => number;
}

/** Действующие аренды шагов уже хранятся у исполнителя, включая продление и новое поколение. */
export interface StepLeases {
  steps?: Pick<AutomationRuns, "due">;
  nextExpiry(): number | null;
  recover(now: number): void;
}

function following(rule: NonNullable<WakePlan["rule"]>, zone: string, at: number, after: number) {
  return rule.type === "interval"
    ? nextInterval(at, rule.seconds, after)
    : nextSchedule(rule, zone, after);
}

/** Часы не создают собственный таймер. После изменения очереди служба вызывает Planner.arm. */
export class AutomationClock {
  constructor(
    private readonly waits: AutomationWaits,
    private readonly leases?: StepLeases,
  ) {}

  schedule(input: WakeSchedule, confirmedAt: number): number {
    const { id, rule, zone = "UTC", miss = "once", queueLimit = BATCH } = input;
    if (!Number.isSafeInteger(queueLimit) || queueLimit < 1)
      throw new Error("Укажите положительный предел очереди.");
    const plan: WakePlan = {
      rule: null,
      zone,
      miss,
      queueLimit,
      ...(input.localDelivery ? { localDelivery: true } : {}),
    };
    let at: number;
    if (rule.type === "interval" || rule.type === "delay") {
      at = nextInterval(confirmedAt, rule.seconds);
      if (rule.type === "interval") plan.rule = { type: "interval", seconds: rule.seconds };
    } else {
      const calendar = ScheduleRule.parse(rule);
      if (calendar.type === "event") throw new Error("Для события нужен наблюдатель.");
      at = nextSchedule(calendar, zone, confirmedAt);
      if (calendar.type !== "once") plan.rule = calendar;
    }
    this.waits.enqueue({ id, kind: "schedule", at }, plan);
    return at;
  }

  private nextStep(free: number) {
    return free > 0
      ? (this.leases?.steps?.due(Number.MAX_SAFE_INTEGER, 1)[0]?.wakeAt ?? Infinity)
      : Infinity;
  }

  nextWake(now: number, free = 1): number | null {
    const at = Math.min(
      this.waits.nextAt(free > 0) ?? Infinity,
      this.leases?.nextExpiry() ?? Infinity,
      this.nextStep(free),
    );
    return Number.isFinite(at) ? Math.max(now, at) : null;
  }

  dispatchDue(
    now: number,
    free: number,
    accept?: PlannerAutomation["accept"],
    missedThrough = now - SECOND,
  ): Wake[] {
    // recover самостоятельно фиксирует состояние и лишь затем отменяет прежнего исполнителя.
    if (this.leases && (this.leases.nextExpiry() ?? Infinity) <= now) this.leases.recover(now);
    const at = this.waits.nextAt(free > 0);
    if ((at === null || at > now) && this.nextStep(free) > now) return [];
    return this.waits.write(() => {
      const batch: Wake[] = [];
      const steps = free > 0 ? this.leases?.steps?.due(now, Math.min(free, BATCH)) : [];
      for (const { reason, wakeAt, stepId, runId, generation } of steps ?? []) {
        batch.push({
          kind: reason === "retry" ? "retry" : "wait",
          at: wakeAt ?? now,
          id: JSON.stringify({ runId, stepId, generation }),
        });
        free--;
      }
      for (let i = batch.length; i < BATCH; i++) {
        const row = this.waits.due(now, free > 0, now - SECOND);
        if (!row) break;
        const { wake, plan } = row;
        const interrupted =
          row.through === null ? missedThrough : Math.max(missedThrough, row.through - SECOND);
        const skip = plan?.miss === "skip" && wake.at <= interrupted;
        if (!plan?.rule) {
          this.waits.cancel(wake.id, wake.kind);
        } else {
          // Для очереди граница сна и остаток лимита переживают выдачу порциями и перезапуск.
          // Когда лимит исчерпан, перескакиваем через весь остаток за один расчёт.
          const through = plan.miss === "queue" ? (row.through ?? now) : now;
          const left = (row.remaining ?? plan.queueLimit) - 1;
          const after = skip
            ? Math.min(interrupted, now)
            : plan.miss === "queue" && left > 0
              ? wake.at
              : through;
          const next = following(plan.rule, plan.zone, wake.at, after);
          const pending = next <= through;
          this.waits.advance(wake.id, next, pending ? through : null, pending ? left : null);
        }
        if (skip) continue;
        batch.push(wake);
        if (!plan?.localDelivery && wake.kind !== "lease" && wake.kind !== "delivery") free--;
      }
      if (batch.length) accept?.(batch);
      return batch;
    });
  }
}
