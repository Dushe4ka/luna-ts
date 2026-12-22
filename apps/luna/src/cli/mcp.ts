/**
 * `luna mcp list|add|remove|test` (порт `_run_mcp` / `_mcp_probe` из `PY/luna/cli.py`).
 *
 * Отличия от Python, ради безопасности: проектный `.luna/mcp.json` запускает код, поэтому
 * он читается и правится только в доверенной папке — `--project` в недоверенной папке и
 * `test` сервера, который есть только в проектном файле, отказывают текстом `luna run`;
 * `list` и `test` там видят только пользовательский файл. `${VAR}` записи реестра
 * разворачивается и для `test` (в Python запись реестра шла в менеджер как есть), а
 * развёрнутые значения не попадают в предупреждения. Неверный `--json` — `luna: …` и выход 2,
 * а не трассировка.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  envRedactions,
  expandEnv,
  McpManager,
  type McpServerSpec,
  pyRepr,
  specRedactions,
  toAbsPath,
} from "@luna/core";
import { pyTruthy } from "@luna/protocol";
import { type CliDeps, NOT_TRUSTED_MESSAGE, SIGNAL_EXIT } from "../cli.ts";
import { loadConfig } from "../config/config.ts";
import { LunaConfigError } from "../config/credentials.ts";
import { addMcpServer, mcpFiles, mcpSnapshot, removeMcpServer } from "../extensions/mcp.ts";
import { knownMcp, resolveMcp } from "../extensions/registry.ts";
import { switches } from "../extensions/switches.ts";
import { mcpOfflineWarning } from "../offline.ts";
import { resolvePluginPolicy } from "../plugins/policy.ts";
import { isTrusted } from "../trust.ts";
import { VERSION } from "../version.ts";
import { type GroupSpec, parseGroup, splitDdash, usageExit } from "./args.ts";

type Env = Record<string, string | undefined>;

const MCP: GroupSpec = {
  prog: "luna mcp",
  usage: "usage: luna mcp [-h] {list,add,remove,test} ...",
  subs: {
    list: { prog: "luna mcp list", usage: "usage: luna mcp list [-h]" },
    add: {
      prog: "luna mcp add",
      usage: "usage: luna mcp add [-h] [--json JSON_SPEC] [--project] name",
      required: ["name"],
      options: { "--json": { kind: "value" }, "--project": { kind: "flag" } },
    },
    remove: {
      prog: "luna mcp remove",
      usage: "usage: luna mcp remove [-h] [--project] name",
      required: ["name"],
      options: { "--project": { kind: "flag" } },
    },
    test: {
      prog: "luna mcp test",
      usage: "usage: luna mcp test [-h] name",
      required: ["name"],
    },
  },
};

/** Слитые серверы: в доверенной папке — оба файла, иначе только пользовательский. */
function configured(workdir: string, env: Env, trusted: boolean) {
  return mcpSnapshot(workdir, env, switches(workdir, env), trusted);
}

/** Сигналы, на которые `luna mcp test` закрывает сервер, прежде чем выйти. */
const PROBE_SIGNALS = ["SIGINT", "SIGTERM"] as const;

/**
 * Подключиться к одному серверу, получить его инструменты, отключиться. SIGINT/SIGTERM во
 * время проверки закрывает сервер (он в своей группе процессов и иначе пережил бы Luna);
 * тогда `signal` — пришедший сигнал.
 */
async function probe(
  name: string,
  spec: McpServerSpec,
  opts: { workdir: string; env: Env; redactions: Map<string, string>; warn: (t: string) => void },
): Promise<{ tools: string[]; signal?: (typeof PROBE_SIGNALS)[number] }> {
  const manager = new McpManager(
    { [name]: spec },
    {
      onWarn: opts.warn,
      redactions: opts.redactions,
      cwd: toAbsPath(opts.workdir),
      env: opts.env,
      policy: resolvePluginPolicy({
        env: opts.env,
        offline: loadConfig({ env: opts.env, cwd: opts.workdir }).offline,
      }),
      clientVersion: VERSION,
    },
  );
  let caught: (typeof PROBE_SIGNALS)[number] | undefined;
  const handlers = PROBE_SIGNALS.map((signal) => {
    const handler = () => {
      caught ??= signal;
      void manager.close();
    };
    process.once(signal, handler);
    return [signal, handler] as const;
  });
  try {
    const tools = (await manager.start()).map((tool) => tool.name);
    return caught ? { tools, signal: caught } : { tools };
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler);
    await manager.close();
  }
}

