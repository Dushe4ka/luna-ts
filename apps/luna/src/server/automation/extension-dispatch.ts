import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  AutomationEffects,
  type AutomationLease,
  AutomationStoreError,
  newToolState,
  Policy,
  Rules,
  Session,
  type SessionInfo,
  userConfigDir,
} from "@luna/core";
import type {
  AutomationItem,
  AutomationNode,
  AutomationPermission,
  AutomationValue,
  AutomationVersion,
} from "@luna/protocol";
import { mcpRevision } from "../../extensions/mcp.ts";
import { readBinding } from "../../profiles/binding.ts";
import type { ServerState } from "../app.ts";
import type { AccessContext, EffectRequest } from "./access.ts";
import type { AIDispatch } from "./ai-dispatch.ts";
import { initMethodCache, resolveAction, sourceKey } from "./catalog.ts";
import type { Decision, Ticket } from "./continuations.ts";
import { AutomationReviews, type Grant } from "./review.ts";
import { callBound, withExtension } from "./tools.ts";

export const isExtension = (type: string) => /^action\.[a-f0-9]{64}$/.test(type);
type Work = Pick<AutomationLease, "run" | "step">;
type Approval = { ticket: Ticket; decision: Decision; wake: () => boolean };
type Result = { ticket: Ticket; value?: never } | { value: AutomationValue; ticket?: never };
function unavailable(): never {
  throw new AutomationStoreError(422, "extension_unavailable");
}

function skillNode(node: AutomationNode, body: string): AutomationNode {
  const { prompt = "", ...options } = node.config;
  if (
    typeof prompt !== "string" ||
    Object.keys(options).some((k) => !["limits", "maxTokens", "maxSteps", "timeoutMs"].includes(k))
  )
    unavailable();
  return {
    ...node,
    type: "agent",
    config: { ...options, prompt: [body, prompt].join("\n").trim() },
  };
}

export class ExtensionUncertain extends AutomationStoreError {
  constructor() {
    super(409, "extension_uncertain");
  }
}

export class ExtensionDispatch {
  private readonly effects: AutomationEffects;
  constructor(
    private state: ServerState,
    private db: Database,
    private ai: AIDispatch,
  ) {
    initMethodCache(db);
    this.effects = new AutomationEffects(db);
    db.run(`CREATE TABLE IF NOT EXISTS automation_extension_reviews(
 operation TEXT PRIMARY KEY, review TEXT UNIQUE REFERENCES automation_reviews(review_id) ON DELETE CASCADE, digest TEXT NOT NULL,params TEXT NOT NULL)`);
  }
  check(node: AutomationNode) {
    if (!isExtension(node.type) || node.version !== 1) unavailable();
  }
  permissions(
    info: SessionInfo,
    node: AutomationNode,
    version: AutomationVersion,
  ): AutomationPermission[] {
    this.check(node);
    const { source, card } = resolveAction(this.state, info.id, node.type);
    const profileId = readBinding(info.meta)?.record.ref.id ?? "main";
    if (version.settings.profileId !== undefined && version.settings.profileId !== profileId)
      unavailable();
    const bound: AutomationPermission = { kind: "tool", resource: node.type };
    if (source.kind === "skill")
      return [...this.ai.permissions(info, skillNode(node, "Навык"), version), bound];
    const { args = {} } = node.config;
    if (
      !card.binding ||
      Object.keys(node.config).some((k) => k !== "args") ||
      !args ||
      typeof args !== "object" ||
      Array.isArray(args)
    )
      unavailable();
    return [
      bound,
      { kind: "connection", resource: sourceKey(source) },
      { kind: "profile", resource: profileId },
    ];
  }

