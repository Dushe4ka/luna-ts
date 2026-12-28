/**
 * Где приложение держит конфиг MCP-серверов (Claude-совместимый `mcp.json`) — порт
 * `PY/luna/extensions/mcp.py`. Подключение к серверам и их инструменты — `McpManager` ядра.
 */
import { createHash } from "node:crypto";
import { accessSync, closeSync, constants, openSync, readSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
  addServer,
  assertLaunch,
  builtinEnv,
  canonicalPath,
  envRedactions,
  isWithin,
  loadMcpConfig,
  McpConfigError,
  McpJsonError,
  type McpServerSpec,
  type PluginPolicy,
  removeServer,
  userConfigDir,
} from "@luna/core";
import type { PluginPart } from "@luna/protocol";
import { LunaConfigError } from "../config/credentials.ts";
import type { RuntimeParts } from "../plugins/runtime.ts";
import { allowsComponent } from "../profiles/capabilities.ts";
import type { ResolvedProfile } from "../profiles/resolve.ts";
import { builtinMcp } from "./builtins.ts";
import { piPack, piSpec } from "./pi-pack.ts";
import { hasProfile, serviceProfile } from "./service.ts";
import { switches } from "./switches.ts";

type Env = Record<string, string | undefined>;

/** JSON с ключами по порядку: равенство описаний серверов без учёта порядка ключей. */
export function canonicalMcp(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    typeof v === "object" && v !== null && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : v,
  );
}

/** Одно и то же сопоставление при проверке адреса и при запуске, независимо от порядка страниц. */
export function toolFingerprint(
  tools: readonly {
    name: string;
    describe?: (args: Record<string, unknown>) => string;
    spec: { parameters: Record<string, unknown> };
  }[],
) {
  return mcpRevision({
    tools: tools
      .map((t) => [t.name, t.describe?.({}) ?? t.name, t.spec.parameters] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  });
}
export function mcpRevision(spec: McpServerSpec) {
  return createHash("sha256").update(canonicalMcp(spec)).digest("hex");
}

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
  profile?: ResolvedProfile,
  plugins?: RuntimeParts,
) {
  try {
    const [user, project] = mcpFiles(workdir, env);
    const from = (path: string, scope: "user" | "project"): Record<string, McpServerSpec> => {
      if (!profile) return loadMcpConfig([path], env);
      const selected = new Set(
        profile.card.available
          .filter(
            (ref) =>
              ref.kind === "mcp" &&
              ref.scope === scope &&
              allowsComponent(ref, profile) &&
              enabled(ref),
          )
          .map((ref) => ref.name),
      );
      if (!selected.size) return {};
      return Object.fromEntries(
        Object.entries(loadMcpConfig([path], env)).filter(([name]) => selected.has(name)),
      );
    };
    const local = trusted ? from(project, "project") : {};
    const merged = { ...from(user, "user"), ...local };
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
      const ref = { scope: "builtin", kind: "mcp", name } as const;
      if (configured.has(name) || (profile && !allowsComponent(ref, profile)) || !enabled(ref))
        continue;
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
    const pluginServers = plugins?.servers ?? [];
    if (pluginServers.some(({ part }) => configured.has(part.name)))
      throw new LunaConfigError("Конфликт имён MCP. Выберите источник.");
    return {
      servers: merged,
      configured,
      projectNames: new Set(Object.keys(local)),
      pluginServers,
    };
  } catch (err) {
    if (err instanceof McpConfigError) throw new LunaConfigError(err.message);
    throw err;
  }
}

/** Развёрнутые значения `${VAR}` конфига → `"${VAR}"`; ошибка чтения — пустая карта. */
export function mcpRedactions(workdir: string, env: Env, project = true): Map<string, string> {
  try {
    return envRedactions(mcpFiles(workdir, env).slice(0, project ? 2 : 1), env);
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

/** Привязать разрешение к фактической программе, а не к первому совпадению в PATH при запуске. */
export function pluginLaunch(
  dir: string,
  server: NonNullable<PluginPart["server"]>,
  env: Env,
  policy: PluginPolicy,
) {
  const invalid = () => new LunaConfigError("Проверьте программу MCP и разрешение на запуск.");
  const local = (relative: string) => {
    const path = resolve(dir, relative);
    if (!isWithin(path, dir) || !isWithin(canonicalPath(path), canonicalPath(dir))) throw invalid();
    return canonicalPath(path);
  };
  const name = server.command;
  if (!name) throw invalid();
  const cwd = local(server.cwd ?? ".");
  const executable = name.startsWith("./")
    ? local(name)
    : isAbsolute(name)
      ? name
      : env.PATH && Bun.which(name, { PATH: env.PATH, cwd });
  if (!executable || !statSync(executable).isFile() || !statSync(cwd).isDirectory())
    throw invalid();
  const command = canonicalPath(executable);
  accessSync(command, constants.X_OK);
  const args = (server.args ?? []).map((arg) =>
    arg.replace(/^(--?[\w-]+=)?(\.\/.+|\.)$/, (_, flag, path) => (flag ?? "") + local(path)),
  );
  const spec = { type: "stdio", command, cwd, args, ...(server.env ? { env: server.env } : {}) };
  assertLaunch(policy, spec);
  const hash = createHash("sha256");
  const fd = openSync(command, "r");
  try {
    const block = Buffer.allocUnsafe(65536);
    for (let n = readSync(fd, block); n; n = readSync(fd, block)) hash.update(block.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return { spec, fingerprint: mcpRevision({ spec, sha256: hash.digest("hex") }) };
}

/** Помимо JSON Schema фиксируем исходное имя и режим подтверждения метода. */
export function methodRevision(tool: import("@luna/core").Tool) {
  return mcpRevision({
    fingerprint: toolFingerprint([tool]),
    mutating: tool.mutating,
    approval: !!tool.requiresApproval,
  });
}
