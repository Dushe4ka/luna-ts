import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
  type AutomationDefinition,
  AutomationStoreError,
  discover,
  loadBody,
  type Tool,
} from "@luna/core";
import type { AutomationCard } from "@luna/protocol";
import { builtinSkills } from "../../extensions/builtin-skills.ts";
import { mcpRevision, methodRevision } from "../../extensions/mcp.ts";
import { effectiveBuiltin } from "../../extensions/skill-editor.ts";
import { skillDirs } from "../../extensions/skills.ts";
import { mainPlugins } from "../../plugins/bindings.ts";
import { readBinding } from "../../profiles/binding.ts";
import { componentKey, inventory } from "../../profiles/inventory.ts";
import { resolveProfile } from "../../profiles/resolve.ts";
import type { ServerState } from "../app.ts";
import { sensitiveEventText } from "../events/sensitive.ts";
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
  packageId?: string;
  partName?: string;
};
export type ToolBinding = { source: string; name: string; schema: string; generation: string };
export type BlockDescriptor = AutomationCard & {
  binding?: ToolBinding;
  parameters?: Tool["spec"]["parameters"] | undefined;
};
export type AccessContext = { sources: readonly ActionSource[] };
type Method = { name: string; schema: string; parameters: Tool["spec"]["parameters"] };
type MethodSet = { generation: string; methods: Method[] };
const cache = new Map<string, MethodSet>();
const limit = 128;
const maxBytes = 262144;
function put(key: string, entry: MethodSet) {
  cache.delete(key);
  if (cache.size >= limit) cache.delete(cache.keys().next().value ?? "");
  cache.set(key, entry);
}

/** В журнал попадает только форма метода и отпечатки. Адрес, ключи и процессы не сохраняются. */
const initialized = new WeakSet<Database>();
function initMethodCache(db: Database) {
  if (initialized.has(db)) return;
  db.run(`CREATE TABLE IF NOT EXISTS automation_methods(
 source TEXT PRIMARY KEY, sessionId TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
 generation TEXT NOT NULL, methods TEXT NOT NULL)`);
  const rows = db
    .query<{ source: string; generation: string; methods: string }, [number, number]>(
      "SELECT source,generation,methods FROM automation_methods WHERE length(CAST(methods AS BLOB))<=? ORDER BY rowid DESC LIMIT ?",
    )
    .all(maxBytes, limit);
  for (const row of rows.reverse()) {
    try {
      const methods: Method[] = JSON.parse(row.methods);
      if (
        Array.isArray(methods) &&
        methods.length <= 256 &&
        methods.every(
          (m) =>
            typeof m?.name === "string" &&
            typeof m.schema === "string" &&
            m.parameters &&
            typeof m.parameters === "object",
        )
      )
        put(row.source, { generation: row.generation, methods });
    } catch {
      /* Повреждённый кеш требует явного обновления. */
    }
  }
  // An enclosing transaction can still roll back creation of automation_methods.
  if (!db.inTransaction) initialized.add(db);
}

