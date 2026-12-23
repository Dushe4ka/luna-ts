import { createHash } from "node:crypto";
import { ModelRoles, type Provider, ROLES, type Role, type RoleTarget } from "@luna/core";
import type { ComponentRef, ProfileCard, ProfileCatalog, ProfileRecord } from "@luna/protocol";
import type { LunaConfig } from "../config/config.ts";
import { apiKeyOf, loadCredentials } from "../config/credentials.ts";
import {
  checkedModelBase,
  mergeProviders,
  modelBase,
  modelPolicy,
  PROVIDERS,
  type ProviderSpec,
  resolveApiKey,
} from "../config/providers.ts";
import { roleAssignments, roleModel } from "../config/roles.ts";
import { isLocalUrl, normalizeBaseUrl } from "../config/url.ts";
import { type EffectivePlugins, resolveBindings } from "../plugins/bindings.ts";
import type { InstalledPlugin } from "../plugins/store.ts";
import { componentKey, conflict, inventory, isMain, pluginIndex } from "./inventory.ts";

export interface ProfileContext {
  config: LunaConfig;
  env: Record<string, string | undefined>;
  root: string | null;
}
export interface ResolvedProfile {
  card: ProfileCard;
  config: LunaConfig;
  /** Приватный снимок для сборки. В карточку и журнал не передаётся. */
  plugins?: EffectivePlugins;
  sources?: {
    root: string | null;
    mcp: ReadonlyMap<string, string>;
    delegates: Readonly<Inventory["agents"]>;
  };
}

/** Только на сервере. Сравнение по сокращённым адресам из карточки небезопасно. */
export interface ReviewedProfile extends ResolvedProfile {
  recipientIds: string[];
}

const activePlugins = new WeakMap<ProfileCard, readonly string[]>();
export const pluginRefs = (card: ProfileCard) =>
  activePlugins.get(card) ?? card.record.spec.plugins;

type Target = ProfileCatalog["providers"][number];
type Inventory = ReturnType<typeof inventory>;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const idPattern = /^v1\.([0-9a-f]{64})\.[0-9a-f]{64}$/;

/** Можно сравнить сохранённый снимок, даже если старый адрес больше не настроен. */
export function recipientsChanged(before: string, after: string): boolean {
  const key = idPattern.exec(before)?.[1];
  return !key || key !== idPattern.exec(after)?.[1];
}

export function recipientKey(card: ProfileCard): string {
  return (
    idPattern.exec(card.reviewId)?.[1] ??
    digest(
      card.recipients
        .map(({ provider, model, address }) => JSON.stringify([provider, model, address]))
        .sort(),
    )
  );
}

function endpoint(
  spec: ProviderSpec,
  { env, config }: ProfileContext,
  snapshot: ReturnType<typeof modelPolicy>,
) {
  const preset = Object.hasOwn(PROVIDERS, spec.key);
  const base = modelBase(spec, env);
  if (!base) return null;
  try {
    const url = new URL(base);
    if (!/^https?:$/.test(url.protocol)) return null;
    const invalid = !!(url.username || url.password || url.search || url.hash);
    const route = normalizeBaseUrl(base);
    const saved = !preset && !spec.project;
    const denied = config.offline && !saved && !isLocalUrl(route);
    // Произвольный сегмент пути может быть секретом. Порт и версию API оставляем.
    const address = /^\/(?:v\d+(?:beta)?)?\/?$/.test(url.pathname) ? route : `${url.origin}/…`;
    const policy = snapshot && modelPolicy(env, snapshot, spec);
    let restricted = false;
    if (policy) {
      try {
        checkedModelBase(policy, base, spec.api === "gigachat");
      } catch {
        restricted = true;
      }
    }
    return { route, address, denied, invalid, restricted };
  } catch {
    return null;
  }
}

