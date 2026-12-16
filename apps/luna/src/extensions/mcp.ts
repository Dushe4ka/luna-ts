/**
 * Где приложение держит конфиг MCP-серверов (Claude-совместимый `mcp.json`) — порт
 * `PY/luna/extensions/mcp.py`. Подключение к серверам и их инструменты — `McpManager` ядра.
 */
import { join, resolve } from "node:path";
import {
  addServer,
  builtinEnv,
  envRedactions,
  loadMcpConfig,
  McpConfigError,
  McpJsonError,
  type McpServerSpec,
  removeServer,
  userConfigDir,
} from "@luna/core";
import { LunaConfigError } from "../config/credentials.ts";
import { builtinMcp } from "./builtins.ts";
import { piPack, piSpec } from "./pi-pack.ts";
import { hasProfile, serviceProfile } from "./service.ts";
import { switches } from "./switches.ts";

type Env = Record<string, string | undefined>;

/** Пользовательский `<config>/mcp.json`, затем проектный `<workdir>/.luna/mcp.json`. */
export function mcpFiles(workdir: string, env: Env): [string, string] {
  return [join(userConfigDir(env), "mcp.json"), join(resolve(workdir), ".luna", "mcp.json")];
}

/** Слитая карта `mcpServers` с развёрнутыми `${VAR}` (проектный побеждает). */
export function loadMcp(workdir: string, env: Env): Record<string, McpServerSpec> {
  return mcpSnapshot(workdir, env).servers;
}

/** Учитывать проектные имена и при горячем добавлении пользовательского сервера. */
export function mcpSnapshot(
  workdir: string,
  env: Env,
  enabled = switches(workdir, env),
  trusted = true,
) {
  try {
    const [user, project] = mcpFiles(workdir, env);
    const local = trusted ? loadMcpConfig([project], env) : {};
    const merged = { ...loadMcpConfig([user], env), ...local };
    const saved = piPack?.service && hasProfile(env, piPack.service) ? piPack.service : null;
    if (saved) {
      delete merged[saved.name];
      delete local[saved.name];
    }
    const configured = new Set(Object.keys(merged));
    for (const name of configured) {
      const scope = Object.hasOwn(local, name) ? "project" : "user";
      if (!enabled({ kind: "mcp", scope, name })) delete merged[name];
    }
    for (const { name } of builtinMcp) {
      if (configured.has(name) || !enabled({ scope: "builtin", kind: "mcp", name })) continue;
      if (!piPack) continue;
      if (saved && name === saved.name) {
        try {
          merged[name] = serviceProfile({ root: piPack.root, service: saved }, env).spec();
        } catch {
          /* Нельзя прочитать профиль — не запускать и не подменять одноимённым сервером. */ continue;
        }
      } else {
        merged[name] = piSpec(piPack.root, name, env, builtinEnv(user, name, env));
      }
      configured.add(name);
    }
    return { servers: merged, configured, projectNames: new Set(Object.keys(local)) };
  } catch (err) {
    if (err instanceof McpConfigError) throw new LunaConfigError(err.message);
    throw err;
  }
}

/** Развёрнутые значения `${VAR}` конфига → `"${VAR}"`; ошибка чтения — пустая карта. */
export function mcpRedactions(workdir: string, env: Env): Map<string, string> {
  try {
    return envRedactions(mcpFiles(workdir, env), env);
  } catch (err) {
    if (err instanceof McpConfigError) return new Map();
    throw err;
  }
}

export interface McpTarget {
  /** Проектный файл вместо пользовательского. */
  project?: boolean;
  workdir: string;
  env: Env;
}

/** Битый JSON — текст Python (`Invalid JSON in <path>: …`); прочие ошибки — как есть. */
function configError(err: unknown): unknown {
  if (err instanceof McpJsonError) {
    return new LunaConfigError(`Invalid JSON in ${err.path}: ${err.detail}`);
  }
  if (err instanceof McpConfigError) return new LunaConfigError(err.message);
  return err;
}

/** Записать `spec` в `mcpServers.<name>` пользовательского или проектного файла. */
export function addMcpServer(name: string, spec: McpServerSpec, target: McpTarget): string {
  const path = mcpFiles(target.workdir, target.env)[target.project ? 1 : 0];
  try {
    // проектный файл — безопасным писателем проекта (ссылки наружу не проходят)
    return addServer(path, name, spec, target.project ? { root: resolve(target.workdir) } : {});
  } catch (err) {
    throw configError(err);
  }
}

/** Удалить `mcpServers.<name>`; `true` — был. */
export function removeMcpServer(name: string, target: McpTarget): boolean {
  const path = mcpFiles(target.workdir, target.env)[target.project ? 1 : 0];
  try {
    return removeServer(path, name, target.project ? { root: resolve(target.workdir) } : {});
  } catch (err) {
    throw configError(err);
  }
}
