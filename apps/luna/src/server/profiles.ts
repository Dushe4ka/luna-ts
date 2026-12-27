/** Каталог и применение настроек ведущего. Только apply меняет действующий чат. */
import { isConversation, userConfigDir } from "@luna/core";
import {
  ProfileApply,
  type ProfileBinding,
  type ProfileCard,
  ProfileChoice,
  ProfileEdit,
  ProfilePreview,
  ProfileRecord,
} from "@luna/protocol";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";

import { loadConfig } from "../config/config.ts";
import { assignable } from "../profiles/assignments.ts";
import {
  legacyRecipientIds,
  type ProfileContext,
  profileCatalog,
  type ReviewedProfile,
  recipientsChanged,
  resolveProfile,
} from "../profiles/resolve.ts";
import { ProfileStore } from "../profiles/store.ts";
import type { ServerState } from "./app.ts";
import { runtimeFor, type SessionRuntime } from "./runtime.ts";
import { trustError } from "./trust.ts";

const removeRequest = ProfileRecord.pick({ ref: true, revision: true });
const issue = (error: string, status = 409) => Response.json({ error }, { status });

function failure(err: unknown): Response {
  const code = err instanceof Error ? err.message : "";
  if (code === "profile_conflict") return issue(code);
  if (code === "profile_invalid") return issue(code, 400);
  return issue("profile_unavailable", 422);
}

function selected(
  store: ProfileStore,
  ctx: ProfileContext,
  choice: ProfileChoice,
): ReviewedProfile | Response {
  const record = store
    .list(ctx.root)
    .find((r) => r.ref.id === choice.ref.id && r.ref.scope === choice.ref.scope);
  if (!record || record.revision !== choice.revision) return issue("profile_conflict");
  const resolved = resolveProfile(record, ctx);
  const { card } = resolved;
  if (card.reviewId !== choice.reviewId) return issue("profile_conflict");
  if (card.blocked.length || card.missing.length) return issue("profile_blocked", 422);
  return resolved;
}

function snapshot(card: ProfileCard): ProfileBinding {
  return { version: 1, record: card.record, reviewId: card.reviewId };
}

/** При создании нельзя принять готовые полномочия или адрес от клиента. */
export function forNewSession(
  env: ServerState["env"],
  workdir: string,
  root: string | null,
  value: unknown,
): ProfileBinding | Response {
  const parsed = ProfileChoice.safeParse(value);
  if (!parsed.success) return issue("profile_invalid", 400);
  try {
    const config = loadConfig({ cli: { workdir }, env, cwd: workdir });
    const selectedProfile = selected(new ProfileStore(env), { config, root, env }, parsed.data);
    return selectedProfile instanceof Response ? selectedProfile : snapshot(selectedProfile.card);
  } catch (err) {
    return failure(err);
  }
}

export function hasHistory(state: ServerState, id: string): boolean {
  if (state.log.hasEvents(id) || state.log.canvasStore().list(id).length) return true;
  const { inputs, results } = state.materials.list(id);
  return Boolean(inputs.length || results.length);
}

/** Нельзя считать сегодняшние настройки Main доказательством прежнего доступа. */
export function acceptsHistory(
  rt: SessionRuntime,
  ctx: ProfileContext,
  old: ProfileBinding | null,
  next: ReviewedProfile,
): boolean | "confirm" {
  const meta = rt.session.log.info(rt.id)?.meta;
  const prior = meta?.profileRecipients;
  if (!old && !rt.acceptsPluginRecipients(next.plugins?.connections ?? [])) return false;
  if (prior !== undefined) {
    const route = old?.reviewId ?? meta?.initialRoute;
    if (
      !route ||
      !prior ||
      typeof prior !== "object" ||
      !("route" in prior) ||
      prior.route !== route ||
      !("ids" in prior) ||
      !Array.isArray(prior.ids)
    )
      return false;
    const allowed = new Set(prior.ids);
    return next.recipientIds.every((id) => allowed.has(id));
  }
  if (!old) {
    if (meta?.initialRoute !== rt.routeKey(ctx.config)) return false;
    const { ids, unverifiedAccounts } = legacyRecipientIds(ctx, meta.pluginRecipients);
    if (next.recipientIds.every((id) => ids.has(id))) return true;
    // До появления снимков учёток можно подтвердить лишь унаследованную
    // модель с прежним маршрутом. Новые серверы и MCP сюда не попадают.
    if (
      next.card.record.spec.target === "inherit" &&
      next.recipientIds.every((id) => ids.has(id) || unverifiedAccounts.has(id))
    )
      return "confirm";
    return false;
  }
  // У старой явной привязки есть проверяемый общий хеш. Для подмножества
  // восстанавливаем состав, только если этот хеш по-прежнему совпадает.
  if (!recipientsChanged(old.reviewId, next.card.reviewId)) return true;
  const previous = resolveProfile(old.record, ctx);
  return (
    !recipientsChanged(old.reviewId, previous.card.reviewId) &&
    next.recipientIds.every((id) => previous.recipientIds.includes(id))
  );
}

