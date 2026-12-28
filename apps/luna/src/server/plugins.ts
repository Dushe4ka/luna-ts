import { createHash, randomUUID } from "node:crypto";
import { basename } from "node:path";
import { assertTarget, builtinTools, type PluginPolicy, PluginPolicyError } from "@luna/core";
import {
  type PackageManifest,
  PluginAction,
  type PluginChange,
  PluginInspect,
  PluginRefresh,
  ProbeRequest,
  type ProfileRef,
} from "@luna/protocol";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { loadConfig, userOffline } from "../config/config.ts";
import { checkTokenPolicy, prepareBuiltinToken, usesToken } from "../extensions/mcp-token.ts";
import { consumeProbe, probeMcp } from "../extensions/probe.ts";
import { readPackage, readZip } from "../plugins/archive.ts";
import { resolveBindings, warnSkillConflicts } from "../plugins/bindings.ts";
import { listLibrary, readEntry, refreshSource } from "../plugins/catalog.ts";
import { curatedPackage } from "../plugins/curated.ts";
import { selection, stage, verifyPart } from "../plugins/import.ts";
import { changePlugin, previewChange } from "../plugins/lifecycle.ts";
import { inspectPackage, unchecked } from "../plugins/manifest.ts";
import { resolvePluginPolicy } from "../plugins/policy.ts";
import { catalogUrl, download } from "../plugins/sources.ts";
import {
  check,
  installed,
  type PluginContext,
  PluginStoreError,
  sameProfile,
} from "../plugins/store.ts";
import { grantInventory, type ProfileContext } from "../profiles/resolve.ts";
import { ProfileStore } from "../profiles/store.ts";
import type { ServerState } from "./app.ts";
import { personalKey } from "./personal.ts";
import { consumeCheckedSource, registerPluginSource } from "./plugin-source.ts";
import { slotProjectRoot } from "./runtime.ts";
import { trustError } from "./trust.ts";

async function inspect(
  ctx: PluginContext,
  req: PluginInspect,
  policy: PluginPolicy,
  signal: AbortSignal,
) {
  const { source, scope, hint } = req;
  const base = { scope, ...(req.replaceId ? { replaceId: req.replaceId } : {}) };
  check(scope === "user" || ctx.root, 403);
  if (source.kind === "direct") {
    const { name, url, oauth } = source;
    assertTarget(policy, "mcp", url);
    const probe = consumeProbe(ctx, { scope, name, url, oauth }, source.probeId);
    const manifest: PackageManifest = {
      name,
      description: probe.tools.join(", ").slice(0, 4096),
      format: "mcp",
      version: "direct",
      issues: [],
      parts: [
        {
          kind: "mcp",
          name,
          connectionId: probe.connectionId,
          fingerprint: probe.fingerprint,
          server: { type: "http", url, oauth },
        },
      ],
    };
    if (probe.credential) checkTokenPolicy(policy, url);
    return stage(
      ctx,
      {
        ...base,
        tree: new Map(),
        origin: new URL(url).origin,
        manifest,
        draft: probe.draft,
        ...(probe.credential ? { credential: probe.credential } : {}),
      },
      signal,
    );
  }
  const capabilities = {
    commands: [],
    tools: builtinTools().map((t) => t.name),
    packages: installed(ctx)
      .filter((item) => item.card.enabled)
      .map((item) => item.card.name),
    hasCommand: (name: string) =>
      !!ctx.env.PATH &&
      /^[a-zA-Z0-9_+-][a-zA-Z0-9_.+-]{0,127}$/.test(name) &&
      !!Bun.which(name, { PATH: ctx.env.PATH, cwd: ctx.root ?? process.cwd() }),
  };
  if (source.kind === "review") {
    return verifyPart(
      ctx,
      source.reviewId,
      scope,
      source.name,
      capabilities,
      signal,
      (url, oauth) => {
        assertTarget(policy, "mcp", url);
        const probe = consumeProbe(ctx, { name: source.name, url, oauth, scope }, source.probeId);
        if (probe.credential) checkTokenPolicy(policy, url);
        return probe;
      },
    );
  }
  if (source.kind === "entry") {
    const builtin = curatedPackage(source.id, policy);
    if (builtin) {
      const manifest = inspectPackage(builtin.tree, "portable", capabilities);
      check(
        manifest.parts.length === 1 &&
          manifest.parts[0] &&
          !manifest.parts[0].issue &&
          manifest.parts[0]?.kind !== "unsupported",
        409,
      );
      prepareBuiltinToken(manifest.parts[0]);
      // These packages ship with this binary and have no external skill dependencies.
      manifest.issues = manifest.issues.filter((issue) => !issue.endsWith(unchecked));
      return stage(ctx, { ...base, ...builtin, manifest }, signal);
    }
    const { bytes, origin, item } = await readEntry(ctx, source.id, policy, signal);
    const tree = await readZip(bytes, signal);
    const manifest = inspectPackage(tree, hint, capabilities);
    check(manifest.name === item.name && manifest.version === item.version, 409);
    return stage(ctx, { ...base, tree, origin, manifest }, signal);
  }
  if (source.kind === "remote") {
    check(!source.index);
    const endpoint = catalogUrl(source.url);
    const tree = await readZip(await download(endpoint.href, policy, signal), signal);
    return stage(
      ctx,
      {
        ...base,
        tree,
        origin: endpoint.origin,
        manifest: inspectPackage(tree, hint, capabilities),
      },
      signal,
    );
  }
  const pick = consumeCheckedSource(ctx.sessionId, source.ticket);
  check(pick && pick.kind === source.kind && pick.kind !== "catalog", 409);
  const recheck = async (abort: AbortSignal) => {
    pick.verify();
    const result = await readPackage(pick.path, abort, pick);
    pick.verify();
    return result;
  };
  const tree = await recheck(signal);
  const manifest = inspectPackage(tree, pick.kind === "mcp" ? "mcp" : hint, capabilities);
  return stage(ctx, { ...base, tree, origin: basename(pick.path), manifest, recheck }, signal);
}

