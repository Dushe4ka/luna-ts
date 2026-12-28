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
import {
  type AutomationItem,
  type AutomationNode,
  type AutomationPermission,
  AutomationValue,
  type AutomationVersion,
} from "@luna/protocol";
import { mcpRevision } from "../../extensions/mcp.ts";
import { resolvePluginPolicy } from "../../plugins/policy.ts";
import { readBinding } from "../../profiles/binding.ts";
import type { ServerState } from "../app.ts";
import { sensitiveEventText } from "../events/sensitive.ts";
import { fetchPublic, sourceUrl } from "../events/web-http.ts";
import { pluginCatalogContext } from "../plugins.ts";
import type { AccessContext, EffectRequest } from "./access.ts";
import { actionSources, catalog, refreshActions, resolveAction, sourceKey } from "./catalog.ts";
import type { ResourceRef } from "./connections.ts";
import type { Decision, Ticket } from "./continuations.ts";
import type { Connection } from "./environment.ts";
import { classifyFailure, type Failure } from "./failures.ts";
import { fingerprint } from "./model-cache.ts";
import { AutomationReviews, type Grant } from "./review.ts";
import { invokeService } from "./services.ts";
import { callBound, withExtension } from "./tools.ts";

export const serviceTypes = new Set(["request", "email", "calendar"]);
type Approval = { ticket: Ticket; decision: Decision; wake: () => boolean };
type Result = { value: AutomationValue; ticket?: never } | { ticket: Ticket; value?: never };
type Transport = (url: string, init: RequestInit) => Promise<Response>;
export class ServiceReadFailure extends Error {
  constructor(readonly failure: Failure) {
    super(failure.code);
  }
}
export class ServiceUncertain extends Error {
  constructor() {
    super("service_uncertain");
  }
}
function invalid(): never {
  throw new AutomationStoreError(422, "service_unavailable");
}
function object(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}
function parse(node: AutomationNode) {
  const { config: c, type } = node;
  if (node.version !== 1 || !serviceTypes.has(type)) invalid();
  const keys = Object.keys(c);
  if (type !== "request" && keys.length !== 1) invalid();
  if (type === "request") {
    if (
      Object.keys(node.inputs).length ||
      keys.filter((k) => k !== "onError" && k !== "timeoutMs").length !== 1
    )
      invalid();
    if (
      c.onError !== undefined &&
      (typeof c.onError !== "string" ||
        !["smart", "retry", "stop", "skip", "branch", "ask", "ai"].includes(c.onError))
    )
      invalid();
    if (
      c.timeoutMs !== undefined &&
      (typeof c.timeoutMs !== "number" || !Number.isSafeInteger(c.timeoutMs) || c.timeoutMs <= 0)
    )
      invalid();
    if (typeof c.url === "string") return { url: sourceUrl(c.url).href };
    const r: unknown = c.ref;
    if (
      !object(r) ||
      Object.keys(r).length !== 2 ||
      typeof r.id !== "string" ||
      typeof r.revision !== "string"
    )
      invalid();
    return { ref: { id: r.id, revision: r.revision } };
  }
  if (typeof c.action === "string" && /^action\.[a-f0-9]{64}$/.test(c.action))
    return { action: c.action };
  if (!object(c.binding)) invalid();
  return { action: `action.${mcpRevision(c.binding)}` };
}

function checkArgs(schema: Record<string, unknown>, input: AutomationItem["fields"]) {
  const props = schema.properties ?? {};
  if (!object(props) || schema.type !== "object") invalid();
  if (
    Array.isArray(schema.required) &&
    schema.required.some((k) => typeof k !== "string" || !Object.hasOwn(input, k))
  )
    invalid();
  for (const [k, v] of Object.entries(input)) {
    const p = props[k];
    if (!Object.hasOwn(props, k) || !object(p)) invalid();
    const actual = Array.isArray(v) ? "array" : v === null ? "null" : typeof v;
    if (
      p.type !== undefined &&
      p.type !== actual &&
      !(p.type === "integer" && Number.isSafeInteger(v)) &&
      !(Array.isArray(p.type) && p.type.includes(actual))
    )
      invalid();
    if (Array.isArray(p.enum) && !p.enum.includes(v)) invalid();
  }
}

