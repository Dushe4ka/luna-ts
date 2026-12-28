import { type AutomationRunSpec, AutomationStoreError, type EventLog } from "@luna/core";
import type { AutomationItem, AutomationValue, AutomationVersion } from "@luna/protocol";
import type { RunContext } from "./model.ts";
import { fingerprint } from "./model-cache.ts";

export interface DebugAccess extends Omit<AutomationRunSpec, "runId" | "trigger"> {
  content: AutomationVersion;
  active: () => boolean;
  now: () => number;
  /** Server-supplied resolver. It must recheck the selected source and object. */
  read?: (source: string, ref: string, version: string) => Promise<AutomationItem>;
  model?: (nodeId: string, name: string) => RunContext;
}
export function binding(ctx: DebugAccess) {
  const { sessionId, automationId, version, grantId, grantRevision, content } = ctx;
  return fingerprint(sessionId, automationId, version, grantId, grantRevision, content);
}
export function requireCurrent(ctx: DebugAccess, digest: string) {
  if (!ctx.active() || binding(ctx) !== digest) throw new AutomationStoreError(409, "changed");
}
export class Fixtures {
  constructor(private log: EventLog) {}
  private key(ctx: DebugAccess, node: string) {
    return fingerprint(ctx.grantId, node);
  }
  save(ctx: DebugAccess, node: string, value: AutomationValue, runId: string) {
    const { sessionId, automationId, grantId, grantRevision, version } = ctx;
    this.log
      .automationHistory()
      .pin(
        { sessionId, automationId, grantId, grantRevision, version, runId },
        this.key(ctx, node),
        { schema: binding(ctx), value },
        ctx.now(),
      );
  }
  remove(ctx: DebugAccess, node: string) {
    this.log.automationHistory().unpin(ctx, this.key(ctx, node));
  }
  read(ctx: DebugAccess, node: string) {
    const sample = this.log.automationHistory().sample(
      {
        sessionId: ctx.sessionId,
        automationId: ctx.automationId,
        authorize: (s) =>
          ctx.active() &&
          s.version === ctx.version &&
          s.grantId === ctx.grantId &&
          s.grantRevision === ctx.grantRevision,
      },
      this.key(ctx, node),
    );
    if (
      !sample ||
      typeof sample !== "object" ||
      !("schema" in sample) ||
      sample.schema !== binding(ctx) ||
      !("value" in sample) ||
      sample.value === undefined
    )
      throw new AutomationStoreError(409, "stale_sample");
    return sample.value;
  }
}