async function apply(
  state: ServerState,
  store: ProfileStore,
  rt: SessionRuntime,
  raw: unknown,
): Promise<Response> {
  const parsed = ProfileApply.safeParse(raw);
  if (!parsed.success) return issue("profile_invalid", 400);
  const busy = () =>
    rt.building ||
    rt.hasLiveTasks ||
    state.runtimes.running(rt.id) ||
    state.runtimes.finishing.has(rt.id) ||
    state.reviewing.has(rt.workdir) ||
    rt.session.pendingApprovals().length > 0;
  if (rt.lock.locked || busy()) return issue("profile_busy");
  return rt.lock.run(async () => {
    if (busy() || state.runtimes.deleting.has(rt.id)) return issue("profile_busy");
    const { choice, expected } = parsed.data;
    const ctx = rt.profileContext();
    let old: ProfileBinding | null;
    let invalid = false;
    try {
      old = rt.binding();
    } catch {
      if (expected !== "invalid" || rt.hasPendingContext || hasHistory(state, rt.id))
        return issue("profile_new_chat_required");
      old = null;
      invalid = true;
    }
    if (!invalid && (old?.reviewId ?? null) !== expected) return issue("profile_conflict");
    const next = selected(store, ctx, choice);
    if (next instanceof Response) return next;
    if (rt.hasPendingContext || hasHistory(state, rt.id)) {
      const access = acceptsHistory(rt, ctx, old, next);
      if (!access) return issue("profile_new_chat_required");
      if (access === "confirm" && !parsed.data.confirmHistory)
        return issue("profile_confirm_history");
    }
    await rt.bindProfile(snapshot(next.card), next.recipientIds);
    return Response.json(next.card);
  });
}

export function profileRoutes(app: Hono, state: ServerState): void {
  const store = new ProfileStore(state.env);
  for (const scope of ["settings", "sessions/:id"]) {
    const base = `/${scope}/profiles`;
    for (const op of ["list", "preview", "save", "remove", "apply"]) {
      if (scope === "settings" && op === "apply") continue;
      const route = op === "list" ? base : `${base}/${op}`;
      app.on(
        op === "list" ? "GET" : "POST",
        route,
        bodyLimit({ maxSize: 96 * 1024 }),
        async (c) => {
          try {
            const raw: unknown = op === "list" ? undefined : await c.req.json().catch(() => null);
            const id = c.req.param("id");
            let runtime: SessionRuntime | null = null;
            if (scope !== "settings") {
              const info = id ? state.log.info(id) : null;
              if (!info || !isConversation(info)) return issue("not_found", 404);
              const denied = trustError(state.trustCheck, info.workdir);
              if (denied) return denied;
              const rt = await runtimeFor(state.runtimes, info.id, info.workdir);
              if (rt instanceof Response) return rt;
              runtime = rt;
            }
            if (op === "apply" && runtime) return await apply(state, store, runtime, raw);
            const ctx = runtime?.profileContext() ?? {
              env: state.env,
              root: null,
              config: loadConfig({ env: state.env, cwd: userConfigDir(state.env) }),
            };
            if (op === "list") {
              const catalog = profileCatalog(store.list(ctx.root), ctx);
              if (runtime) {
                try {
                  const selected = runtime.resolvedProfile();
                  const lead =
                    selected?.card ??
                    catalog.cards.find(
                      (c) => c.record.ref.scope === "builtin" && c.record.ref.id === "main",
                    );
                  if (lead)
                    catalog.assignable = assignable(lead, catalog, {
                      ...ctx,
                      config: selected?.config ?? ctx.config,
                    });
                } catch {
                  catalog.assignable = [];
                }
              }
              return Response.json(catalog);
            }
            if (op === "preview") {
              const data = ProfilePreview.safeParse(raw);
              if (!data.success) return issue("profile_invalid", 400);
              const { previous } = data.data;
              const existing =
                previous &&
                store
                  .list(ctx.root)
                  .find(
                    ({ ref, revision }) =>
                      ref.scope === previous.scope &&
                      ref.id === previous.id &&
                      revision === previous.revision,
                  );
              if (previous && (!existing || previous.scope === "builtin"))
                return issue("profile_conflict");
              return Response.json(
                resolveProfile(
                  {
                    ref: existing?.ref ?? { scope: "user", id: "preview" },
                    revision: existing?.revision ?? "preview",
                    spec: data.data.spec,
                  },
                  ctx,
                ).card,
              );
            }
            if (op === "save") {
              const data = ProfileEdit.safeParse(raw);
              if (!data.success) return issue("profile_invalid", 400);
              const { scope, spec, previous } = data.data;
              return Response.json(store.save(ctx.root, scope, spec, previous));
            }
            const data = removeRequest.safeParse(raw);
            if (!data.success) return issue("profile_invalid", 400);
            store.remove(ctx.root, data.data.ref, data.data.revision);
            return Response.json({ ok: true });
          } catch (err) {
            return failure(err);
          }
        },
      );
    }
  }
}