function parseJsonSpec(raw: string): McpServerSpec {
  try {
    return JSON.parse(raw) as McpServerSpec;
  } catch (err) {
    throw new LunaConfigError(
      `invalid --json spec: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export async function runMcp(argv: string[], deps: CliDeps): Promise<number> {
  const [head, rest] = splitDdash(argv);
  let parsed: ReturnType<typeof parseGroup>;
  try {
    parsed = parseGroup(MCP, head);
  } catch (err) {
    const code = usageExit(err, deps);
    if (code === null) throw err;
    return code;
  }
  const workdir = resolve(deps.cwd);
  const { env } = deps;
  const project = parsed.options["--project"] === true;
  if (project && !isTrusted(workdir, env)) {
    deps.err(`${NOT_TRUSTED_MESSAGE}\n`);
    return 1;
  }
  switch (parsed.cmd) {
    case "list": {
      const names = Object.keys(configured(workdir, env, isTrusted(workdir, env)).servers);
      deps.out(`configured: ${names.join(", ") || "(none)"}\n`);
      deps.out(`known:      ${knownMcp(env).join(", ")}\n`);
      return 0;
    }
    case "remove": {
      const name = parsed.args.name as string;
      const removed = removeMcpServer(name, { project, workdir, env });
      deps.out(removed ? `removed ${pyRepr(name)}\n` : `${pyRepr(name)} was not configured\n`);
      return 0;
    }
    case "test": {
      const name = parsed.args.name as string;
      const trusted = isTrusted(workdir, env);
      const { servers, configured: installed } = configured(workdir, env, trusted);
      // Python `configured.get(name) or resolve_mcp(name)`
      let spec = Object.hasOwn(servers, name) ? servers[name] : undefined;
      if (!pyTruthy(spec)) spec = undefined;
      let redactions: Map<string, string>;
      if (spec !== undefined) {
        const files = mcpFiles(workdir, env);
        try {
          redactions = envRedactions(trusted ? files : [files[0]], env);
        } catch {
          redactions = new Map();
        }
      } else {
        // сервер только в проектном файле недоверенной папки: не запускать его код
        if (!trusted && existsSync(mcpFiles(workdir, env)[1])) {
          deps.err(`${NOT_TRUSTED_MESSAGE}\n`);
          return 1;
        }
        // Не подменять выключенную запись одноимённым сервером из каталога.
        if (installed.has(name)) {
          deps.err("MCP server disabled\n");
          return 1;
        }
        const entry = resolveMcp(name, env);
        redactions = specRedactions(entry, env);
        spec = expandEnv(entry, env) as McpServerSpec;
      }
      const { tools, signal } = await probe(name, spec as McpServerSpec, {
        workdir,
        env,
        redactions,
        warn: (text) => deps.out(`${text}\n`),
      });
      if (signal) return SIGNAL_EXIT[signal];
      if (tools.length === 0) return 1;
      deps.out(`${name}: ${tools.join(", ")}\n`);
      return 0;
    }
    default: {
      const name = parsed.args.name as string;
      const json = parsed.options["--json"];
      let spec: McpServerSpec;
      if (rest.length > 0) {
        spec = { command: rest[0], args: rest.slice(1) };
      } else if (typeof json === "string" && json) {
        spec = parseJsonSpec(json);
      } else {
        spec = resolveMcp(name, env);
      }
      const path = addMcpServer(name, spec, { project, workdir, env });
      deps.out(`added ${pyRepr(name)}  ->  ${path}\n`);
      // офлайн: сервер добавлен, но npx/uvx без сети не заработает — предупреждение
      if (loadConfig({ env, cwd: workdir }).offline) {
        const line = [
          spec.command,
          ...(Array.isArray(spec.args) ? spec.args.map(String) : []),
        ].join(" ");
        const warning = mcpOfflineWarning(line);
        if (warning) deps.out(`warning: ${warning}\n`);
      }
      return 0;
    }
  }
}