/** ModelRoles работает с идентификаторами, адаптер для предпросмотра не создаётся. */
function marker(name: string): Provider {
  return {
    name,
    stream() {
      throw new Error("profile_preview");
    },
  };
}
function models(context: ProfileContext, selected?: ProfileRecord["spec"]["target"]) {
  const { config, env } = context;
  const registry = mergeProviders(config.customProviders);
  const providers: Target[] = [];
  const targets: Partial<Record<Role, RoleTarget>> = {};
  const errors: string[] = [];
  const specFor = (name: string) => (Object.hasOwn(registry, name) ? registry[name] : undefined);
  const add = (provider: string, model?: string | null) => {
    const spec = specFor(provider);
    const id = model || spec?.defaultModel;
    if (spec && id && !providers.some((p) => p.provider === provider && p.model === id))
      providers.push({ provider, model: id });
  };
  add(config.provider, config.model);
  // Читаем хранилище один раз по необходимости. Проектные ключи дополнительно
  // привязаны к адресу, их проверяет штатный resolveApiKey.
  let saved: ReturnType<typeof loadCredentials> | undefined;
  const credential = (spec: ProviderSpec) => {
    if (!spec.envVar) return null;
    try {
      if (spec.project) return resolveApiKey(spec.key, spec, env);
      if (env[spec.envVar]) return env[spec.envVar];
      saved ??= loadCredentials(env);
      return apiKeyOf(saved, spec.key);
    } catch {
      return null;
    }
  };
  for (const spec of Object.values(registry)) {
    if (selected && (selected === "inherit" || selected.provider !== spec.key)) continue;
    if (
      !Object.hasOwn(PROVIDERS, spec.key) ||
      spec.key === config.provider ||
      !spec.envVar ||
      credential(spec)
    )
      add(spec.key);
  }
  for (const a of roleAssignments(config, registry)) {
    try {
      const role = ROLES.find((r) => r === a.role);
      if (!role) throw new Error();
      const model = roleModel(a, registry);
      if (a.provider !== null) {
        const id = model || specFor(a.provider)?.defaultModel;
        if (!id) throw new Error();
        targets[role] = { provider: marker(a.provider), model: id };
        add(a.provider, id);
      } else {
        if (!model) throw new Error();
        targets[role] = model;
        add(config.provider, model);
      }
    } catch {
      errors.push(`Роль «${a.role}» — нужна настройка модели`);
    }
  }
  const roles = new ModelRoles(targets);
  const policy = modelPolicy(env, config.offline ? { mode: "local" } : undefined);
  const resolveRoute = (spec: ProviderSpec) => {
    const route = endpoint(spec, context, policy);
    if (!route) return null;
    const checkKey = spec.key !== config.provider || !Object.hasOwn(PROVIDERS, spec.key);
    const key = credential(spec);
    if (checkKey && spec.envVar && !key) route.invalid = true;
    // Нет стабильного id учётки у всех адаптеров. Ротацию ключа считаем сменой адресата.
    const scope = spec.api === "gigachat" ? env.GIGACHAT_SCOPE : undefined;
    const account = key || scope ? digest([spec.key, key, scope]) : null;
    return { ...route, account };
  };
  const routes = new Map<string, ReturnType<typeof resolveRoute>>();
  const routeFor = (spec: ProviderSpec) => {
    if (!routes.has(spec.key)) routes.set(spec.key, resolveRoute(spec));
    return routes.get(spec.key);
  };
  return { roles, providers, specFor, errors, routeFor };
}

function recipients(
  config: LunaConfig,
  modelsInfo: ReturnType<typeof models>,
  delegates: Inventory["agents"],
  names: string[],
  dynamic: boolean,
  blocked: string[],
  env: ProfileContext["env"],
) {
  const { roles, specFor, routeFor } = modelsInfo;
  const lead = marker(config.provider);
  const model = config.model || specFor(config.provider)?.defaultModel;
  const groups = new Map<string, ProfileCard["recipients"][number]>();
  function add(role: string, target: { provider: Provider; model: string }) {
    const provider = target.provider.name;
    const spec = specFor(provider);
    const endpoint = spec && routeFor(spec);
    if (!spec || !endpoint) {
      blocked.push(`Провайдер «${provider}» — нужна настройка адреса`);
      return;
    }
    if (endpoint.invalid)
      blocked.push(`Провайдер «${provider}» — нужна настройка адреса или ключа`);
    if (endpoint.restricted)
      blocked.push(
        `Провайдер «${provider}» — адрес запрещён политикой сети. Обратитесь к администратору.`,
      );
    if (endpoint.denied)
      blocked.push(`Провайдер «${provider}» — адрес запрещён в офлайне без подтверждения`);
    const folder = provider === "yandex" ? env.YANDEX_FOLDER_ID : null;
    if (provider === "yandex" && !folder) blocked.push("Нужна настройка папки провайдера");
    const key = JSON.stringify([
      provider,
      target.model,
      spec.api,
      endpoint.route,
      folder,
      ...(endpoint.account ? [endpoint.account] : []),
    ]);
    const current = groups.get(key);
    if (current) current.role += `, ${role}`;
    else groups.set(key, { role, provider, model: target.model, address: endpoint.address });
  }
  if (model) {
    add("main", { provider: lead, model });
    for (const role of ROLES) add(role, roles.get(role, lead, model));
    if (dynamic && config.subagentsDynamic) {
      for (const id of new Set(config.subagentsModels)) {
        if (!ROLES.some((role) => role === id)) add("delegate", { provider: lead, model: id });
      }
    }
    for (const name of names) {
      if (!Object.hasOwn(delegates, name)) continue;
      const choice = delegates[name]?.model || "fast";
      const role = ROLES.find((r) => r === choice);
      add(
        `delegate:${name}`,
        role ? roles.get(role, lead, model) : { provider: lead, model: choice },
      );
    }
  } else blocked.push("Нужна настройка основной модели");
  return groups;
}

