/** Расширения доверенной сессии. Просмотр не создаёт агента и не запускает MCP. */
import { McpRevisionConflict, realpathLoose } from "@luna/core";
import { ExtensionChange, ExtensionList, ServiceRequest, SkillOperation } from "@luna/protocol";
import type { Hono } from "hono";
import { loadConfig } from "../config/config.ts";
import { builtinItems } from "../extensions/builtins.ts";
import { applyExtension, extensionItems } from "../extensions/desktop.ts";
import { piPack } from "../extensions/pi-pack.ts";
import { ServiceError, serviceProfile } from "../extensions/service.ts";
import { editSkill, SkillConflict } from "../extensions/skill-editor.ts";
import { isRemoteSource } from "../offline.ts";
import { resolvePluginPolicy } from "../plugins/policy.ts";
import type { ServerState } from "./app.ts";
import { trustError } from "./trust.ts";

function sameProject(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return realpathLoose(a) === realpathLoose(b);
  } catch {
    return false;
  }
}

export function extensionRoutes(app: Hono, state: ServerState, pack = piPack): void {
  const { env, runtimes } = state;
  app.post("/sessions/:id/extensions/service", async (c) => {
    const id = c.req.param("id");
    const session = state.log.info(id);
    if (!pack?.service || !session || runtimes.deleting.has(id))
      return c.json({ error: "not_found" }, 404);
    const denied = trustError(state.trustCheck, session.workdir);
    if (denied) return denied;
    const op = ServiceRequest.safeParse(await c.req.json().catch(() => null));
    if (!op.success) return c.json({ error: "invalid_service" }, 400);
    c.header("Cache-Control", "no-store");
    try {
      const result = await serviceProfile({ root: pack.root, service: pack.service }, env).run(
        op.data,
        session.workdir,
        c.req.raw.signal,
        op.data.action === "test"
          ? resolvePluginPolicy({
              env,
              pack,
              offline: loadConfig({ cli: { workdir: session.workdir }, cwd: session.workdir, env })
                .offline,
            })
          : undefined,
      );
      if (op.data.action === "save" || op.data.action === "clear")
        for (const runtime of runtimes.all()) runtime.invalidateExtensions();
      return c.json(result);
    } catch (error) {
      return c.json(
        { error: error instanceof ServiceError ? error.message : "service_unavailable" },
        400,
      );
    }
  });
  app.post("/sessions/:id/extensions/skill", async (c) => {
    const id = c.req.param("id");
    const parsed = SkillOperation.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_skill" }, 400);
    const session = state.log.info(id);
    if (!session || runtimes.deleting.has(id)) return c.json({ error: "not_found" }, 404);
    const { workdir } = session;
    const denied = trustError(state.trustCheck, workdir);
    if (denied) return denied;
    const op = parsed.data;
    try {
      const result = editSkill(workdir, env, op);
      if (op.action !== "read") {
        for (const runtime of runtimes.all()) {
          if (op.scope !== "project" || sameProject(runtime.workdir, workdir))
            runtime.invalidateExtensions();
        }
      }
      return c.json(result);
    } catch (error) {
      if (error instanceof SkillConflict) return c.json({ error: "skill_conflict" }, 409);
      return c.json({ error: "skill_unavailable" }, 400);
    }
  });
  app.on(["GET", "POST"], "/sessions/:id/extensions", async (c) => {
    const id = c.req.param("id");
    const post = c.req.method === "POST";
    const raw = post ? await c.req.json().catch(() => null) : null;
    const session = state.log.info(id);
    if (!session || runtimes.deleting.has(id)) return c.json({ error: "not_found" }, 404);
    const { workdir } = session;
    const denied = trustError(state.trustCheck, workdir);
    if (denied) return denied;
    try {
      const { offline } = loadConfig({ cli: { workdir }, cwd: workdir, env });
      if (post) {
        const change = ExtensionChange.safeParse(raw);
        if (!change.success) return c.json({ error: "invalid_extension" }, 400);
        if (
          offline &&
          change.data.action === "install" &&
          isRemoteSource(change.data.value, workdir)
        )
          return c.json({ error: "offline_skill" }, 400);
        try {
          await applyExtension(workdir, env, change.data, offline);
        } catch (error) {
          if (error instanceof McpRevisionConflict)
            return c.json({ error: "extension_conflict" }, 409);
          // Ошибка установки может содержать адрес с токеном или команду целиком.
          return c.json({ error: "extension_change_failed" }, 400);
        }
        for (const runtime of runtimes.all()) {
          if (
            change.data.action === "builtin" ||
            change.data.scope === "user" ||
            sameProject(runtime.workdir, workdir)
          )
            runtime.invalidateExtensions();
        }
        const revoked = trustError(state.trustCheck, workdir);
        if (revoked) return revoked;
      }
      const runtime = runtimes.peek(id);
      const statuses = runtime?.extensionsPending
        ? undefined
        : runtime?.currentBundle?.mcp?.status();
      const items = extensionItems(workdir, env);
      const builtins = builtinItems(workdir, env, items);
      for (const item of [...items, ...builtins]) {
        if (item.kind !== "mcp" || item.shadowed || !item.enabled) continue;
        const live =
          statuses && Object.hasOwn(statuses, item.name) ? statuses[item.name] : undefined;
        item.status = live === "connected" ? "connected" : live ? "error" : "pending";
      }
      return c.json(ExtensionList.parse({ items, builtins, offline }));
    } catch {
      return c.json({ error: "extensions_unavailable" }, 500);
    }
  });
}
