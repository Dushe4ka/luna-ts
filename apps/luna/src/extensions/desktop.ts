/** Операции Desktop с установленными расширениями без запуска агента или MCP. */
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadMcpConfig, type McpServerSpec, shlexSplit, userConfigDir } from "@luna/core";
import type { ExtensionChange, ExtensionItem } from "@luna/protocol";
import { LunaConfigError } from "../config/credentials.ts";
import { withFileLock } from "../config/files.ts";
import { isRemoteSource, OFFLINE_SKILLS_REFUSAL } from "../offline.ts";
import { addMcpServer, mcpFiles } from "./mcp.ts";
import { installSkill, listSkills } from "./skills.ts";
import { setEnabled, switches } from "./switches.ts";

type Env = Record<string, string | undefined>;

export function extensionItems(workdir: string, env: Env): ExtensionItem[] {
  try {
    const enabled = switches(workdir, env);
    const items: ExtensionItem[] = [];
    const add = (kind: ExtensionItem["kind"], scope: ExtensionItem["scope"], name: string) => {
      const active = enabled({ kind, scope, name });
      items.push({ kind, scope, name, enabled: active, shadowed: false });
    };
    for (const [scope, name] of listSkills(workdir, env))
      add("skill", scope === "project" ? "project" : "user", name);
    const files = mcpFiles(workdir, env);
    for (const scope of ["user", "project"] as const) {
      for (const name of Object.keys(loadMcpConfig([files[scope === "user" ? 0 : 1]], {})))
        add("mcp", scope, name);
    }
    const project = new Set(
      items.filter((i) => i.scope === "project").map((i) => `${i.kind}/${i.name}`),
    );
    for (const item of items) {
      item.shadowed = item.scope === "user" && project.has(`${item.kind}/${item.name}`);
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
  { scope, mode, value }: Extract<ExtensionChange, { action: "connect" }>,
): McpServerSpec {
  if (mode === "url") {
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password)
      throw new Error("Invalid MCP URL");
    return { type: "http", url: value };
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
    return { command: "fastmcp", args: ["run", script] };
  }
  const [command, ...args] = shlexSplit(value);
  if (!command?.trim()) throw new Error("Missing MCP command");
  return { command, args };
}

export async function applyExtension(
  workdir: string,
  env: Env,
  change: ExtensionChange,
  offline: boolean,
): Promise<void> {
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
    if (!/^[\w.-]+$/.test(change.name)) throw new Error("Invalid MCP name");
    const spec = serverSpec(workdir, env, change);
    withFileLock(resolve(userConfigDir(env), "desktop-mcp.lock"), () => {
      const path = mcpFiles(workdir, env)[project ? 1 : 0];
      if (Object.hasOwn(loadMcpConfig([path], {}), change.name)) throw new Error("Duplicate MCP");
      addMcpServer(change.name, spec, { project, workdir, env });
    });
  } catch {
    throw new LunaConfigError("Cannot change extension");
  }
}
