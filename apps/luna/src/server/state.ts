/**
 * Состояние сессии для строки статуса: `GET /sessions/{id}/state` (порт `get_state` и
 * `usage_summary` из `PY/luna/server/commands.py`).
 */
import { pyFixed, type Session } from "@luna/core";
import type { Hono } from "hono";
import type { ServerState } from "./app.ts";
import { runtimeFor } from "./runtime.ts";
import { trustError } from "./trust.ts";

/** Строка расхода для строки статуса, например `"12k in · 3k out · $0.04"` (или `""`). */
export function usageSummary(session: Session): string {
  const usage = session.usage();
  if (!(usage.input || usage.output)) return "";
  const cost = session.cost();
  const line = `${Math.floor(usage.input / 1000)}k in · ${Math.floor(usage.output / 1000)}k out`;
  return line + (cost ? ` · $${pyFixed(cost, 2)}` : "");
}

/** `GET /sessions/{id}/state`. */
export function stateRoutes(app: Hono, state: ServerState): void {
  app.get("/sessions/:id/state", async (c) => {
    const sessionId = c.req.param("id");
    const workdir = c.req.query("workdir");
    const error = trustError(state.trustCheck, workdir);
    if (error !== null) return error;
    const runtime = await runtimeFor(state.runtimes, sessionId, workdir || ".");
    if (runtime instanceof Response) return runtime;
    const cfg = runtime.displayConfig();
    return c.json({
      provider: cfg.provider,
      model: cfg.model,
      plan: runtime.state.plan,
      access: runtime.access(),
      pinned: runtime.state.pinned.paths,
      usage_summary: usageSummary(runtime.session),
      undo_depth: await runtime.session.undoDepth(),
      running: state.runtimes.running(sessionId),
    });
  });
}
