import {
  builtinEnv,
  discover,
  loadMcpConfig,
  loadSubagents,
  type McpServerSpec,
  type SubagentSpec,
  transportOf,
} from "@luna/core";
import { ComponentRef, type ProfileCatalog, type ProfileRecord, ProfileRef } from "@luna/protocol";
import { isLocalUrl } from "../config/url.ts";
import { mcpFiles, mcpRevision } from "../extensions/mcp.ts";
import { piProgramStatus } from "../extensions/pi-discovery.ts";
import { piPack, piSpec } from "../extensions/pi-pack.ts";
import { hasProfile, serviceProfile } from "../extensions/service.ts";
import { skillDirs } from "../extensions/skills.ts";
import { subagentFiles } from "../extensions/subagents.ts";
import { switches } from "../extensions/switches.ts";
import { offlineLauncher } from "../offline.ts";
import { installed } from "../plugins/store.ts";
import type { ProfileContext } from "./resolve.ts";

type Item = ProfileCatalog["components"][number];
export const conflict = "конфликт источников";
const setup = "нужна настройка";
export const componentKey = ({ kind, scope, name }: ComponentRef) =>
  JSON.stringify([kind, scope, name]);
export const isMain = (record: ProfileRecord) =>
  record.ref.scope === "builtin" && record.ref.id === "main";

function mcpIssue(name: string, spec: McpServerSpec, offline: boolean, project: boolean) {
  try {
    if (/\$\{[a-zA-Z_][a-zA-Z_0-9]*\}/.test(JSON.stringify(spec))) return setup;
    if (transportOf(name, spec) === "stdio") {
      if (typeof spec.command !== "string" || !spec.command.trim()) return setup;
      const dlx = Array.isArray(spec.args) && spec.args[0] === "dlx";
      if (offline && offlineLauncher(dlx ? `${spec.command} dlx` : spec.command))
        return "запрещён в офлайне запуск загрузчика пакетов";
    } else {
      if (typeof spec.url !== "string") return setup;
      const url = new URL(spec.url);
      if (!/^https?:$/.test(url.protocol) || url.username || url.password) return setup;
      if (offline && project && !isLocalUrl(spec.url))
        return "запрещён в офлайне без подтверждения адреса";
    }
  } catch {
    return setup;
  }
  return undefined;
}

type Source = ComponentRef["kind"] | "delegate";

/** Один снимок на запрос каталога. В личном режиме проектные файлы не открываются. */
export function inventory(
  { config, root, env }: ProfileContext,
  record?: ProfileRecord,
  pack = piPack,
) {
  const all = !record || isMain(record);
  // В изолированной задаче описания и переключатели принадлежат исходному проекту.
  const workdir = root ?? config.workdir;
  const components = new Map<string, Item>();
  const revisions = new Map<string, string>();
  const errors = new Map<Source, string>();
  let agents: Record<string, SubagentSpec> = {};
  if (all || record?.spec.delegates.length) {
    try {
      agents = loadSubagents(subagentFiles(workdir, env).slice(0, root === null ? 1 : 2));
      for (const name of Object.keys(agents)) {
        if (ProfileRef.shape.id.safeParse(name).data !== name) {
          delete agents[name];
          errors.set("delegate", "Недопустимое имя исполнителя");
        }
      }
    } catch {
      errors.set("delegate", "Нужна настройка исполнителей");
    }
  }
  const needs = (kind: ComponentRef["kind"]) =>
    all || record?.spec.components.some((ref) => ref.kind === kind);
  const result = { components, revisions, agents, errors };
  if (!needs("skill") && !needs("mcp")) return result;
  let enabled: ReturnType<typeof switches>;
  try {
    enabled = switches(workdir, env);
  } catch {
    for (const kind of ["skill", "mcp"] as const) errors.set(kind, "Нужна настройка расширений");
    return result;
  }
  const add = (ref: ComponentRef, issue?: string) => {
    if (ComponentRef.shape.name.safeParse(ref.name).data !== ref.name) {
      errors.set(ref.kind, "Недопустимое имя расширения");
      return;
    }
    const reason = issue === conflict || enabled(ref) ? issue : "выключен";
    components.set(componentKey(ref), reason ? { ...ref, issue: reason } : ref);
  };
  if (needs("skill")) {
    for (const { name } of pack?.skills ?? []) add({ kind: "skill", scope: "builtin", name });
    try {
      for (const dir of skillDirs(workdir, env)) {
        if (root === null && dir.scope === "project") continue;
        for (const { name } of discover([dir])) add({ kind: "skill", scope: dir.scope, name });
      }
    } catch {
      errors.set("skill", "Нужна настройка навыков");
    }
  }
  if (needs("mcp")) {
    const saved = pack?.service && hasProfile(env, pack.service) ? pack.service : null;
    const [user, project] = mcpFiles(workdir, env);
    for (const scope of ["user", "project"] as const) {
      if (root === null && scope === "project") continue;
      try {
        const servers = loadMcpConfig([scope === "user" ? user : project], env);
        for (const [name, spec] of Object.entries(servers)) {
          const ref = { kind: "mcp", scope, name } as const;
          add(
            ref,
            name === saved?.name
              ? conflict
              : mcpIssue(name, spec, config.offline, scope === "project"),
          );
          revisions.set(componentKey(ref), mcpRevision(spec));
        }
      } catch {
        errors.set("mcp", "Нужна настройка MCP");
      }
    }
    for (const { name } of pack?.servers ?? []) {
      if (!pack) continue;
      const ref = { kind: "mcp", scope: "builtin", name } as const;
      if (!enabled(ref)) {
        add(ref);
        continue;
      }
      try {
        const spec =
          saved && saved.name === name
            ? serviceProfile({ root: pack.root, service: saved }, env).spec()
            : piSpec(pack.root, name, env, builtinEnv(user, name, env), pack.service);
        const paths = spec.env as ProfileContext["env"];
        const incomplete =
          name === "ida" || name === "wireshark"
            ? piProgramStatus(name, paths) === "missing"
            : !saved;
        add(ref, incomplete ? setup : undefined);
        revisions.set(componentKey(ref), mcpRevision(spec));
      } catch {
        add(ref, setup);
      }
    }
  }
  return result;
}

/** Индекс прав отделён от автоматического списка обычных расширений Main. */
export function pluginIndex({ env, root }: ProfileContext) {
  return env.LUNA_DISABLE_PLUGINS === "1" ? [] : installed({ env, root, sessionId: "" });
}