class GrantDenied extends PluginStoreError {
  constructor(readonly detail: string) {
    super(403);
  }
}

function checkGrant(
  ctx: PluginContext,
  profileCtx: ProfileContext,
  id: string,
  profile: ProfileRef,
) {
  const record = new ProfileStore(ctx.env).list(ctx.root).find((r) => sameProfile(r.ref, profile));
  check(record && (profile.scope !== "builtin" || profile.id === "main"), 403);
  const index = installed(ctx);
  const item = index.find((i) => i.card.id === id);
  check(item, 409);
  item.card.profiles.push(profile);
  // У Основного состав берётся из настроек, шаблон пресета пуст.
  const { actual, reserved } = grantInventory(record, profileCtx);
  // При восстановлении нескольких разрешений проверяем уже выданные и добавляемое.
  // Перед ходом resolveProfile по-прежнему требует все зависимости исходного профиля.
  const result = resolveBindings(
    { ...actual, spec: { ...actual.spec, plugins: [] } },
    profileCtx,
    index,
  );
  const reason = result.blocked[0] ?? result.missing[0];
  if (reason !== undefined) throw new GrantDenied(reason);
  check(
    !result.parts.some(
      ({ part }) => part.kind === "mcp" && reserved.has(part.name.normalize("NFC").toLowerCase()),
    ),
    403,
  );
  return [record.revision, actual.spec.components, result.revision];
}

function syncLinks(ctx: PluginContext, action: PluginAction, result: PluginChange) {
  if (action.action !== "enable" && action.action !== "disable") return;
  const store = new ProfileStore(ctx.env);
  const link = "pkg:" + action.id;
  for (const record of store.list(ctx.root)) {
    const { ref, spec, revision } = record;
    if (ref.scope === "builtin" || !result.profiles.some((p) => sameProfile(ref, p))) continue;
    const add = action.action === "enable";
    if (spec.plugins.includes(link) === add) continue;
    // Между областями действует само разрешение. Постоянную зависимость
    // нельзя синхронизировать при отзыве из другой рабочей папки.
    if (add && !installed(ctx).some((p) => p.card.id === action.id && p.card.scope === ref.scope))
      continue;
    store.save(
      ctx.root,
      ref.scope,
      {
        ...spec,
        plugins: add ? [...spec.plugins, link] : spec.plugins.filter((id) => id !== link),
      },
      { id: ref.id, revision },
    );
  }
}

