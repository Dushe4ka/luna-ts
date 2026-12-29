import { nextSchedule, type ScheduleRule } from "@luna/protocol";

export type AutomationWindow =
  | { kind: "batch" }
  | { kind: "count"; n: number }
  | { kind: "interval"; ms: number; anchor: number }
  | { kind: "quiet"; ms: number }
  | { kind: "calendar"; rule: ScheduleRule; zone: string };
export interface AutomationGroupRef {
  automationId: string;
  version: number;
  nodeId: string;
  scope: string;
  recipient: string;
  key: string;
  runId: string;
  policy: AutomationWindow;
  strict?: boolean;
}

export function automationGroupKey(g: AutomationGroupRef) {
  return JSON.stringify([
    g.automationId,
    g.version,
    g.nodeId,
    g.scope,
    g.recipient,
    g.key,
    g.policy.kind === "batch" ? g.runId : null,
  ]);
}

export function collectionDue(policy: AutomationWindow, now: number) {
  if (!Number.isSafeInteger(now)) throw new Error("invalid_time");
  switch (policy.kind) {
    case "batch":
      return null;
    case "count":
      if (!Number.isSafeInteger(policy.n) || policy.n < 1) throw new Error("invalid_count");
      return null;
    case "calendar":
      return nextSchedule(policy.rule, policy.zone, now);
    case "quiet":
    case "interval": {
      if (!Number.isSafeInteger(policy.ms) || policy.ms < 1) throw new Error("invalid_interval");
      const due =
        policy.kind === "quiet"
          ? now + policy.ms
          : policy.anchor + (Math.floor((now - policy.anchor) / policy.ms) + 1) * policy.ms;
      if (!Number.isSafeInteger(due) || due <= now) throw new Error("invalid_time");
      return due;
    }
  }
}
