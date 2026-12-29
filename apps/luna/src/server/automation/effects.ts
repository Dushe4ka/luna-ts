import { createHash } from "node:crypto";
import {
  AutomationEffects,
  type AutomationLease,
  type EffectDecision,
  type EffectReceipt,
  type EventLog,
} from "@luna/core";

export interface AutomationAction {
  sessionId: string;
  automationId: string;
  version: number;
  runId: string;
  itemId: string;
  stepId: string;
  continuation: string;
  recipient: string;
  payload: string;
}

interface DeliveryActions {
  /** Revalidate grant, destination binding and lease before and after submission. */
  current(action: AutomationAction): boolean;
  send(action: AutomationAction): Promise<"confirmed" | "rejected" | "unknown">;
}

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
export function automationEffectKey(a: AutomationAction) {
  return digest(
    JSON.stringify([
      a.sessionId,
      a.automationId,
      a.version,
      a.runId,
      a.itemId,
      a.stepId,
      a.continuation,
      a.recipient,
    ]),
  );
}

export class AutomationDelivery {
  constructor(
    private readonly store: AutomationEffects,
    private readonly actions: DeliveryActions,
  ) {}
  async submit(action: AutomationAction): Promise<EffectReceipt> {
    const finish = await this.dispatch(action);
    return finish();
  }
  /** Для шага вызывающий фиксирует результат в транзакции завершения шага. */
  async dispatch(action: AutomationAction, lease?: AutomationLease) {
    const key = automationEffectKey(action);
    const { receipt, fresh } = this.store.begin(
      key,
      action.sessionId,
      digest(action.payload),
      () => this.actions.current(action),
      lease,
    );
    if (!fresh) return () => receipt;
    let state: "confirmed" | "rejected" | "unknown" = "unknown";
    try {
      state = await this.actions.send(action);
    } catch {
      // A transport interruption after submission is ambiguous. Do not resend on recovery.
    }
    return (): EffectReceipt => {
      try {
        if (!this.actions.current(action)) state = "unknown";
      } catch {
        state = "unknown";
      }
      this.store.finish(receipt, state);
      return this.store.read(key) ?? { ...receipt, state: "unknown" };
    };
  }
  reconcile(action: AutomationAction) {
    if (!this.actions.current(action)) throw new Error("revoked");
    return this.store.read(automationEffectKey(action));
  }
  resolveUnknown(receipt: EffectReceipt, decision: EffectDecision, sessionId: string) {
    return this.store.resolve(receipt, sessionId, decision);
  }
}

/** Вызывать в одной транзакции с закрытием шага. Ключ берём только из журнала запуска. */
export function resolveUnknownEffect(
  log: EventLog,
  key: string,
  sessionId: string,
  decision: "verified" | "abandon",
) {
  return log.automationStore((db) => {
    const effects = new AutomationEffects(db);
    const receipt = effects.read(key);
    return !!receipt && effects.resolve(receipt, sessionId, decision);
  });
}
