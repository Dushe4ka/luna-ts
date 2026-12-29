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
import { pluginCatalogContext } from "../plugins.ts";
import type { AccessContext, EffectRequest } from "./access.ts";
import { actionSources, catalog, refreshActions, resolveAction, sourceKey } from "./catalog.ts";
import { type ResourceRef, requestQuery, requestUrl } from "./connections.ts";
import type { Decision, Ticket } from "./continuations.ts";
import type { Connection } from "./environment.ts";
import { expand } from "./expand.ts";
import { classifyFailure, type Failure } from "./failures.ts";
import { fingerprint } from "./model-cache.ts";
import { AutomationReviews, type Grant } from "./review.ts";
import { automationInPlan } from "./scope.ts";
import { httpRequest, invokeService } from "./services.ts";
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
function parse(node: AutomationNode, inputs?: AutomationItem["fields"]) {
  const { config: c, type } = node;
  if (node.version !== 1 || !serviceTypes.has(type)) invalid();
  if (type !== "request" && Object.keys(c).length !== 1) invalid();
  if (type === "request") {
    const http = httpRequest(node, inputs);
    const query = requestQuery(c.query);
    if (typeof c.url === "string") return { http, url: requestUrl(c.url, query, "public") };
    const r: unknown = c.ref;
    if (
      !object(r) ||
      Object.keys(r).length !== 2 ||
      typeof r.id !== "string" ||
      !r.id ||
      typeof r.revision !== "string" ||
      !r.revision
    )
      invalid();
    return { http, query, ref: { id: r.id, revision: r.revision } };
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

/** Для локального списка подтверждений. Тело, заголовки и внутренние URL не выдаём. */
export function pendingHttpApprovals(state: ServerState, sessionId: string, automationId: string) {
  const api = state.automations;
  if (!api || state.runtimes.deleting.has(sessionId) || automationInPlan(state, sessionId))
    return [];
  const { definition, published } = api.get(sessionId, automationId);
  if (definition.state !== "active" || !published || api.execution.runs.storageBlocked) return [];
  const grant = state.log.automations().grant(sessionId, automationId, definition.currentVersion);
  if (!grant) return [];
  const rows = state.log.automationStore((db) =>
    db
      .query<
        Ticket & { runId: string; stepId: string; nodeId: string; expiresAt: number },
        [string, string, number, string, number, number]
      >(`SELECT w.runId, w.stepId, json_extract(s.body,'$.nodeId') nodeId,
              a.reviewId, r.revision, r.expires_at expiresAt
       FROM automation_runs u JOIN automation_waits w USING(runId)
       JOIN automation_steps s ON s.runId=w.runId AND s.stepId=w.stepId AND s.generation=w.generation
       JOIN automation_service_reviews a ON a.reviewId=json_extract(s.continuation,'$.data.reviewId')
       JOIN automation_reviews r ON r.review_id=a.reviewId AND r.grant_id=u.grantId
       WHERE u.sessionId=? AND u.automationId=? AND u.version=? AND u.grantId=? AND u.grantRevision=?
         AND u.finishedAt IS NULL AND u.status!='paused' AND w.reason='approval' AND s.status='waiting'
         AND r.status='pending' AND r.expires_at>? AND r.revision=json_extract(s.continuation,'$.data.revision')
       ORDER BY w.rowid LIMIT 100`)
      .all(sessionId, automationId, grant.version, grant.id, grant.revision, Date.now()),
  );
  if (!rows.length) return [];
  const nodes = expand(state, sessionId, published).graph.nodes;
  const labels = new Map(httpChoices(state).map((item) => [item.id, item]));
  return rows.flatMap((row) => {
    const node = nodes.find((n) => n.nodeId === row.nodeId && n.type === "request");
    if (!node) return [];
    const { method, url } = node.config;
    if (method !== "POST" && method !== "PUT" && method !== "PATCH" && method !== "DELETE")
      return [];
    const ref = node.config.ref;
    const option =
      ref && typeof ref === "object" && "id" in ref && typeof ref.id === "string"
        ? labels.get(ref.id)
        : undefined;
    const known =
      ref && typeof ref === "object" && "revision" in ref && option?.revision === ref.revision
        ? option
        : undefined;
    return [
      {
        ...row,
        method,
        host: typeof url === "string" ? new URL(url).host : (known?.label ?? null),
      },
    ];
  });
}

export function httpChoices(state: ServerState) {
  return httpTargets(state).map(({ id, revision, url }, i) => ({
    id,
    revision,
    label: `${new URL(url).host} · ${i + 1}`,
  }));
}
/** Только разрешённые установкой адреса. Сам URL остаётся на сервере. */
function httpTargets({ env, environment }: ServerState): Connection[] {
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

export function httpConnections(state: ServerState): ResourceRef[] {
  return httpTargets(state).map(({ id, revision }) => ({ id, revision }));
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
  connections(): ResourceRef[] {
    return httpConnections(this.state);
  }
  async refresh(sessionId: string, key: string, signal: AbortSignal) {
    await refreshActions(this.state, sessionId, `action.${key}`, signal);
    return catalog({
      sources: actionSources(this.state, sessionId).filter((s) => sourceKey(s) === key),
    });
  }
  private resolve(
    info: SessionInfo,
    node: AutomationNode,
    version: AutomationVersion,
    cfg = parse(node),
  ) {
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
      : httpTargets(this.state).find(
          (c) => c.id === cfg.ref?.id && c.revision === cfg.ref.revision,
        );
    if (!connection || !cfg.http) invalid();
    if (cfg.http.method !== "GET" && automationInPlan(this.state, info.id, info)) invalid();
    if (cfg.ref) connection.url = requestUrl(connection.url, cfg.query, connection.network);
    if (
      !this.state.environment.allows(connection) ||
      (snapshot.context.config.offline && connection.network === "public")
    )
      invalid();
    const resource = cfg.url ?? connection.revision;
    permissions.push(
      { kind: "connection", resource: connection.id },
      {
        kind: "network",
        resource:
          cfg.http.method === "GET" && !cfg.query?.size
            ? resource
            : fingerprint(resource, cfg.http.method, connection.url),
      },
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
    const cfg = parse(node, inputs);
    const resolved = this.resolve(info, node, version, cfg);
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
          fingerprint(this.resolve(info, node, version, cfg)) === fingerprint(resolved)
        );
      } catch {
        return false;
      }
    };
    const send = (submit?: () => boolean) => {
      if (!connection || !cfg.http) invalid();
      return invokeService(
        { kind: "request", ref: connection, http: cfg.http },
        {
          environment: state.environment,
          current: () => connection,
          authorized: live,
          signal,
          ...(this.transport ? { transport: this.transport } : {}),
          ...(submit ? { submit } : {}),
        },
      );
    };
    if (cfg.http?.method === "GET") {
      if (approval) invalid();
      const out = await send();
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
    if (!connection) {
      if (!source || !binding || !parameters || sensitiveEventText(JSON.stringify(inputs)))
        invalid();
      checkArgs(parameters, inputs);
    }
    const loadRules = () =>
      Rules.load([
        join(userConfigDir(state.env), "config.toml"),
        join(info.workdir, ".luna", "permissions.toml"),
      ]);
    const rules = () => loadRules().match(binding?.name ?? "request", inputs);
    if (rules() === "deny") invalid();
    const operationId = fingerprint(
      sessionId,
      run.automationId,
      run.version,
      run.runId,
      step.input.id,
      step.stepId,
      node.nodeId,
      binding?.source ?? connection?.id,
    );
    const params = connection
      ? fingerprint(node.type, connection, cfg.http)
      : fingerprint(node.type, binding, inputs);
    const pending = db
      .query<
        Grant & { digest: string; params: string; status: string },
        [string]
      >(`SELECT s.reviewId,s.digest,s.params,r.grant_id grantId,r.revision,r.expires_at expiresAt,r.status
 FROM automation_service_reviews s JOIN automation_reviews r ON r.review_id=s.reviewId WHERE s.operation=?`)
      .get(operationId);
    if (pending && pending.params !== params) invalid();
    const scope = { origin: "local", profileId, ...(connection ? { connection } : {}) } as const;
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
      permission: connection
        ? { kind: "connection", resource: connection.id }
        : { kind: "tool", resource: `action.${mcpRevision(binding)}` },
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
    const issue = (digest: string) => {
      const ticket = db
        .transaction(() => {
          const ticket = reviews.issue(ctx, effect(digest), actor, Date.now() + 86400000);
          db.run("INSERT INTO automation_service_reviews VALUES(?,?,?,?)", [
            operationId,
            ticket.reviewId,
            digest,
            params,
          ]);
          return ticket;
        })
        .immediate();
      return { ticket };
    };
    const submit = (digest: string) => {
      if (!pending || pending.digest !== digest) return false;
      const submitted = this.effects.begin(operationId, sessionId, digest, () => {
        if (reviews.consume(pending, ctx, effect(digest)) !== "allow") return false;
        if (connection) {
          // Аренда проверена внутри consume. Метка шага и квитанция фиксируются вместе.
          const runs = state.automations?.execution.runs;
          if (!runs || runs.storageBlocked) return false;
          runs.write((tx) => tx.markEffect(step, operationId));
        }
        return true;
      });
      if (!submitted.fresh) return false;
      receipt = submitted.receipt;
      return true;
    };
    try {
      if (connection) {
        if (!pending) return issue(params);
        const out = await send(() => submit(params));
        if (out.status !== "succeeded" || !receipt || !live()) invalid();
        if (!this.effects.finish(receipt, "confirmed")) throw new ServiceUncertain();
        return { value: out.value };
      }
      if (!source || !binding) invalid();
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
            consumeApproval: submit,
          }),
      );
      if (out.status === "approval" && !pending) return issue(out.digest);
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