function persistMethods(state: ServerState, source: ActionSource) {
  const key = sourceKey(source);
  const entry = cache.get(key);
  state.log.automationStore((db) => {
    db.transaction(() => {
      db.query("DELETE FROM automation_methods WHERE source=?").run(key);
      if (!entry) return;
      db.query(
        "INSERT INTO automation_methods(source,sessionId,generation,methods) VALUES(?,?,?,?)",
      ).run(key, source.sessionId, entry.generation, JSON.stringify(entry.methods));
      db.query(
        "DELETE FROM automation_methods WHERE rowid IN (SELECT rowid FROM automation_methods ORDER BY rowid DESC LIMIT -1 OFFSET ?)",
      ).run(limit);
    }).immediate();
  });
}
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
  methods.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const serialized = JSON.stringify(methods);
  if (Buffer.byteLength(serialized) > maxBytes || sensitiveEventText(serialized)) {
    forgetMethods(s);
    throw Error("Недопустимая схема");
  }
  const key = sourceKey(s);
  const prior = cache.get(key);
  const generation =
    prior && mcpRevision({ methods: prior.methods }) === mcpRevision({ methods })
      ? prior.generation
      : randomUUID();
  put(key, { generation, methods });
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
export function extensionSnapshot(state: ServerState, sessionId: string) {
  const snapshot = pluginCatalogContext(state, sessionId);
  if (!snapshot) return;
  const { info, context, index } = snapshot;
  if (
    !isChatSession(info) ||
    info.meta.forkStatePending ||
    sessionThread(info)?.deletedAt !== undefined
  )
    return;
  const bound = readBinding(info.meta);
  const resolved = bound ? resolveProfile(bound.record, context, index) : undefined;
  if (
    resolved &&
    (resolved.card.reviewId !== bound?.reviewId ||
      resolved.card.blocked.length ||
      resolved.card.missing.length)
  )
    return;
  const plugins = resolved ? resolved.plugins : mainPlugins(context);
  return { ...snapshot, bound, resolved, plugins };
}
export function actionSources(state: ServerState, sessionId: string): ActionSource[] {
  const snapshot = extensionSnapshot(state, sessionId);
  if (!snapshot) return [];
  // A saved draft can be opened before the first workflow starts a worker.
  state.log.automationStore(initMethodCache);
  const { info, context, index, bound, resolved, plugins } = snapshot;
  const profile = mcpRevision({
    installation: state.environment.profileFingerprint,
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
        packageId: card.id,
        partName: part.name,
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
      mcpRevision({ body: effectiveBuiltin(skill, state.env).body }),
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
function actionCards(state: ServerState, sessionId: string) {
  return catalog({ sources: actionSources(state, sessionId) }).map(
    ({ binding: _binding, ...card }) => card,
  );
}

export function dynamicCards(
  state: ServerState,
  sessionId: string,
): Omit<BlockDescriptor, "binding">[] {
  const info = state.log.info(sessionId);
  if (
    !info ||
    !isChatSession(info) ||
    info.meta.forkStatePending ||
    sessionThread(info)?.deletedAt !== undefined ||
    state.runtimes.deleting.has(sessionId)
  )
    return [];
  return [...actionCards(state, sessionId), ...libraryCards(blockLibrary(state, sessionId))];
}

export function extensionDefinitions(
  state: ServerState,
  sessionId: string,
): AutomationDefinition[] {
  return actionCards(state, sessionId)
    .filter((c) => !c.unavailable)
    .map(({ parameters: _parameters, unavailable: _unavailable, ...card }) => ({
      ...card,
      outputs: { value: { type: "any" } },
    }));
}

export function resolveAction(state: ServerState, sessionId: string, type: string) {
  for (const source of actionSources(state, sessionId)) {
    if (source.unavailable) continue;
    const card = catalog({ sources: [source] }).find((c) => c.type === type && !c.unavailable);
    if (card) return { source, card };
  }
  throw new AutomationStoreError(422, "extension_unavailable");
}

/** Только по явному запросу пользователя. Принимает также тип уже известного метода. */
export async function refreshActions(
  state: ServerState,
  sessionId: string,
  type: string,
  signal: AbortSignal,
) {
  const source = actionSources(state, sessionId).find(
    (s) =>
      !s.unavailable &&
      s.kind !== "skill" &&
      (type === `action.${sourceKey(s)}` || catalog({ sources: [s] }).some((c) => c.type === type)),
  );
  if (!source) throw new AutomationStoreError(422, "extension_unavailable");
  try {
    const { withExtension } = await import("./tools.ts");
    await withExtension(
      state,
      source,
      AbortSignal.any([signal, AbortSignal.timeout(30000)]),
      async ({ connect, active }) => {
        const tools = await connect();
        if (!active()) throw Error();
        rememberMethods(source, tools);
        persistMethods(state, source);
      },
    );
    return dynamicCards(state, sessionId);
  } catch {
    forgetMethods(source);
    persistMethods(state, source);
    throw new AutomationStoreError(422, "extension_unavailable");
  }
}
