import { createHash } from "node:crypto";
import { basename } from "node:path";
import { assertTarget, canonicalPath } from "@luna/core";
import type { PluginCard, PluginPart, ProfileCard, ProfileRecord } from "@luna/protocol";
import { canonicalMcp, pluginLaunch } from "../extensions/mcp.ts";
import { checkTokenPolicy, usesToken } from "../extensions/mcp-token.ts";
import { pluginLogin } from "../extensions/probe.ts";
import { inventory } from "../profiles/inventory.ts";
import { builtins } from "../profiles/presets.ts";
import type { ProfileContext } from "../profiles/resolve.ts";
import { ProfileStore } from "../profiles/store.ts";
import { resolvePluginPolicy } from "./policy.ts";
import { grantFor, type InstalledPlugin, installed } from "./store.ts";

export type Binding = {
  item: InstalledPlugin;
  part: PluginPart;
  recipient: string;
  fingerprint?: string;
  login?: string;
};
export interface EffectivePlugins {
  record: ProfileRecord;
  reserved?: ReadonlySet<string>;
  skillConflicts: Map<string, string>;
  context: ProfileContext;
  refs: string[];
  items: InstalledPlugin[];
  parts: Binding[];
  blocked: string[];
  missing: string[];
  recipients: ProfileCard["recipients"];
  connections: string[];
  revision: string;
}

const digest = (value: unknown) => createHash("sha256").update(canonicalMcp(value)).digest("hex");
export const bindingName = (name: string) => name.normalize("NFC").toLowerCase();
const key = (part: { kind: string; name: string }) =>
  JSON.stringify([part.kind, bindingName(part.name)]);

function mainReserved(context: ProfileContext) {
  const reserved = new Set<string>();
  for (const ref of inventory(context).components.values()) {
    if (ref.issue !== "выключен" || (ref.kind === "mcp" && ref.scope !== "builtin"))
      reserved.add(key(ref));
  }
  return reserved;
}

function skillConflict(name: string) {
  return `Навык «${name}» — конфликт источников в профиле «Основной». Отключите один из источников или переименуйте навык.`;
}

/** В карточку попадает предупреждение текущего проекта, без изменения сохранённых прав. */
export function warnSkillConflicts(cards: PluginCard[], context: ProfileContext) {
  const packages = cards.filter((c) => c.installed && c.parts.some((p) => p.kind === "skill"));
  if (!packages.length) return;
  const reserved = mainReserved(context);
  for (const card of packages) {
    const conflict = card.parts.find((part) => part.kind === "skill" && reserved.has(key(part)));
    if (conflict) card.issues = [skillConflict(conflict.name), ...card.issues.slice(0, 255)];
  }
}

