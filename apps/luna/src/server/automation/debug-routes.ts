import { AutomationStoreError, type EventLog } from "@luna/core";
import type { Context, Hono } from "hono";
import type { ServerState } from "../app.ts";
import { AutomationDebug, parseCommand, parsePreview } from "./debug.ts";
import { type DebugAccess, readPreview } from "./fixtures.ts";
import type { AutomationService } from "./service.ts";

interface Service {
  get: AutomationService["get"];
  execution: Pick<AutomationService["execution"], "runner" | "runs" | "wakeReady" | "arm"> &
    Partial<Pick<AutomationService["execution"], "ai">>;
  events: Pick<AutomationService["events"], "append">;
}
type Adapters = (scope: DebugAccess) => Pick<DebugAccess, "read" | "model">;
function invalid(): never {
  throw new AutomationStoreError(422, "invalid_request");
}
function denied(): never {
  throw new AutomationStoreError(404, "not_found");
}
function integer(raw: string | undefined, otherwise: number) {
  if (raw === undefined) return otherwise;
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) invalid();
  return Number(raw);
}

/** Mount before the wildcard in automationRoutes. Call stop() at server shutdown. */
export function automationDebugRoutes(
  app: Hono,
  state: ServerState | { log: EventLog; automations?: Service },
  api?: Service,
  adapters?: Adapters,
) {
  const { log } = state;
  const server = "runtimes" in state ? state : undefined;
  const root = "/sessions/:sessionId/automations/:automationId";
  let debug: AutomationDebug | undefined;
  let stopped = false;
  async function dispatch(c: Context) {
    try {
      const service = api ?? state.automations;
      if (stopped || log.closed.aborted || !service) return denied();
      const { execution, events } = service;
      const sessionId = c.req.param("sessionId") ?? denied();
      const automationId = c.req.param("automationId") ?? denied();
      const runId = c.req.param("runId");
      const raw: unknown = c.req.method === "POST" ? await c.req.json() : {};
      if (stopped || log.closed.aborted) denied();
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalid();
      const { definition, draft, published } = service.get(sessionId, automationId);
      if (
        definition.state === "attention" ||
        (definition.state === "archived" && c.req.method !== "GET")
      )
        denied();
      const store = log.automations();
      const authorize = (s: { version: number; grantId: string; grantRevision: number }) => {
        const grant = store.grant(sessionId, automationId, s.version);
        return !!grant && grant.id === s.grantId && grant.revision === s.grantRevision;
      };
      const now = Date.now();
      const history = log.automationHistory();
      history.prune(now);
      const run = runId ? execution.runs.run(runId) : null;
      if (
        runId &&
        (!run ||
          run.sessionId !== sessionId ||
          run.automationId !== automationId ||
          !authorize(run) ||
          (run.finishedAt !== null && run.finishedAt <= now - 90 * 86400000))
      )
        denied();
      if (c.req.method === "GET") {
        const q = c.req.query();
        const filter = {
          sessionId,
          automationId,
          authorize,
          from: integer(q.from, 0),
          to: integer(q.to, now),
        };
        if (filter.from > filter.to) invalid();
        if (!run && c.req.path.endsWith("/stats")) return c.json(history.stats(filter));
        const limit = integer(q.limit, 50);
        if (limit < 1 || limit > 100 || integer(q.before, 1) < 1) invalid();
        const options = {
          ...filter,
          ...(runId || q.runId ? { runId: runId ?? q.runId } : {}),
          limit,
          before: integer(q.before, Number.MAX_SAFE_INTEGER),
          ...(q.nodeId ? { nodeId: q.nodeId } : {}),
          ...(q.source ? { source: q.source } : {}),
          ...(q.status ? { status: q.status } : {}),
          ...(q.search ? { search: q.search } : {}),
          preview: q.preview === "true",
        };
        if (!run && !options.preview && q.view === "runs")
          return c.json(history.runs(options, now));
        const page = history.records(options, now);
        if (!run) return c.json(page);
        const { status, version, startedAt, finishedAt, total, succeeded, skipped, failed } = run;
        const active = log.automationStore((db) =>
          db
            .query(
              `SELECT stepId,json_extract(body,'$.nodeId') nodeId,status,attempt FROM automation_steps WHERE runId=? AND status IN ('ready','running','waiting','uncertain','cancelled') ORDER BY seq LIMIT 100`,
            )
            .all(run.runId),
        );
        return c.json({
          runId,
          automationId,
          status,
          version,
          startedAt,
          finishedAt,
          total,
          succeeded,
          skipped,
          failed,
          parentRunId: history.parent(run.runId),
          active,
          ...page,
        });
      }
      debug ??= new AutomationDebug({
        log,
        ...(server ? { state: server } : {}),
        runs: execution.runs,
        runner: execution.runner,
        changed: ({ sessionId, automationId }) => {
          events.append(sessionId, automationId, "run");
          execution.wakeReady();
          execution.arm();
        },
      });
      const version = "version" in raw ? raw.version : undefined;
      const revision = "draftRevision" in raw ? raw.draftRevision : undefined;
      const useDraft = !runId && revision !== undefined;
      if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0) invalid();
      if (
        useDraft
          ? !draft || revision !== draft.revision || version !== draft.baseVersion
          : version !== (run?.version ?? definition.currentVersion)
      )
        throw new AutomationStoreError(409, "changed");
      const content = useDraft
        ? draft?.content
        : version === definition.currentVersion
          ? published
          : store.version(sessionId, automationId, version)?.content;
      if (!content) denied();
      const grant = useDraft ? null : store.grant(sessionId, automationId, version);
      if (!useDraft && !grant) denied();
      const scope: DebugAccess = {
        sessionId,
        automationId,
        version,
        grantId: grant?.id ?? `draft-${draft?.draftId}`,
        grantRevision: grant?.revision ?? draft?.revision ?? 0,
        content,
        now: Date.now,
        active: () => {
          if (stopped || log.closed.aborted) return false;
          const latest = service.get(sessionId, automationId);
          return (
            latest.definition.revision === definition.revision &&
            (useDraft ? latest.draft?.revision === revision : authorize(scope))
          );
        },
      };
      if (runId) {
        if ("runId" in raw) invalid();
        const cmd = parseCommand({ ...raw, runId });
        if (
          (cmd.action === "retry" || cmd.action === "resolve") &&
          version !== definition.currentVersion
        )
          throw new AutomationStoreError(409, "changed");
        return c.json(debug.control(cmd, scope));
      }
      const request = { ...raw } as Record<string, unknown>;
      delete request.version;
      delete request.draftRevision;
      const req = parsePreview(request);
      const access =
        !server && !useDraft && (req.model || req.read) ? adapters?.(scope) : undefined;
      if (server && grant && !useDraft && definition.state === "active") {
        if (
          req.model &&
          execution.ai &&
          grant.ownerId === "local" &&
          grant.permissions.some((p) => p.kind === "model" && p.resource === req.model?.name)
        )
          scope.model = execution.ai;
        scope.read = (source, ref, version) => readPreview(server, scope, source, ref, version);
      }
      return c.json(await debug.preview(req, { ...scope, ...access }));
    } catch (e) {
      if (e instanceof AutomationStoreError)
        return c.json({ error: e.code, nodeId: e.nodeId, field: e.field }, e.status);
      return c.json({ error: "invalid_request" }, 422);
    }
  }
  app.get(`${root}/history`, dispatch);
  app.get(`${root}/stats`, dispatch);
  app.get(`${root}/runs/:runId`, dispatch);
  app.post(`${root}/runs/:runId/control`, dispatch);
  app.post(`${root}/debug`, dispatch);
  return {
    stop() {
      stopped = true;
      debug?.stop();
    },
  };
}
