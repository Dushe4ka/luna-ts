import { AutomationStoreError } from "@luna/core";
import {
  AutomationActionRequest,
  AutomationGroupDecision,
  AutomationId,
  AutomationPublish,
  AutomationReview,
  AutomationSave,
  BlockDraft,
  BlockRef,
  BlockUpgrade,
} from "@luna/protocol";
import type { Hono } from "hono";
import type { ServerState } from "../app.ts";
import { dynamicCards, refreshActions } from "./catalog.ts";
import { automationDebugRoutes } from "./debug-routes.ts";
import { blockLibrary } from "./library.ts";
import { AutomationService, automationSession } from "./service.ts";

import { preview } from "./suggestions.ts";

export function automationRoutes(app: Hono, state: ServerState) {
  // One commit for runtime tables and indexes, before starting any workers.
  const api = state.log.automationStore((db) =>
    state.log.transaction(() => new AutomationService(state, db)),
  );
  const debug = automationDebugRoutes(app, state, api);
  state.log.closed.addEventListener("abort", () => debug.stop(), { once: true });
  const root = "/sessions/:sessionId/automations";
  app.all(`${root}/*`, async (c) => {
    const id = c.req.param("sessionId");
    if (!id || !automationSession(state, id)) return c.json({ error: "not_found" }, 404);
    try {
      const parts = c.req.path.split("/").slice(4).map(decodeURIComponent);
      const [key, other, verb] = parts;
      if (
        parts.length > 3 ||
        parts.some((s, i) => (!s && i > 0) || s.includes("/")) ||
        (c.req.method === "GET" && (verb || (other && (key === "catalog" || key === "events"))))
      )
        return c.json({ error: "not_found" }, 404);
      if (c.req.method === "GET") {
        if (!key)
          return c.json(api.list(id, c.req.query("search"), Number(c.req.query("offset") ?? 0)));
        if (key === "catalog") {
          const actions = dynamicCards(state, id);
          return c.json({
            items: [...api.cards(), ...actions],
          });
        }
        if (key === "library" && !other) return c.json({ items: blockLibrary(state, id).list() });
        if (key === "events") {
          const seq = Number(c.req.query("after") ?? 0);
          if (!Number.isSafeInteger(seq) || seq < 0)
            return c.json({ error: "invalid_sequence" }, 422);
          return new Response(
            api.events.subscribe(id, seq, () => !!automationSession(state, id), c.req.raw.signal),
            { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store" } },
          );
        }
        if (!other) return c.json(api.get(id, key));
        if (other === "groups") {
          const { definition } = api.get(id, key);
          return c.json({ items: api.execution.held(id, key, definition.currentVersion) });
        }
        if (other === "versions") return c.json({ versions: api.versions(id, key) });
        if (other === "runs" && !verb) {
          api.get(id, key);
          return c.json({ runs: api.execution.history(id, key) });
        }
      }
      if (c.req.method === "POST" || c.req.method === "PATCH") {
        const raw: unknown = await c.req.json();
        const post = c.req.method === "POST";
        if (post && key === "catalog" && other === "refresh" && !verb) {
          if (
            !raw ||
            typeof raw !== "object" ||
            !("confirmed" in raw) ||
            raw.confirmed !== true ||
            !("type" in raw)
          )
            return c.json({ error: "confirmation_required" }, 422);
          return c.json({
            items: await refreshActions(state, id, AutomationId.parse(raw.type), c.req.raw.signal),
          });
        }
        if (post && key === "library" && other && !verb) {
          if (!raw || typeof raw !== "object" || Array.isArray(raw))
            return c.json({ error: "invalid_request" }, 422);
          const data = raw as Record<string, unknown>;
          const lib = blockLibrary(state, id);
          if (other === "publish") {
            if (data.confirmed !== true) return c.json({ error: "confirmation_required" }, 422);
            return c.json(
              lib.publish(
                BlockDraft.parse(data.draft),
                data.previous === undefined ? undefined : BlockRef.parse(data.previous),
              ),
            );
          }
          if (other === "compare")
            return c.json(lib.compare(BlockRef.parse(data.from), BlockRef.parse(data.to)));
          if (other === "usages") return c.json({ items: lib.usages(BlockRef.parse(data.ref)) });
          if (other === "upgrade") {
            if (data.confirmed !== true) return c.json({ error: "confirmation_required" }, 422);
            const command = BlockUpgrade.parse(data);
            for (const a of command.automationIds) api.get(id, a);
            const items = lib.proposeUpgrade(command, (draft) =>
              api.events.append(id, draft.automationId, "draft"),
            );
            return c.json({ items });
          }
          if (other === "rollback" && data.confirmed === true)
            return c.json(lib.rollback(BlockRef.parse(data.ref)));
        }
        if (post && key === "approvals" && other && !verb) {
          if (!raw || typeof raw !== "object") return c.json({ error: "invalid_request" }, 422);
          const data = raw as Record<string, unknown>;
          if (
            (data.decision !== "approve" && data.decision !== "reject") ||
            typeof data.revision !== "number" ||
            !Number.isSafeInteger(data.revision)
          )
            return c.json({ error: "invalid_request" }, 422);
          return c.json(
            await api.resolveAIApproval(
              id,
              other,
              AutomationId.parse(data.stepId),
              { reviewId: AutomationId.parse(data.reviewId), revision: data.revision },
              data.decision,
            ),
          );
        }
        if (key === "drafts" && !verb && post === !other)
          return c.json(api.save(id, AutomationSave.parse(raw), other));
        if (key === "drafts" && other && post) {
          if (verb === "publish")
            return c.json(api.publish(id, other, AutomationPublish.parse(raw)));
          if (verb === "validate")
            return c.json(api.validate(id, other, AutomationReview.parse(raw)));
          if (verb === "preview") {
            const review = AutomationReview.parse(raw);
            const result = await preview(
              { state, sessionId: id, allowed: () => !c.req.raw.signal.aborted },
              review.automationId,
              { draftId: other, review },
            );
            if (!result.validation.valid) throw new AutomationStoreError(422, "invalid_graph");
            return c.json({
              ...result.validation,
              executedSteps: result.steps,
              simulatedSteps: result.simulatedSteps,
            });
          }
        }
        if (key && other === "groups" && verb && post) {
          api.get(id, key);
          api.execution.resolveGroup(
            id,
            key,
            AutomationId.parse(verb),
            AutomationGroupDecision.parse(raw),
          );
          return c.json({ ok: true });
        }
        if (key && other === "actions" && post && !verb) {
          const result = api.action(id, key, AutomationActionRequest.parse(raw));
          return c.json("content" in result || "runId" in result ? result : { ok: true });
        }
      }
      return c.json({ error: "not_found" }, 404);
    } catch (e) {
      if (e instanceof AutomationStoreError) return c.json({ error: e.code }, e.status);
      if (
        e instanceof URIError ||
        e instanceof SyntaxError ||
        (e instanceof Error && e.name === "ZodError")
      )
        return c.json({ error: "invalid_request" }, 422);
      throw e;
    }
  });
  return api;
}