/** Только видимые в области права из индекса. Импортированная ссылка не является разрешением. */
export function resolveBindings(
  record: ProfileRecord,
  ctx: ProfileContext,
  index: readonly InstalledPlugin[],
  reserved?: ReadonlySet<string>,
): EffectivePlugins {
  const { ref, spec } = record;
  const result: EffectivePlugins = {
    record,
    context: ctx,
    skillConflicts: new Map(),
    ...(reserved ? { reserved } : {}),
    refs: [],
    items: [],
    parts: [],
    blocked: [],
    missing: [],
    recipients: [],
    connections: [],
    revision: "",
  };
  const { blocked, missing, items, parts, recipients, connections } = result;
  const selected = new Set(spec.plugins);
  if (ctx.env.LUNA_DISABLE_PLUGINS === "1") {
    result.refs = [...selected];
    if (selected.size)
      blocked.push("Плагины отключены. Выберите профиль без обязательных плагинов.");
    return result;
  }
  const visible = new Map<string, InstalledPlugin>();
  const granted = new Set<string>();
  for (const item of index) {
    const { card } = item;
    if (!card.installed || (card.scope === "project" && !ctx.root)) continue;
    const allowed =
      (ref.scope !== "builtin" || ref.id === "main") &&
      card.profiles.some((p) => p.scope === ref.scope && p.id === ref.id);
    if (reserved && card.parts.some((part) => reserved.has(key(part)))) {
      // Установка без разрешения не должна скрывать локальный навык.
      if (allowed) {
        for (const part of card.parts) {
          if (part.kind === "skill" && reserved.has(key(part)))
            result.skillConflicts.set(bindingName(part.name), skillConflict(part.name));
        }
      }
      continue;
    }
    const id = `pkg:${card.id}`;
    visible.set(id, item);
    if (allowed) {
      selected.add(id);
      granted.add(id);
    }
  }
  if (!selected.size && !result.skillConflicts.size) return result;
  const policy = resolvePluginPolicy({ env: ctx.env, offline: ctx.config.offline });
  if (selected.size > 64) blocked.push("Превышен лимит профиля в 64 плагина");
  result.refs = [...selected].sort().slice(0, 64);
  if (
    ref.scope === "project" &&
    (!ctx.root ||
      !new ProfileStore(ctx.env)
        .list(ctx.root)
        .some((r) => r.ref.scope === "project" && r.ref.id === ref.id))
  ) {
    blocked.push("Выберите проект, которому принадлежит профиль.");
    return result;
  }
  const seen = new Map(spec.components.map((c) => [key(c), "independent"]));
  const counts = { skill: 0, mcp: 0 };
  for (const c of spec.components) counts[c.kind]++;
  const revisions = [];
  for (const id of result.refs) {
    const item = visible.get(id);
    if (!item) {
      missing.push(`Плагин «${id}» не установлен. Перепривяжите профиль или уберите ссылку.`);
      continue;
    }
    if (!granted.has(id)) {
      blocked.push(`Плагин «${id}» выключен. Проверьте права или уберите ссылку.`);
      continue;
    }
    const { card, digest: hash } = item;
    items.push(item);
    const source = [card.scope, card.origin, hash];
    const grant = grantFor(item, ref);
    revisions.push([
      id,
      source,
      grant?.generation,
      card.format,
      card.name,
      card.version,
      card.parts,
    ]);
    if (!card.parts.length) blocked.push(`Выберите компоненты плагина «${card.name}».`);
    for (const part of card.parts) {
      const { kind, name, server } = part;
      const advisory =
        part.issue === "Совместимость не проверена. Зависимости не указаны." ||
        part.issue === "Запуск требует разрешения." ||
        part.issue === "Нужно проверить наличие программы и разрешить запуск.";
      if (
        kind === "unsupported" ||
        (part.issue && !advisory) ||
        (kind === "skill" && !part.path) ||
        (kind === "mcp" && !server)
      ) {
        blocked.push(`Компонент «${name}» недоступен. Выберите состав заново.`);
        continue;
      }
      if (server?.type === "http") {
        try {
          if (usesToken(part)) checkTokenPolicy(policy, server.url ?? "");
          else assertTarget(policy, "mcp", server.url ?? "");
        } catch {
          const reason =
            policy.mode === "local" ? "в режиме «Без интернета»" : "по сетевой политике";
          blocked.push(
            `MCP «${name}» недоступен ${reason}. Отключите его у профиля или выберите другой профиль.`,
          );
          continue;
        }
      }
      const authenticated = server?.oauth || usesToken(part);
      const connection = authenticated ? (part.connectionId ?? `${card.id}:${name}`) : undefined;
      const login = authenticated ? pluginLogin(ctx, card, part) : undefined;
      if (authenticated) {
        revisions.push([connection, login]);
        if (!login || (grant && grant.logins?.[name] !== login)) {
          blocked.push(`MCP «${name}» — проверьте вход и заново разрешите плагин профилю.`);
          continue;
        }
      }
      const stamp = digest([source, part, connection, login]);
      const prior = seen.get(key(part));
      if (prior) {
        if (prior !== stamp)
          blocked.push(`«${name}» — конфликт источников. Выберите один или измените имя.`);
        continue;
      }
      seen.set(key(part), stamp);
      if (++counts[kind] > 64) {
        if (counts[kind] === 65)
          blocked.push(`Превышен лимит профиля в 64 компонента типа ${kind}`);
        continue;
      }
      let recipient = "";
      let fingerprint: string | undefined;
      if (kind === "mcp" && server) {
        try {
          if (server.type === "http") {
            const url = new URL(server.url ?? "");
            recipient = login ? `${url.origin} · вход ${login.slice(0, 12)}` : url.origin;
          } else {
            if (!server.command) throw Error();
            fingerprint = pluginLaunch(item.dir, server, ctx.env, policy).fingerprint;
            if (grant && grant.launches?.[name] !== fingerprint) throw Error();
            revisions.push(fingerprint);
            recipient = basename(server.command.replaceAll("\\", "/"));
          }
        } catch {
          blocked.push(`MCP «${name}» — проверьте адрес, команду и сетевую политику.`);
          continue;
        }
        connections.push(
          digest([
            id,
            source,
            name,
            server,
            fingerprint,
            connection,
            part.fingerprint,
            ...(login ? [login] : []),
          ]),
        );
        recipients.push({ role: `mcp:${name}`, provider: "MCP", model: name, address: recipient });
      }
      parts.push({
        item,
        part,
        recipient,
        ...(login ? { login } : {}),
        ...(fingerprint ? { fingerprint } : {}),
      });
    }
  }
  result.revision = digest([
    ref,
    ctx.root && canonicalPath(ctx.root),
    policy,
    result.refs,
    revisions,
    blocked,
    missing,
    ...(result.skillConflicts.size ? [[...result.skillConflicts.keys()].sort()] : []),
  ]);
  return result;
}

export function mainPlugins(context: ProfileContext) {
  const main = builtins().find((r) => r.ref.id === "main");
  if (!main) throw Error("profile_invalid");
  const index =
    context.env.LUNA_DISABLE_PLUGINS === "1" ? [] : installed({ ...context, sessionId: "" });
  if (
    !index.some(({ card }) => card.profiles.some((p) => p.scope === "builtin" && p.id === "main"))
  )
    return resolveBindings(main, context, index);
  return resolveBindings(main, context, index, mainReserved(context));
}
