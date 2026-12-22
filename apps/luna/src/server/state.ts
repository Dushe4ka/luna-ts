/**
 * Состояние сессии для строки статуса: `GET /sessions/{id}/state` (порт `get_state` и
 * `usage_summary` из `PY/luna/server/commands.py`).
 */
import { pyFixed, type Session } from "@luna/core";
import type { Hono } from "hono";
import { loadMcp } from "../extensions/mcp.ts";
import { offlineLauncher, offlineWarnings } from "../offline.ts";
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

/** Строки запуска MCP-серверов сессии (для предупреждений офлайн-режима). */
function mcpCommands(workdir: string, env: ServerState["env"]): string[] {
  try {
    return Object.values(loadMcp(workdir, env)).flatMap((spec) => {
      if (typeof spec.command !== "string") return [];
      const first = Array.isArray(spec.args) ? spec.args[0] : undefined;
      const launcher = offlineLauncher(first === "dlx" ? `${spec.command} dlx` : spec.command);
      return launcher ? [launcher] : [];
    });
  } catch {
    return [];
  }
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
    const { cfg, profile } = runtime.displayState();
    if (runtime.state.access === null)
      state.status.rememberFolderAccess(runtime.workdir, cfg.access);

    return c.json({
      ...(profile ? { lead_profile: profile } : {}),
      provider: cfg.provider,
      model: cfg.model,
      plan: runtime.state.plan,
      access: cfg.access,
      pinned: runtime.state.pinned.paths,
      usage_summary: usageSummary(runtime.session),
      undo_depth: await runtime.session.undoDepth(),
      running: state.runtimes.running(sessionId),
      offline: cfg.offline,
      warnings: offlineWarnings(cfg, mcpCommands(runtime.workdir, state.env)),
    });
  });
}
