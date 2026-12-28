import { AutomationStoreError } from "@luna/core";
import {
  AutomationActionRequest,
  AutomationPublish,
  AutomationReview,
  AutomationSave,
} from "@luna/protocol";
import type { Hono } from "hono";
import type { ServerState } from "../app.ts";
import { dynamicCards } from "./catalog.ts";
import { automationDebugRoutes } from "./debug-routes.ts";
import { blockLibrary, libraryCards } from "./library.ts";
import { AutomationService, automationSession } from "./service.ts";

export function automationRoutes(app: Hono, state: ServerState) {
  const api = state.log.automationStore((db) => new AutomationService(state, db));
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
          const actions = dynamicCards(state, id).map((c) => ({
            ...c,
            unavailable: c.unavailable ?? "Подключение исполнителя ещё не готово",
          }));
          return c.json({
            items: [...api.cards(), ...actions, ...libraryCards(blockLibrary(state, id))],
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
        if (other === "versions") return c.json({ versions: api.versions(id, key) });
        if (other === "runs" && !verb) {
          api.get(id, key);
          return c.json({ runs: api.execution.history(id, key) });
        }
      }
      if (c.req.method === "POST" || c.req.method === "PATCH") {
        const raw: unknown = await c.req.json();
        const post = c.req.method === "POST";
        if (key === "drafts" && !verb && post === !other)
          return c.json(api.save(id, AutomationSave.parse(raw), other));
        if (key === "drafts" && other && post) {
          if (verb === "publish")
            return c.json(api.publish(id, other, AutomationPublish.parse(raw)));
          if (verb === "validate" || verb === "preview")
            return c.json(api.validate(id, other, AutomationReview.parse(raw), verb === "preview"));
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