export class ServiceDispatch {
  private readonly effects: AutomationEffects;
  constructor(
    private state: ServerState,
    private db: Database,
    private transport?: Transport,
  ) {
    this.effects = new AutomationEffects(db);
    db.run(`CREATE TABLE IF NOT EXISTS automation_service_reviews(
 operation TEXT PRIMARY KEY, reviewId TEXT UNIQUE REFERENCES automation_reviews(review_id) ON DELETE CASCADE, digest TEXT NOT NULL, params TEXT NOT NULL)`);
  }
  check(node: AutomationNode) {
    parse(node);
  }
  /** Only exact destinations in the installation policy can become private references. */
  private targets(): Connection[] {
    const { env, environment } = this.state;
    const routes = resolvePluginPolicy({ env, offline: false }).targets?.result ?? [];
    return routes
      .map(
        (url): Connection => ({
          id: fingerprint("result", url),
          revision: fingerprint(url, environment.policyFingerprint, environment.profileFingerprint),
          network: "internal",
          purpose: "result",
          url,
        }),
      )
      .filter((c) => environment.allows(c));
  }
  connections(): ResourceRef[] {
    return this.targets().map(({ id, revision }) => ({ id, revision }));
  }
  async refresh(sessionId: string, key: string, signal: AbortSignal) {
    await refreshActions(this.state, sessionId, `action.${key}`, signal);
    return catalog({
      sources: actionSources(this.state, sessionId).filter((s) => sourceKey(s) === key),
    });
  }
  private resolve(info: SessionInfo, node: AutomationNode, version: AutomationVersion) {
    const cfg = parse(node);
    const snapshot = pluginCatalogContext(this.state, info.id);
    if (
      !snapshot ||
      snapshot.info.workdir !== info.workdir ||
      this.state.reviewing.has(info.workdir)
    )
      invalid();
    const profileId = readBinding(snapshot.info.meta)?.record.ref.id ?? "main";
    if (version.settings.profileId !== undefined && version.settings.profileId !== profileId)
      invalid();
    const permissions: AutomationPermission[] = [{ kind: "profile", resource: profileId }];
    if (cfg.action) {
      const { source, card } = resolveAction(this.state, info.id, cfg.action);
      if (!card.binding || !card.parameters || source.kind === "skill") invalid();
      permissions.push(
        { kind: "connection", resource: card.binding.source },
        { kind: "tool", resource: cfg.action },
      );
      return { permissions, profileId, source, binding: card.binding, parameters: card.parameters };
    }
    const connection: Connection | undefined = cfg.url
      ? {
          id: fingerprint("public", cfg.url),
          revision: fingerprint(cfg.url, this.state.environment.policyFingerprint),
          network: "public",
          purpose: "result",
          url: cfg.url,
        }
      : this.targets().find((c) => c.id === cfg.ref?.id && c.revision === cfg.ref.revision);
    if (
      !connection ||
      !this.state.environment.allows(connection) ||
      (snapshot.context.config.offline && connection.network === "public")
    )
      invalid();
    permissions.push(
      { kind: "connection", resource: connection.id },
      { kind: "network", resource: cfg.url ?? connection.revision },
    );
    return { permissions, profileId, connection };
  }
  permissions(info: SessionInfo, node: AutomationNode, version: AutomationVersion) {
    return this.resolve(info, node, version).permissions;
  }
  async run(
    { run, step }: Pick<AutomationLease, "run" | "step">,
    node: AutomationNode,
    inputs: AutomationItem["fields"],
    version: AutomationVersion,
    parent: AbortSignal,
    current: () => boolean,
    approval?: Approval,
  ): Promise<Result> {
    const { sessionId } = run;
    const { state, db } = this;
    const signal = AbortSignal.any([parent, AbortSignal.timeout(60000)]);
    const info = state.log.info(sessionId);
    const load = () => state.log.automations().grant(sessionId, run.automationId, run.version);
    const grant = load();
    if (
      !info ||
      !grant ||
      grant.ownerId !== "local" ||
      grant.projectId !== createHash("sha256").update(info.workdir).digest("hex") ||
      grant.id !== run.grantId ||
      grant.revision !== run.grantRevision ||
      step.nodeId !== node.nodeId ||
      step.runId !== run.runId ||
      !current() ||
      signal.aborted
    )
      invalid();
    const resolved = this.resolve(info, node, version);
    const { connection, permissions, source, binding, profileId, parameters } = resolved;
    if (
      !permissions.every((p) =>
        grant.permissions.some(
          (g) =>
            p.kind === g.kind &&
            g.kind !== "notify" &&
            p.kind !== "notify" &&
            p.resource === g.resource,
        ),
      )
    )
      invalid();
    const live = () => {
      if (signal.aborted || !current()) return false;
      try {
        const latest = load();
        return (
          !!latest &&
          mcpRevision(latest) === mcpRevision(grant) &&
          fingerprint(this.resolve(info, node, version)) === fingerprint(resolved)
        );
      } catch {
        return false;
      }
    };
    if (connection) {
      if (approval || Object.keys(inputs).length) invalid();
      const transport =
        this.transport ??
        (connection.network === "public"
          ? async (url: string, init: RequestInit) =>
              fetchPublic(
                new URL(url),
                new Headers({ accept: "application/json" }),
                init.signal ?? signal,
                (u) => u.href === connection.url && live(),
              )
          : fetch);
      const out = await invokeService(
        { kind: "request", ref: connection },
        {
          environment: state.environment,
          current: () => connection,
          authorized: live,
          signal,
          transport,
        },
      );
      if (!live()) invalid();
      if (out.status === "read_error")
        throw new ServiceReadFailure(
          classifyFailure(out, {
            input: step.input,
            nodeId: step.nodeId,
            attempt: step.attempt,
            safe: true,
          }),
        );
      if (out.status !== "succeeded") invalid();
      return { value: out.value };
    }
    if (!source || !binding || !parameters || sensitiveEventText(JSON.stringify(inputs))) invalid();
    checkArgs(parameters, inputs);
    const loadRules = () =>
      Rules.load([
        join(userConfigDir(state.env), "config.toml"),
        join(info.workdir, ".luna", "permissions.toml"),
      ]);
    const rules = () => loadRules().match(binding.name, inputs);
    if (rules() === "deny") invalid();
    const operationId = fingerprint(
      sessionId,
      run.automationId,
      run.version,
      run.runId,
      step.input.id,
      step.stepId,
      node.nodeId,
      binding.source,
    );
    const params = fingerprint(node.type, binding, inputs);
    const pending = db
      .query<
        Grant & { digest: string; params: string; status: string },
        [string]
      >(`SELECT s.reviewId,s.digest,s.params,r.grant_id grantId,r.revision,r.expires_at expiresAt,r.status
 FROM automation_service_reviews s JOIN automation_reviews r ON r.review_id=s.reviewId WHERE s.operation=?`)
      .get(operationId);
    if (pending && pending.params !== params) invalid();
    const scope = { origin: "local", profileId } as const;
    const actor = { ...grant, source: "desktop" } as const;
    const ctx: AccessContext = {
      grant,
      scope,
      current: { ...scope, ...grant },
      environment: state.environment,
      policy: () => ({
        admin: live() ? "allow" : "deny",
        owner: "allow",
        project: rules() === "deny" ? "deny" : "allow",
        profile: "allow",
        node: "allow",
        tool: "ask",
      }),
    };
    const effect = (digest: string): EffectRequest => ({
      operationId,
      nodeId: node.nodeId,
      digest,
      permission: { kind: "tool", resource: `action.${mcpRevision(binding)}` },
      review: "protected",
    });
    const reviews = new AutomationReviews(db, (id) =>
      pending?.reviewId === id ? { ctx, effect: effect(pending.digest) } : null,
    );
    if (approval) {
      const { decision, ticket, wake } = approval;
      if (!pending || pending.reviewId !== ticket.reviewId || pending.status !== "pending")
        invalid();
      db.transaction(() => {
        if (decision === "approve") {
          reviews.approve(ticket, actor);
        } else if (decision === "reject") reviews.reject(ticket, actor);
        else invalid();
        if (!wake()) invalid();
      }).immediate();
      return { ticket };
    }

    const previous = this.effects.read(operationId);
    if (previous?.state === "submitted" || previous?.state === "unknown")
      throw new ServiceUncertain();
    if (previous || (pending && (pending.status !== "approved" || pending.expiresAt <= Date.now())))
      invalid();
    let receipt: ReturnType<AutomationEffects["read"]> = null;
    try {
      const out = await withExtension(
        state,
        source,
        signal,
        async ({ workspace, agent, connect, active }) =>
          callBound(binding, inputs, {
            context: {
              workspace,
              agent,
              session: Session.open(state.log, sessionId),
              sessionId,
              runId: run.runId,
              callId: operationId,
              signal,
              sandbox: {
                async run() {
                  throw Error("shell_disabled");
                },
                async close() {},
              },
              state: newToolState(),
              emit: () => {},
            },
            current: () => (active() ? source : undefined),
            connect: async () => {
              const tools = await connect();
              const sessionState =
                state.runtimes.peek(sessionId)?.state ??
                state.runtimes.store.load(sessionId, info.workdir);
              const policy = new Policy({
                workspace,
                rules: loadRules(),
                planMode: sessionState.plan,
              });
              return tools.filter(
                (tool) =>
                  tool.name === binding.name && policy.check(tool, inputs).action !== "deny",
              );
            },
            authorize: () => live() && rules() !== "deny",
            consumeApproval: (digest) => {
              if (!pending || pending.digest !== digest) return false;

              const submitted = this.effects.begin(
                operationId,
                sessionId,
                digest,
                () => reviews.consume(pending, ctx, effect(digest)) === "allow",
              );
              if (!submitted.fresh) return false;
              receipt = submitted.receipt;
              return true;
            },
          }),
      );
      if (out.status === "approval" && !pending) {
        const ticket = db
          .transaction(() => {
            const ticket = reviews.issue(ctx, effect(out.digest), actor, Date.now() + 86400000);
            db.run("INSERT INTO automation_service_reviews VALUES(?,?,?,?)", [
              operationId,
              ticket.reviewId,
              out.digest,
              params,
            ]);
            return ticket;
          })
          .immediate();
        return { ticket };
      }
      if (
        out.status !== "succeeded" ||
        !receipt ||
        !live() ||
        sensitiveEventText(JSON.stringify(out.value))
      )
        invalid();
      if (!this.effects.finish(receipt, "confirmed")) throw new ServiceUncertain();
      return { value: AutomationValue.parse(out.value) };
    } catch {
      if (receipt) {
        this.effects.finish(receipt, "unknown");
        throw new ServiceUncertain();
      }
      invalid();
    }
  }
}
