import { randomUUID } from "node:crypto";
import {
  type PluginAction,
  type PluginChange,
  type PluginPart,
  type ProfileRef,
  partId,
} from "@luna/protocol";
import { pluginLaunch } from "../extensions/mcp.ts";
import { usesToken } from "../extensions/mcp-token.ts";
import { pluginLogin } from "../extensions/probe.ts";
import { commitImport, selection } from "./import.ts";
import { resolvePluginPolicy } from "./policy.ts";
import {
  activeOperations,
  cardFor,
  check,
  type Entry,
  installed,
  library,
  mutate,
  type PluginContext,
  project,
  readIndex,
  sameProfile,
  target,
  type Version,
  verifyObject,
} from "./store.ts";

type Edit = Exclude<PluginAction, { action: "install" }>;
function grantRoot(entry: Entry, root: string | null, profile: ProfileRef) {
  if (profile.scope === "project") {
    check(root !== null, 403);
    return root;
  }
  check(profile.scope === "user" || profile.id === "main", 403);
  return entry.root;
}
function describe(part: PluginPart) {
  const server = part.server;
  const recipient = server?.url ?? server?.command ?? part.path;
  const details = [partId(part)];
  if (recipient) details.push(recipient);
  if (usesToken(part)) details.push("вход по токену");
  if (server?.oauth) details.push("вход через OAuth");
  if (server?.type === "stdio") details.push("запуск локального процесса");
  const headers = Object.keys(server?.headers ?? {});
  if (headers.length) details.push(`заголовки ${headers.join(", ")}`);
  const env = Object.keys(server?.env ?? {});
  if (env.length) details.push(`переменные окружения ${env.join(", ")}`);
  return details.join(" · ");
}
function differences(old: Version | undefined, next: Version) {
  const issues = [...next.manifest.issues];
  if (old && old.origin !== next.origin)
    issues.push(`Источник изменится с «${old.origin}» на «${next.origin}».`);
  const before = new Map(old?.manifest.parts.map((p) => [partId(p), p]));
  for (const part of next.manifest.parts) {
    const previous = before.get(partId(part));
    if (!previous) issues.push(`Добавляется ${describe(part)}`);
    else if (JSON.stringify(previous) !== JSON.stringify(part))
      issues.push(`Изменение компонента и его прав — ${describe(previous)} → ${describe(part)}`);
    if (previous) {
      const a = previous.server;
      const b = part.server;
      const left = a?.args ?? [],
        right = b?.args ?? [];
      const positions = Array.from({ length: Math.max(left.length, right.length) }, (_, i) => i)
        .filter((i) => left[i] !== right[i])
        .map((i) => i + 1);
      if (positions.length)
        issues.push(
          `${part.name} · изменены аргументы на позициях ${positions.join(", ")} (всего ${left.length} → ${right.length}).`,
        );
      if (a?.cwd !== b?.cwd) issues.push(`${part.name} · изменена рабочая папка программы.`);
      if (previous.connectionId !== part.connectionId)
        issues.push(`${part.name} · меняется привязка учётной записи.`);
      if (previous.fingerprint !== part.fingerprint)
        issues.push(`${part.name} · изменена схема инструментов.`);
      if (part.kind === "skill" && old?.digest !== next.digest)
        issues.push(`${part.name} · изменились файлы пакета. Проверьте инструкции навыка.`);
    }
    before.delete(partId(part));
    if (part.issue) issues.push(part.issue);
  }
  for (const part of before.values()) issues.push(`Удаляется ${describe(part)}`);
  if (old) issues.push("После смены версии включите нужные профили заново.");
  return issues;
}
function describeImpact(
  ctx: PluginContext,
  entry: Entry,
  profile?: ProfileRef,
): Pick<PluginChange, "profiles" | "issues"> {
  const root = project(ctx);
  const visible = cardFor(entry, root).profiles;
  const profiles = visible.filter((p) => !profile || sameProfile(p, profile));
  const issues: string[] = [];
  if (!profile && entry.grants.length > visible.length)
    issues.push("Изменение затронет также разрешения в других проектах.");
  const active = activeOperations(ctx, entry.id).filter(
    (op) =>
      !profile || (sameProfile(profile, op.profile) && op.root === grantRoot(entry, root, profile)),
  );
  if (active.length)
    issues.push(`Активных операций — ${active.length}. Локальные вызовы будут отменены.`);
  if (active.some((op) => op.external))
    issues.push("Результат уже отправленного внешнего действия неизвестен.");
  return { profiles, issues };
}

function describeEdit(ctx: PluginContext, entry: Entry, action: Edit): PluginChange {
  switch (action.action) {
    case "enable": {
      grantRoot(entry, project(ctx), action.profile);
      return {
        message: "Включить плагин для профиля",
        profiles: [action.profile],
        issues: entry.current.manifest.parts.map(describe),
      };
    }
    case "favorite":
      return {
        message: action.value ? "Добавить в избранное" : "Убрать из избранного",
        profiles: [],
        issues: [],
      };
    case "disable":
      return { message: "Отключить плагин", ...describeImpact(ctx, entry, action.profile) };
    case "remove": {
      const impact = describeImpact(ctx, entry);
      impact.issues.push(
        "Ссылки в профилях могут стать недоступны. Доступ у поставщика отзывается отдельно.",
      );
      return { message: "Удалить плагин из библиотеки", ...impact };
    }
    case "rollback": {
      check(entry.previous, 409);
      const impact = describeImpact(ctx, entry);
      impact.issues.push(...differences(entry.current, entry.previous));
      return { message: `Вернуть версию ${entry.previous.manifest.version}`, ...impact };
    }
  }
}

