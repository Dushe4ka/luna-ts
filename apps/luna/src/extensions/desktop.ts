/** Операции Desktop с установленными расширениями без запуска агента или MCP. */
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  addServer,
  McpRevisionConflict,
  type McpServerSpec,
  mcpRevisions,
  shlexSplit,
  userConfigDir,
} from "@luna/core";
import { ExtensionChange, type ExtensionItem } from "@luna/protocol";
import { LunaConfigError } from "../config/credentials.ts";
import { withFileLock } from "../config/files.ts";
import { isRemoteSource, OFFLINE_SKILLS_REFUSAL } from "../offline.ts";
import { builtinItems } from "./builtins.ts";
import { mcpFiles } from "./mcp.ts";
import { piPack } from "./pi-pack.ts";
import { hasProfile } from "./service.ts";
import { installSkill, listSkills } from "./skills.ts";
import { setEnabled, switches } from "./switches.ts";

type Env = Record<string, string | undefined>;

export function extensionItems(workdir: string, env: Env): ExtensionItem[] {
  try {
    const enabled = switches(workdir, env);
    const items: ExtensionItem[] = [];
    const add = (kind: ExtensionItem["kind"], scope: ExtensionItem["scope"], name: string) => {
      const active = enabled({ kind, scope, name });
      const item: ExtensionItem = { kind, scope, name, enabled: active, shadowed: false };
      items.push(item);
      return item;
    };
    for (const [scope, name] of listSkills(workdir, env))
      add("skill", scope === "project" ? "project" : "user", name);
    const files = mcpFiles(workdir, env);
    for (const scope of ["user", "project"] as const) {
      for (const [name, revision] of mcpRevisions(files[scope === "user" ? 0 : 1]))
        add("mcp", scope, name).revision = revision;
    }
    const project = new Set(
      items.filter((i) => i.scope === "project").map((i) => `${i.kind}/${i.name}`),
    );
    const preferred =
      piPack?.service && hasProfile(env, piPack.service) ? piPack.service.name : null;
    for (const item of items) {
      item.shadowed =
        (item.kind === "mcp" && item.name === preferred) ||
        (item.scope === "user" && project.has(`${item.kind}/${item.name}`));
      if (item.kind === "mcp") item.status = item.enabled && !item.shadowed ? "pending" : "offline";
    }
    return items;
  } catch {
    throw new LunaConfigError("Cannot read extensions");
  }
}

function serverSpec(
  workdir: string,
  env: Env,
  { scope, mode, value, args: argv, refs }: Extract<ExtensionChange, { action: "connect" }>,
): McpServerSpec {
  const bindings = Object.fromEntries(
    Object.entries(refs ?? {}).map(([key, name]) => [key, `\${${name}}`]),
  );
  const extra = refs ? { [mode === "url" ? "headers" : "env"]: bindings } : {};
  if (mode === "url") {
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password)
      throw new Error("Invalid MCP URL");
    return { type: "http", url: value, ...extra };
  }
  if (mode === "fastmcp") {
    if (value.startsWith("-")) throw new Error("Invalid FastMCP script");
    // Пользовательский сервер работает в разных cwd. Привязываем скрипт
    // к проекту, в котором пользователь подтвердил подключение.
    const script = /^~[/]/.test(value)
      ? resolve(env.HOME || env.USERPROFILE || homedir(), value.slice(2))
      : scope === "user"
        ? resolve(workdir, value)
        : value;
    return { command: "fastmcp", args: ["run", script, ...(argv ?? [])], ...extra };
  }
  if (argv !== undefined) return { command: value, args: argv, ...extra };
  const [command, ...args] = shlexSplit(value);
  if (!command?.trim()) throw new Error("Missing MCP command");
  return { command, args, ...extra };
}

export async function applyExtension(
  workdir: string,
  env: Env,
  change: ExtensionChange,
  offline: boolean,
): Promise<void> {
  if (change.action === "builtin") {
    const item = builtinItems(workdir, env, extensionItems(workdir, env)).find(
      (i) => i.kind === change.kind && i.name === change.name,
    );
    if (!item || (change.enabled && item.shadowed))
      throw new LunaConfigError("Unknown or shadowed built-in extension");
    setEnabled(workdir, env, { ...change, scope: "builtin" }, change.enabled);
    return;
  }
  const project = change.scope === "project";
  const local = change.action === "install" && !isRemoteSource(change.value, workdir);
  if (change.action === "install" && offline && !local)
    throw new LunaConfigError(OFFLINE_SKILLS_REFUSAL);
  try {
    if (change.action === "install") {
      const source = /^file:\/\//i.test(change.value)
        ? fileURLToPath(change.value)
        : /^~[\\/]/.test(change.value)
          ? resolve(env.HOME || env.USERPROFILE || homedir(), change.value.slice(2))
          : local
            ? resolve(workdir, change.value)
            : change.value;
      await installSkill(source, { project, workdir, env, createOnly: true, localFolder: local });
      return;
    }
    if (change.action === "toggle") {
      if (
        !extensionItems(workdir, env).some(
          (i) => i.kind === change.kind && i.name === change.name && i.scope === change.scope,
        )
      )
        throw new Error("Unknown extension");
      setEnabled(workdir, env, change, change.enabled);
      return;
    }
    const parsed = ExtensionChange.parse(change);
    if (parsed.action !== "connect" || !/^[\w.-]+$/.test(parsed.name))
      throw new Error("Invalid MCP name");
    const spec = serverSpec(workdir, env, parsed);
    withFileLock(resolve(userConfigDir(env), "desktop-mcp.lock"), () => {
      const path = mcpFiles(workdir, env)[project ? 1 : 0];
      addServer(path, parsed.name, spec, {
        ...(project ? { root: resolve(workdir) } : {}),
        expectedRevision: parsed.replaceRevision ?? null,
      });
    });
  } catch (error) {
    if (
      error instanceof McpRevisionConflict &&
      change.action === "connect" &&
      change.replaceRevision !== undefined
    )
      throw error;
    throw new LunaConfigError("Cannot change extension");
  }
}