export function pluginRoutes(app: Hono, state: ServerState) {
  registerPluginSource(app, state);
  const approvals = new Map<string, { key: string; expires: number }>();
  const prefix = "/sessions/:id/plugins";
  const probe = "/sessions/:id/extensions/probe";
  for (const [op, path] of Object.entries({
    list: prefix,
    inspect: prefix + "/inspect",
    apply: prefix + "/apply",
    preview: prefix + "/preview-change",
    refresh: prefix + "/refresh",
    probe,
  })) {
    app.on([op === "list" ? "GET" : "POST"], path, bodyLimit({ maxSize: 96 * 1024 }), async (c) => {
      c.header("Cache-Control", "no-store");
      if (state.env.LUNA_DISABLE_PLUGINS === "1") return c.json({ error: "plugins_disabled" }, 403);
      const id = c.req.param("id") ?? "";
      const info = state.log.info(id);
      if (!info || state.runtimes.deleting.has(id)) return c.json({ error: "not_found" }, 404);
      const denied = trustError(state.trustCheck, info.workdir);
      if (denied) return denied;
      try {
        const root =
          info.workdir === personalKey(state.env)
            ? null
            : (slotProjectRoot(state.log, info) ?? info.workdir);
        if (root) {
          const refused = trustError(state.trustCheck, root);
          if (refused) return refused;
        }
        const ctx: PluginContext = { sessionId: id, root, env: state.env };
        const pc: ProfileContext = {
          root,
          env: state.env,
          config: loadConfig({ cli: { workdir: info.workdir }, env: state.env, cwd: info.workdir }),
        };
        const policy = resolvePluginPolicy({
          env: ctx.env,
          offline: pc.config.offline || userOffline(state.env),
        });
        const signal = c.req.raw.signal;
        if (op === "list") {
          const cursor = Number(c.req.query("cursor") ?? 0),
            limit = Number(c.req.query("limit") ?? 40);
          const q = c.req.query("query") ?? "";
          check(
            q.length <= 256 &&
              Number.isSafeInteger(cursor) &&
              cursor >= 0 &&
              Number.isInteger(limit) &&
              limit >= 1,
          );
          const page = listLibrary(ctx, policy, q, cursor, limit);
          warnSkillConflicts(page.items, pc);
          return c.json(page);
        }
        const raw: unknown = await c.req.json().catch(() => null);
        if (op === "probe") {
          const req = ProbeRequest.parse(raw);
          return c.json(await probeMcp(ctx, req, policy, signal));
        }
        if (op === "inspect")
          return c.json(await inspect(ctx, PluginInspect.parse(raw), policy, signal));
        if (op === "refresh") {
          const req = PluginRefresh.parse(raw);
          if ("ticket" in req) {
            const source = consumeCheckedSource(id, req.ticket);
            check(source?.kind === "catalog", 409);
            return c.json(await refreshSource(ctx, source, policy, signal));
          }
          return c.json(await refreshSource(ctx, req, policy, signal));
        }
        const action = PluginAction.parse(raw);
        let validateGrant: (() => void) | undefined;
        if (action.action !== "favorite" || op === "preview") {
          const { confirmation, ...payload } = action;
          if (action.action === "install") {
            const { version } = selection(ctx, action.reviewId, action.parts);
            for (const part of version.manifest.parts)
              if (usesToken(part)) checkTokenPolicy(policy, part.server?.url ?? "");
          }
          const preview = previewChange(ctx, action);
          const profile =
            action.action === "enable" ? checkGrant(ctx, pc, action.id, action.profile) : null;
          if (action.action === "enable")
            validateGrant = () => {
              const current = state.log.info(id);
              check(
                current &&
                  current.created === info.created &&
                  current.workdir === info.workdir &&
                  !state.runtimes.deleting.has(id) &&
                  !trustError(state.trustCheck, info.workdir) &&
                  (!root || !trustError(state.trustCheck, root)),
                409,
              );
              check(
                JSON.stringify(checkGrant(ctx, pc, action.id, action.profile)) ===
                  JSON.stringify(profile),
                409,
              );
            };
          const key = createHash("sha256")
            .update(
              JSON.stringify([
                id,
                info.created,
                root,
                info.workdir,
                payload,
                preview,
                profile,
                policy,
              ]),
            )
            .digest("hex");
          if (op === "preview") {
            const ticket = randomUUID();
            const now = Date.now();
            for (const [k, v] of approvals)
              if (v.expires <= now || approvals.size >= 256) approvals.delete(k);
            approvals.set(ticket, { key, expires: now + 300000 });
            return c.json({ ...preview, confirmation: ticket });
          }
          const found = confirmation && approvals.get(confirmation);
          check(confirmation && found && found.expires > Date.now() && found.key === key, 409);
          approvals.delete(confirmation);
        }
        const result = await changePlugin(ctx, action, signal, validateGrant);
        if (action.action !== "favorite") {
          if (action.action !== "install" || result.profiles.length)
            for (const runtime of state.runtimes.all()) runtime.invalidateExtensions();
          try {
            syncLinks(ctx, action, result);
          } catch {
            result.issues.push("Обновите ссылки на плагин в настройках профиля.");
          }
        }
        return c.json(result);
      } catch (e) {
        if (e instanceof GrantDenied) return c.json({ error: e.message, detail: e.detail }, 403);
        if (e instanceof PluginStoreError) return c.json({ error: e.message }, e.status);
        if (e instanceof PluginPolicyError) return c.json({ error: "policy_denied" }, 403);
        return c.json({ error: "invalid_package" }, 400);
      }
    });
  }
}

/** Тот же корень и доверие, что у списка плагинов. Не создаёт runtime чата. */
export function pluginCatalogContext(state: ServerState, sessionId: string) {
  const info = state.log.info(sessionId);
  if (!info || state.runtimes.deleting.has(sessionId) || trustError(state.trustCheck, info.workdir))
    return null;
  const env = state.env;
  const root =
    info.workdir === personalKey(env) ? null : (slotProjectRoot(state.log, info) ?? info.workdir);
  if (root && trustError(state.trustCheck, root)) return null;
  const config = loadConfig({ cli: { workdir: info.workdir }, env, cwd: info.workdir });
  return {
    info,
    context: { root, env, config },
    index: env.LUNA_DISABLE_PLUGINS === "1" ? [] : installed({ root, env, sessionId }),
  };
}