const launchPreviews = new Map<string, { stamp: string; expires: number }>();
function launchReview(
  ctx: PluginContext,
  entry: Entry,
  profile: ProfileRef,
  apply: boolean,
): Pick<Entry["grants"][number], "logins" | "launches"> {
  const parts = entry.current.manifest.parts.filter((p) => p.server?.type === "stdio");
  const authenticated = entry.current.manifest.parts.filter((p) => p.server?.oauth || usesToken(p));
  if (!parts.length && !authenticated.length) return {};
  const item = installed(ctx).find((i) => i.card.id === entry.id);
  check(item, 409);
  const policy = resolvePluginPolicy({ env: ctx.env, offline: false });
  const launches = Object.fromEntries(
    parts.map(({ name, server }) => {
      check(server);
      return [name, pluginLaunch(item.dir, server, ctx.env, policy).fingerprint];
    }),
  );
  const key = JSON.stringify([
    library(ctx),
    project(ctx),
    ctx.sessionId,
    entry.id,
    entry.revision,
    profile.scope,
    profile.id,
  ]);
  const logins = Object.fromEntries(
    authenticated.map((part) => {
      const login = pluginLogin(ctx, item.card, part);
      check(login, 409);
      return [part.name, login];
    }),
  );
  const stamp = JSON.stringify([launches, logins]);
  if (apply) {
    const prior = launchPreviews.get(key);
    check(prior && prior.expires > Date.now() && prior.stamp === stamp, 409);
    launchPreviews.delete(key);
  } else {
    for (const [k, v] of launchPreviews)
      if (v.expires < Date.now() || launchPreviews.size >= 128) launchPreviews.delete(k);
    launchPreviews.set(key, { stamp, expires: Date.now() + 600_000 });
  }
  return { ...(parts.length ? { launches } : {}), ...(authenticated.length ? { logins } : {}) };
}

export function previewChange(ctx: PluginContext, action: PluginAction): PluginChange {
  const root = project(ctx);
  const entries = readIndex(ctx);
  if (action.action !== "install") {
    const entry = target(entries, root, action.id, action.expectedRevision);
    const result = describeEdit(ctx, entry, action);
    if (action.action === "enable") {
      const { logins } = launchReview(ctx, entry, action.profile, false);
      for (const [name, login] of Object.entries(logins ?? {}))
        result.issues.push(`MCP «${name}» · вход ${login.slice(0, 12)}`);
    }
    return result;
  }
  const {
    pending: { review },
    version,
  } = selection(ctx, action.reviewId, action.parts);
  const old = review.replacement
    ? target(entries, root, review.replacement, review.revision)
    : undefined;
  const impact = old ? describeImpact(ctx, old) : { profiles: [], issues: [] as string[] };
  impact.issues.push(...differences(old?.current, version));
  return {
    message: old ? `Обновить до версии ${review.version}` : "Добавить плагин без включения",
    ...impact,
  };
}

export async function changePlugin(
  ctx: PluginContext,
  action: PluginAction,
  signal = new AbortController().signal,
  checkBeforeGrant?: () => void,
): Promise<PluginChange> {
  signal.throwIfAborted();
  if (action.action === "install") {
    const result = previewChange(ctx, action);
    await commitImport(ctx, action.reviewId, action.parts, signal);
    return { ...result, message: "Плагин сохранён в библиотеке" };
  }
  return mutate(ctx, signal, async (entries, root) => {
    const entry = target(entries, root, action.id, action.expectedRevision);
    const value = describeEdit(ctx, entry, action);
    switch (action.action) {
      case "enable": {
        const { profile } = action;
        const bound = grantRoot(entry, root, profile);
        const hasGrant = (e: Entry) =>
          e.grants.some((g) => g.root === bound && sameProfile(g.profile, profile));
        check(!hasGrant(entry), 409);
        check(entries.filter(hasGrant).length < 64);
        await verifyObject(ctx, entry.current.digest, signal);
        checkBeforeGrant?.();
        entry.grants.push({
          root: bound,
          profile,
          generation: randomUUID(),
          ...launchReview(ctx, entry, profile, true),
        });
        value.message = "Плагин включён";
        break;
      }
      case "disable": {
        const { profile } = action;
        const bound = profile ? grantRoot(entry, root, profile) : null;
        entry.grants = profile
          ? entry.grants.filter((g) => g.root !== bound || !sameProfile(g.profile, profile))
          : [];
        value.message = "Плагин отключён";
        break;
      }
      case "favorite":
        entry.favorite = action.value;
        value.message = action.value ? "Добавлено в избранное" : "Убрано из избранного";
        break;
      case "rollback": {
        check(entry.previous, 409);
        await verifyObject(ctx, entry.previous.digest, signal);
        [entry.current, entry.previous] = [entry.previous, entry.current];
        entry.grants = [];
        value.message = `Восстановлена версия ${entry.current.manifest.version}`;
        break;
      }
      case "remove":
        entries.splice(entries.indexOf(entry), 1);
        value.message = "Плагин удалён";
        break;
    }
    entry.revision = randomUUID();
    return { value };
  });
}
