import { randomUUID } from "node:crypto";
import { discover, loadBody, type Tool } from "@luna/core";
import type { AutomationCard } from "@luna/protocol";
import { builtinSkills } from "../../extensions/builtin-skills.ts";
import { mcpRevision, methodRevision } from "../../extensions/mcp.ts";
import { skillDirs } from "../../extensions/skills.ts";
import { mainPlugins } from "../../plugins/bindings.ts";
import { readBinding } from "../../profiles/binding.ts";
import { componentKey, inventory } from "../../profiles/inventory.ts";
import { resolveProfile } from "../../profiles/resolve.ts";
import type { ServerState } from "../app.ts";
import { pluginCatalogContext } from "../plugins.ts";
import { isChatSession } from "../runtime.ts";
import { sessionThread } from "../session-threads.ts";
import { blockLibrary, libraryCards } from "./library.ts";

export type ActionSource = {
  id: string;
  name: string;
  kind: "plugin" | "mcp" | "skill";
  revision: string;
  profile: string;
  sessionId: string;
  unavailable?: string;
};
export type ToolBinding = { source: string; name: string; schema: string; generation: string };
export type BlockDescriptor = AutomationCard & {
  binding?: ToolBinding;
  parameters?: Tool["spec"]["parameters"];
};
export type AccessContext = { sources: readonly ActionSource[] };
type Method = { name: string; schema: string; parameters: Tool["spec"]["parameters"] };
const cache = new Map<string, { generation: string; methods: Method[] }>();
export const sourceKey = (s: ActionSource) => mcpRevision(s);
export function forgetMethods(s: ActionSource) {
  cache.delete(sourceKey(s));
}
export function rememberMethods(s: ActionSource, tools: readonly Tool[]) {
  if (
    s.unavailable ||
    s.kind === "skill" ||
    !tools.length ||
    tools.length > 256 ||
    new Set(tools.map((t) => t.name)).size !== tools.length
  ) {
    forgetMethods(s);
    throw Error("Недоступное подключение");
  }
  const methods = tools.map((t) => ({
    name: t.name,
    schema: methodRevision(t),
    parameters: structuredClone(t.spec.parameters),
  }));
  if (Buffer.byteLength(JSON.stringify(methods)) > 262144) {
    forgetMethods(s);
    throw Error("Слишком большая схема");
  }
  const key = sourceKey(s);
  const prior = cache.get(key);
  const generation =
    prior && mcpRevision({ methods: prior.methods }) === mcpRevision({ methods })
      ? prior.generation
      : randomUUID();
  cache.delete(key);
  if (cache.size >= 128) cache.delete(cache.keys().next().value ?? "");
  cache.set(key, { generation, methods });
}

export function catalog({ sources }: AccessContext): BlockDescriptor[] {
  const entries: BlockDescriptor[] = [];
  for (const s of sources) {
    const source = sourceKey(s);
    const skill = s.kind === "skill";
    const base = {
      type: `action.${source}`,
      version: 1,
      title: s.name,
      category: skill ? "Навыки" : s.kind === "plugin" ? "Мои плагины" : "MCP",
      trigger: false,
      ports: ["out"],
      requires: skill ? ["model"] : ["tool", "connection"],
    };
    const known = !s.unavailable && cache.get(source);
    if (!known) {
      entries.push({
        ...base,
        ...(s.unavailable
          ? { unavailable: s.unavailable }
          : skill
            ? {}
            : { unavailable: "Получить действия" }),
      });
      continue;
    }
    for (const { name, schema, parameters } of known.methods) {
      const binding = { source, name, schema, generation: known.generation };
      entries.push({
        ...base,
        title: `${s.name} · ${name}`,
        type: `action.${mcpRevision(binding)}`,
        binding,
        parameters: structuredClone(parameters),
      });
    }
  }
  return entries;
}

/** Локальный снимок без сборки агента, запросов к MCP и чтения тела методов. */
export function actionSources(state: ServerState, sessionId: string): ActionSource[] {
  const snapshot = pluginCatalogContext(state, sessionId);
  if (!snapshot) return [];
  const { info, context, index } = snapshot;
  if (
    !isChatSession(info) ||
    info.meta.forkStatePending ||
    sessionThread(info)?.deletedAt !== undefined
  )
    return [];
  const bound = readBinding(info.meta);
  const resolved = bound ? resolveProfile(bound.record, context, index) : undefined;
  if (
    resolved &&
    (resolved.card.reviewId !== bound?.reviewId ||
      resolved.card.blocked.length ||
      resolved.card.missing.length)
  )
    return [];
  const plugins = resolved ? resolved.plugins : mainPlugins(context);
  const profile = mcpRevision({
    review: resolved?.card.reviewId ?? "main",
    root: context.root,
    policy: state.environment.policyFingerprint,
    offline: context.config.offline,
  });
  const sources: ActionSource[] = [];
  for (const { card, digest } of index) {
    for (const part of card.parts) {
      if (part.kind !== "mcp" && part.kind !== "skill") continue;
      const active = plugins?.parts.find(
        (b) => b.item.card.id === card.id && b.part.kind === part.kind && b.part.name === part.name,
      );
      const revision = mcpRevision({
        digest,
        revision: card.revision,
        package: plugins?.revision,
        recipient: active?.recipient,
        login: active?.login,
      });
      sources.push({
        profile,
        sessionId,
        id: JSON.stringify([card.id, part.kind, part.name]),
        name: `${card.name} · ${part.name}`,
        revision,
        kind: part.kind === "skill" ? "skill" : "plugin",
        ...(!active || plugins?.blocked.length || plugins?.missing.length
          ? { unavailable: "Проверьте права плагина в профиле" }
          : {}),
      });
    }
  }
  const local = inventory(context, bound?.record);
  const skills = new Map<string, string>();
  for (const dir of skillDirs(context.root ?? info.workdir, state.env)) {
    if (!context.root && dir.scope === "project") continue;
    for (const skill of discover([dir])) {
      const id = componentKey({ kind: "skill", name: skill.name, scope: dir.scope });
      if (local.components.has(id))
        skills.set(id, mcpRevision({ body: loadBody(skill.name, [dir]) }));
    }
  }
  for (const skill of builtinSkills)
    skills.set(
      componentKey({ kind: "skill", scope: "builtin", name: skill.name }),
      mcpRevision({ skill }),
    );
  for (const [id, ref] of local.components) {
    if (ref.kind !== "mcp" && ref.kind !== "skill") continue;
    if (resolved && !resolved.card.available.some((r) => componentKey(r) === id)) continue;
    const revision = local.revisions.get(id) ?? skills.get(id);
    const issue = ref.issue ?? (!revision ? "Проверьте подключение" : undefined);
    sources.push({
      profile,
      sessionId,
      id,
      name: ref.name,
      kind: ref.kind,
      revision: revision ?? "unknown",
      ...(issue ? { unavailable: issue } : {}),
    });
  }
  return sources;
}
export function dynamicCards(state: ServerState, sessionId: string): AutomationCard[] {
  const info = state.log.info(sessionId);
  if (
    !info ||
    !isChatSession(info) ||
    info.meta.forkStatePending ||
    sessionThread(info)?.deletedAt !== undefined ||
    state.runtimes.deleting.has(sessionId)
  )
    return [];
  const cards = catalog({ sources: actionSources(state, sessionId) }).map(
    ({ binding: _binding, parameters: _parameters, ...card }) => card,
  );
  return [...cards, ...libraryCards(blockLibrary(state, sessionId))];
}