const modelId = (route: string) => digest(["model", route]);
const connectionId = (connection: string) => digest(["mcp", connection]);

/** В старом Main зафиксированы настройки моделей и отдельный список MCP плагинов.
 * Ключи, обычные MCP и модели из subagents.toml в initialRoute не входили. */
export function legacyRecipientIds(context: ProfileContext, pluginRecipients: unknown) {
  const info = models(context, "inherit");
  const groups = recipients(context.config, info, {}, [], false, [], context.env);
  const ids = new Set<string>();
  const unverifiedAccounts = new Set<string>();
  for (const [route, { provider }] of groups) {
    const spec = info.specFor(provider);
    if (!spec) continue;
    if (!info.routeFor(spec)?.account) ids.add(modelId(route));
    else if (Object.hasOwn(PROVIDERS, provider) && !spec.project && spec === PROVIDERS[provider])
      unverifiedAccounts.add(modelId(route));
  }
  if (Array.isArray(pluginRecipients)) {
    for (const key of pluginRecipients) if (typeof key === "string") ids.add(connectionId(key));
  }
  return { ids, unverifiedAccounts };
}

const nameKey = ({ kind, name }: ComponentRef) => JSON.stringify([kind, name]);
function mainRecord(record: ProfileRecord, local: Inventory, blocked: string[]): ProfileRecord {
  // Перекрытие предшествует проверке переключателя, как в discover и mcpSnapshot.
  const selected = new Map<string, ProfileCatalog["components"][number]>();
  for (const item of local.components.values()) {
    const id = nameKey(item);
    if (item.scope === "builtin" && selected.has(id) && selected.get(id)?.issue !== conflict)
      continue;
    selected.set(id, item);
  }
  const count = { skill: 0, mcp: 0 };
  const components: ComponentRef[] = [];
  for (const { kind, name, scope, issue } of selected.values()) {
    if (issue === "выключен") continue;
    if (issue) blocked.push(`${kind} «${name}» — ${issue}`);
    else if (++count[kind] <= 64) components.push({ kind, name, scope });
    else if (count[kind] === 65)
      blocked.push(`Превышен лимит профиля в 64 компонента типа ${kind}`);
  }
  const delegates = Object.keys(local.agents).sort();
  if (delegates.length > 64) blocked.push("Превышен лимит профиля в 64 исполнителя");
  return { ...record, spec: { ...record.spec, components, delegates: delegates.slice(0, 64) } };
}

/** Обычный чат резервирует имена из mcp.json ещё до фильтрации переключателями. */
export function grantInventory(record: ProfileRecord, context: ProfileContext) {
  const reserved = new Set<string>();
  if (!isMain(record)) return { actual: record, reserved };
  const local = inventory(context, record);
  for (const ref of local.components.values()) {
    if (ref.kind === "mcp" && ref.scope !== "builtin")
      reserved.add(ref.name.normalize("NFC").toLowerCase());
  }
  return { actual: mainRecord(record, local, []), reserved };
}