  async run(
    work: Work,
    node: AutomationNode,
    inputs: AutomationItem["fields"],
    version: AutomationVersion,
    signal: AbortSignal,
    current: () => boolean,
    approval?: Approval,
  ): Promise<Result> {
    const { run, step } = work;
    const { state, db } = this;
    const { sessionId, automationId } = run;
    const info = state.log.info(sessionId);
    if (
      !info ||
      step.runId !== run.runId ||
      step.nodeId !== node.nodeId ||
      !current() ||
      signal.aborted
    )
      unavailable();
    const { source, card } = resolveAction(state, sessionId, node.type);
    const required = this.permissions(info, node, version);
    const grant = state.log.automations().grant(sessionId, automationId, run.version);
    if (
      grant?.ownerId !== "local" ||
      grant.id !== run.grantId ||
      grant.revision !== run.grantRevision ||
      grant.projectId !== createHash("sha256").update(info.workdir).digest("hex") ||
      !required.every((p) =>
        grant.permissions.some(
          (g) =>
            p.kind === g.kind &&
            p.kind !== "notify" &&
            g.kind !== "notify" &&
            p.resource === g.resource,
        ),
      )
    )
      unavailable();
    const active = () => {
      if (
        signal.aborted ||
        !current() ||
        state.reviewing.has(info.workdir) ||
        state.runtimes.deleting.has(sessionId)
      )
        return false;
      const live = state.log.automations().grant(sessionId, automationId, run.version);
      return !!live && mcpRevision(live) === mcpRevision(grant);
    };
    if (!active()) unavailable();
    if (source.kind === "skill") {
      return withExtension(state, source, signal, async (handle) => {
        const agent = skillNode(node, await handle.skill());
        const ready = () => active() && handle.active();
        if (!ready()) unavailable();
        const result = await this.ai.run(work, agent, inputs, version, signal, ready, approval);
        if (!ready()) unavailable();
        return result.ticket ? { ticket: result.ticket } : { value: result.value };
      });
    }
    const { binding } = card;
    if (!binding) unavailable();
    const args = { ...(node.config.args as AutomationItem["fields"] | undefined), ...inputs };
    const loadRules = () =>
      Rules.load([
        join(userConfigDir(state.env), "config.toml"),
        join(info.workdir, ".luna", "permissions.toml"),
      ]);
    const permitted = () => loadRules().match(binding.name, args) !== "deny";
    if (!permitted()) unavailable();
    const params = mcpRevision({ args, item: step.input.id, binding });
    const operationId = mcpRevision({
      run: run.runId,
      step: step.stepId,
      node: node.nodeId,
      type: node.type,
      grant: grant.id,
    });
    const actor = {
      ownerId: grant.ownerId,
      projectId: grant.projectId,
      sessionId,
      source: "desktop" as const,
    };
    const scope = { origin: "local" as const, profileId: source.profile };
    const ctx: AccessContext = {
      grant,
      scope,
      current: { ...grant, ...scope },
      environment: state.environment,
      policy: () => ({
        admin: active() ? "allow" : "deny",
        project: permitted() ? "allow" : "deny",
        owner: "allow",
        node: "allow",
        profile: "allow",
        tool: "ask",
      }),
    };
    const effect = (digest: string): EffectRequest => ({
      operationId,
      nodeId: node.nodeId,
      digest,
      permission: { kind: "tool", resource: node.type },
      review: "protected",
    });
    const saved = () =>
      db
        .query<
          Grant & { digest: string; status: string; params: string },
          [string]
        >(`SELECT r.review_id reviewId,r.grant_id grantId,r.expires_at expiresAt,r.revision,r.status,e.digest,e.params
 FROM automation_extension_reviews e JOIN automation_reviews r ON r.review_id=e.review WHERE e.operation=?`)
        .get(operationId);
    const reviews = new AutomationReviews(db, (id) => {
      const row = saved();
      return row?.reviewId === id && active() ? { ctx, effect: effect(row.digest) } : null;
    });
    const previous = saved();
    if (previous && previous.params !== params) unavailable();
    if (approval) {
      return state.log.transaction(() => {
        const { ticket, decision, wake } = approval;
        if (decision === "approve") reviews.approve(ticket, actor);
        else reviews.reject(ticket, actor);
        if (!wake()) unavailable();
        return { ticket };
      });
    }
    if (previous?.status === "consumed") throw new ExtensionUncertain();
    if (previous && (previous.status !== "approved" || previous.expiresAt <= Date.now()))
      unavailable();
    if (this.effects.read(operationId)) throw new ExtensionUncertain();
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(60000)]);
    return withExtension(
      state,
      source,
      timeout,
      async ({ connect, agent, workspace, active: connected }) => {
        const session = Session.open(state.log, sessionId);
        const ready = () => active() && connected();
        let receipt: ReturnType<AutomationEffects["read"]> = null;
        const outcome = await callBound(binding, args, {
          context: {
            sessionId,
            session,
            workspace,
            agent,
            signal: timeout,
            state: newToolState(),
            emit: () => {},
            callId: step.stepId,
            runId: run.runId,
            sandbox: {
              async run() {
                throw Error("shell_disabled");
              },
              async close() {},
            },
          },
          current: () => (ready() ? source : undefined),
          connect: async () => {
            const tools = await connect();
            const rules = loadRules();
            const sessionState =
              state.runtimes.peek(sessionId)?.state ??
              state.runtimes.store.load(sessionId, info.workdir);
            const policy = new Policy({ workspace, rules, planMode: sessionState.plan });
            return tools.filter(
              (t) => t.name === binding.name && policy.check(t, args).action !== "deny",
            );
          },
          authorize: () => active() && permitted(),
          consumeApproval: (digest) => {
            if (!previous || previous.digest !== digest) return false;
            const started = this.effects.begin(
              operationId,
              sessionId,
              digest,
              () => reviews.consume(previous, ctx, effect(digest)) === "allow",
            );
            if (!started.fresh) return false;
            receipt = started.receipt;
            return true;
          },
        });
        if (receipt) {
          const success = outcome.status === "succeeded" && ready();
          if (!this.effects.finish(receipt, success ? "confirmed" : "unknown") || !success)
            throw new ExtensionUncertain();
        }
        if (!ready()) unavailable();
        if (outcome.status === "succeeded") return { value: outcome.value };
        if (outcome.status !== "approval" || previous) unavailable();
        return state.log.transaction(() => {
          const ticket = reviews.issue(ctx, effect(outcome.digest), actor, Date.now() + 900000);
          db.query(
            "INSERT INTO automation_extension_reviews(operation,review,digest,params) VALUES(?,?,?,?)",
          ).run(operationId, ticket.reviewId, outcome.digest, params);
          return { ticket };
        });
      },
    );
  }
}
