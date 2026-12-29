import {
  type AutomationRunSpec,
  AutomationStoreError,
  type EventLog,
  sourceEntry,
} from "@luna/core";
import {
  type AutomationItem,
  type AutomationValue,
  type AutomationVersion,
  parseAcceptedItem,
} from "@luna/protocol";
import type { ServerState } from "../app.ts";
import { fileSelection, version as fileVersion } from "../events/files-workspace.ts";
import { verifyObservation } from "../events/observe.ts";
import type { AIDispatch } from "./ai-dispatch.ts";
import { matchesVersion } from "./file-version.ts";
import { fingerprint } from "./model-cache.ts";
import { sourcePolicy, watched } from "./observe.ts";
import { automationSource, observationRule } from "./sources.ts";

export type PreviewSource = { source: string; ref: string; version: string };
export interface DebugAccess extends Omit<AutomationRunSpec, "runId" | "trigger"> {
  content: AutomationVersion;
  active: () => boolean;
  now: () => number;
  /** Server-supplied resolver. It must recheck the selected source and object. */
  read?: (source: string, ref: string, version: string) => Promise<AutomationItem>;
  model?: Pick<AIDispatch, "run">;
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
  save(
    ctx: DebugAccess,
    node: string,
    value: AutomationValue,
    runId: string,
    origin?: PreviewSource,
  ) {
    const { sessionId, automationId, grantId, grantRevision, version } = ctx;
    this.log
      .automationHistory()
      .pin(
        { sessionId, automationId, grantId, grantRevision, version, runId },
        this.key(ctx, node),
        { schema: binding(ctx), origin: origin ?? null, value },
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
    const origin = "origin" in sample ? sample.origin : null;
    if (!origin) return { value: sample.value };
    if (
      typeof origin !== "object" ||
      !("source" in origin) ||
      typeof origin.source !== "string" ||
      !("ref" in origin) ||
      typeof origin.ref !== "string" ||
      !("version" in origin) ||
      typeof origin.version !== "string"
    )
      throw new AutomationStoreError(409, "stale_sample");
    return {
      value: sample.value,
      origin: { source: origin.source, ref: origin.ref, version: origin.version },
    };
  }
}

/** A closed observation lives in the inbox until drain, then only in its original trigger step. */
export async function readPreview(
  state: ServerState,
  ctx: DebugAccess,
  source: string,
  id: string,
  version: string,
) {
  const { sessionId, automationId, grantId, grantRevision } = ctx;
  const { log } = state;
  const info = log.info(sessionId);
  const node = ctx.content.graph.nodes.find((n) => n.nodeId === source);
  const deny = (): never => {
    throw new AutomationStoreError(422, "read_denied");
  };
  if (!info || !node || !watched.has(node.type)) return deny();
  const check = () => {
    if (!ctx.active() || state.reviewing.has(info.workdir)) deny();
    const grant = log.automations().grant(sessionId, automationId, ctx.version);
    const { permission } = sourcePolicy(node, state);
    if (
      grant?.ownerId !== "local" ||
      grant.id !== grantId ||
      grant.revision !== grantRevision ||
      !grant.permissions.some(
        (p) =>
          p.kind === permission.kind &&
          "resource" in p &&
          "resource" in permission &&
          p.resource === permission.resource,
      )
    )
      deny();
  };
  check();
  const ref = automationSource(log, sessionId, automationId, source);
  if (ref.version !== ctx.version || ref.grantId !== grantId || ref.grantRevision !== grantRevision)
    return deny();
  const rule = observationRule(log, ref);
  const row = log.automationStore((db) =>
    db
      .query<
        { payload: string },
        [string, string, number, string, number, string, string, string, number]
      >(`
    SELECT CASE b.state WHEN 'ready' THEN i.payload ELSE json_extract(s.body,'$.input') END payload
    FROM automation_inbox_batches b
    JOIN automation_inbox i ON i.batchId=b.batchId AND i.sessionId=b.sessionId
      AND i.automationId=b.automationId AND i.version=b.version
    LEFT JOIN automation_runs r ON r.runId=b.batchId AND r.sessionId=b.sessionId
      AND r.automationId=b.automationId AND r.version=b.version
    LEFT JOIN automation_steps s ON s.runId=r.runId AND s.stepId=i.itemId
    WHERE b.sessionId=?1 AND b.automationId=?2 AND b.version=?3
      AND json_extract(b.ref,'$.grantId')=?4 AND json_extract(b.ref,'$.grantRevision')=?5
      AND i.itemId=?6 AND json_extract(b.ref,'$.trigger.nodeId')=?7
      AND json_extract(b.ref,'$.fingerprint')=?8 AND json_extract(b.ref,'$.generation')=?9
      AND (b.state='ready' OR (b.state='drained' AND r.finishedAt IS NULL
        AND r.grantId=?4 AND r.grantRevision=?5 AND json_extract(r.trigger,'$.nodeId')=?7
        AND json_extract(s.body,'$.nodeId')=?7))
    ORDER BY b.acceptedAt DESC LIMIT 1`)
      .get(
        sessionId,
        automationId,
        ctx.version,
        grantId,
        grantRevision,
        id,
        source,
        ref.fingerprint,
        ref.generation,
      ),
  );
  if (!row?.payload) return deny();
  const item = parseAcceptedItem(JSON.parse(row.payload));
  if (
    item.id !== id ||
    String(item.version) !== version ||
    item.sourceId !== source ||
    item.type !== node.type
  )
    return deny();
  const path = item.fields.path;
  return state.runtimes.withModelRuntime(info, async (runtime) => {
    const verify = () => {
      check();
      verifyObservation(state, info, runtime, rule, {
        cursor: "",
        items: [{ id, label: "", ...(typeof path === "string" ? { path } : {}) }],
      });
    };
    verify();
    if (rule.source.type === "file") {
      if (typeof path !== "string" || item.fields.removed || item.fields.detached) return deny();
      const selection = await fileSelection(info.workdir, rule.source);
      if (!selection.includes(path)) return deny();
      const entry = await sourceEntry(selection.workspace, path);
      if (!entry.info.isFile() || !matchesVersion(fileVersion(path, entry.info), version))
        return deny();
      verify();
    }
    return item;
  });
}