function resolve(
  record: ProfileRecord,
  context: ProfileContext,
  local: Inventory,
  info: ReturnType<typeof models>,
  index: readonly InstalledPlugin[],
): ReviewedProfile {
  const blocked = [...info.errors];
  for (const [kind, error] of local.errors) {
    const used =
      kind === "delegate"
        ? record.spec.delegates.length
        : record.spec.components.some((c) => c.kind === kind);
    if (isMain(record) || used) blocked.push(error);
  }
  if (isMain(record)) record = mainRecord(record, local, blocked);
  const plugins = resolveBindings(record, context, index);
  if (isMain(record) && plugins.refs.length)
    record = { ...record, spec: { ...record.spec, plugins: plugins.refs } };
  blocked.push(...plugins.blocked);
  const { spec, ref, revision } = record;
  const { target } = spec;
  const config = target === "inherit" ? { ...context.config } : { ...context.config, ...target };
  const missing = [...plugins.missing];
  const available: ComponentRef[] = [];
  const connections = [...plugins.connections];
  const chosen = new Set<string>();
  const duplicate = new Set<string>();
  for (const component of spec.components) {
    const key = nameKey(component);
    if (chosen.has(key)) duplicate.add(key);
    chosen.add(key);
  }
  for (const component of spec.components) {
    const key = componentKey(component);
    const item = local.components.get(key);
    const label = `${component.kind === "skill" ? "Навык" : "MCP"} «${component.name}» (${component.scope})`;
    const changed =
      !item &&
      [...local.components.values()].some((other) => nameKey(other) === nameKey(component));
    if (changed || duplicate.has(nameKey(component)))
      blocked.push(`${label} — конфликт источников`);
    else if (!item) missing.push(`${label} не установлен`);
    else if (item.issue) blocked.push(`${label} — ${item.issue}`);
    else {
      available.push(component);
      if (component.kind === "mcp")
        connections.push(JSON.stringify([key, local.revisions.get(key)]));
    }
  }
  const names = [...spec.delegates].sort();
  for (const name of names)
    if (!Object.hasOwn(local.agents, name)) missing.push(`Исполнитель «${name}» не установлен`);
  const configured =
    target === "inherit" ||
    info.providers.some((p) => p.provider === target.provider && p.model === target.model);
  if (!configured) blocked.push("Выбранная модель не настроена");
  const groups = configured
    ? recipients(config, info, local.agents, names, isMain(record), blocked, context.env)
    : new Map<string, ProfileCard["recipients"][number]>();
  const routes = [...groups.keys()].sort();
  const audience = digest([routes, connections.sort()]);
  const recipientIds = [...routes.map(modelId), ...connections.map(connectionId)];
  const access = digest([
    ref.scope,
    ref.id,
    revision,
    ...(plugins.revision ? [plugins.revision] : []),
    [...spec.capabilities].sort(),
    spec.components.map(componentKey).sort(),
    names.map((name) => [name, local.agents[name]]),
    ...(spec.assignments?.length ? [spec.assignments] : []),
    [...groups].map(([key, value]) => [key, value.role]),
    config.access,
    config.offline,
    config.sandbox,
    config.sandboxNetwork,
    [...config.executePassEnv].sort(),
    isMain(record) && [
      config.subagentsDynamic,
      config.subagentsAllowWrite,
      [...config.subagentsModels].sort(),
    ],
    available.map(componentKey).sort(),
    missing,
    blocked,
  ]);
  const reviewId = `v1.${audience}.${access}`;
  const card: ProfileCard = {
    record,
    recipients: [...groups.values(), ...plugins.recipients],
    available,
    blocked: [...new Set(blocked)],
    missing,
    reviewId,
  };
  if (plugins.refs.length) activePlugins.set(card, plugins.refs);
  return { config, card, recipientIds, ...(plugins.refs.length ? { plugins } : {}) };
}

export function resolveProfile(
  record: ProfileRecord,
  context: ProfileContext,
  index: readonly InstalledPlugin[] = pluginIndex(context),
): ReviewedProfile {
  const local = inventory(context, record);
  const result = resolve(record, context, local, models(context, record.spec.target), index);
  const mcp = new Map<string, string>();
  for (const ref of result.card.available) {
    if (ref.kind !== "mcp") continue;
    const stamp = local.revisions.get(componentKey(ref));
    if (stamp) mcp.set(ref.name, stamp);
  }
  const selected = new Set(result.card.record.spec.delegates);
  const delegates = Object.fromEntries(
    Object.entries(local.agents).filter(([name]) => selected.has(name)),
  );
  return { ...result, sources: { root: context.root, mcp, delegates } };
}

export function profileCatalog(
  records: ProfileRecord[],
  context: ProfileContext,
  index: readonly InstalledPlugin[] = pluginIndex(context),
): ProfileCatalog {
  const local = inventory(context);
  const info = models(context);
  return {
    cards: records.map((record) => resolve(record, context, local, info, index).card),
    components: [...local.components.values()],
    delegates: Object.keys(local.agents).sort(),
    providers: info.providers,
  };
}
