/**
 * Инструменты, которыми агент Luna расширяет сам себя (порт
 * `PY/luna/extensions/extension_tools.py`): `manage_mcp`, `manage_skills` (через
 * подтверждение) и `web_search`. Отличие от Python (решение пользователя 2026-12-06):
 * добавленное подключается сразу, в том же ходе ({@link LiveExtensions}), а не после
 * `reload_requested`; `reload_requested` остаётся запасным путём, если сервер не запустился.
 */
import {
  fail,
  jsonTool,
  loadMcpConfig,
  type McpServerSpec,
  ok,
  optStr,
  pyRepr,
  type SkillRunner,
  type Tool,
} from "@luna/core";
import type { LiveExtensions } from "../agent.ts";
import { userOffline } from "../config/config.ts";
import { LunaConfigError } from "../config/credentials.ts";
import { isRemoteSource, mcpOfflineWarning, OFFLINE_SKILLS_REFUSAL } from "../offline.ts";
import { resolvePluginPolicy } from "../plugins/policy.ts";
import { addMcpServer, loadMcp, mcpFiles, removeMcpServer } from "./mcp.ts";
import { knownMcp, knownSkills, resolveMcp } from "./registry.ts";
import { installSkill, listSkills, removeSkill } from "./skills.ts";
import { makeWebSearch } from "./websearch.ts";

type Env = Record<string, string | undefined>;

export interface ExtensionToolsOptions {
  /** Окружение (каталог настроек, реестр, ключи поиска); по умолчанию `process.env`. */
  env?: Env;
  /** `fetch` веб-поиска (тесты); по умолчанию глобальный. */
  fetch?: typeof fetch;
  /** Запуск `git` при установке скила (тесты). */
  skillRunner?: SkillRunner;
  skills?: () => { scope: string; name: string }[];
  /** Режим «Без интернета»: нет `web_search`, скилы по сети не ставятся. */
  offline?: boolean;
}

const ACTION = {
  type: "string",
  enum: ["add", "remove", "list"],
  description: "add, remove or list.",
} as const;

/** Что запустит описание сервера: команда с аргументами или адрес. */
function commandLine(spec: Record<string, unknown>): string {
  if (typeof spec.command === "string") {
    const args = Array.isArray(spec.args) ? spec.args.map(String) : [];
    return [spec.command, ...args].join(" ");
  }
  return typeof spec.url === "string" ? spec.url : "";
}

/** `${` в команде или её аргументах (Ruling R6: модель не ссылается на окружение). */
function referencesEnv(command: string, commandArgs: unknown): boolean {
  const args = Array.isArray(commandArgs) ? commandArgs : [];
  return [command, ...args].some((part) => String(part).includes("${"));
}

/** Текст результата горячего подключения (решение пользователя 2026-12-06). */
function addedText(name: string, tools: string[], skipped: string[]): string {
  let text = `added MCP server ${pyRepr(name)}; its tools are available now: ${
    tools.join(", ") || "(none)"
  }`;
  if (skipped.length > 0) text += `; skipped (name already in use): ${skipped.join(", ")}`;
  return text;
}

function manageMcp(live: LiveExtensions, env: Env, offline: boolean): Tool {
  return jsonTool({
    name: "manage_mcp",
    description:
      "Add, remove or list MCP servers (add: a registry name, or command + command_args).",
    properties: {
      action: ACTION,
      name: { type: "string", description: "Server name." },
      command: { type: "string", description: "Executable for a custom stdio server." },
      command_args: {
        type: "array",
        items: { type: "string" },
        description: "Its arguments.",
      },
    },
    required: ["action"],
    mutating: true,
    describe(args) {
      const name = optStr(args, "name") ?? "";
      if (args.action === "list") return "list MCP servers";
      if (args.action === "remove") return `remove MCP server ${pyRepr(name)}`;
      const command = optStr(args, "command");
      let runs: string;
      if (command) {
        runs = commandLine({ command, args: args.command_args ?? [] });
      } else {
        try {
          runs = commandLine(resolveMcp(name, env));
        } catch {
          runs = "";
        }
      }
      return runs ? `add MCP server ${pyRepr(name)}: ${runs}` : `add MCP server ${pyRepr(name)}`;
    },
    async run(args, ctx) {
      const root = ctx.workspace.root;
      if (args.action === "list") {
        const configured = Object.keys(loadMcp(root, env)).join(", ") || "(none configured)";
        return ok(`configured: ${configured}\nknown: ${knownMcp(env).join(", ")}`);
      }
      const name = optStr(args, "name");
      if (!name) return fail("name is required for add/remove");
      if (args.action === "remove") {
        const removed = removeMcpServer(name, { workdir: root, env });
        if (!removed) return ok(`${pyRepr(name)} was not configured`);
        // запись уже удалена: ошибка отключения — не ошибка вызова, но инструменты ещё видны
        const outcome = await live.mcpRemoved(name);
        if (outcome !== undefined) {
          return ok(`removed ${pyRepr(name)}; its tools stay until /reload: ${outcome.error}`);
        }
        return ok(`removed ${pyRepr(name)}`);
      }
      const command = optStr(args, "command");
      // `${VAR}` от модели раскрылся бы в argv: любой секрет окружения ушёл бы процессу
      if (command && referencesEnv(command, args.command_args)) {
        return fail(
          `command and command_args must not reference environment variables (\${...}); ` +
            "put secrets in mcp.json env yourself",
        );
      }
      let spec: McpServerSpec;
      try {
        spec = command
          ? { command, args: Array.isArray(args.command_args) ? args.command_args : [] }
          : resolveMcp(name, env);
      } catch (err) {
        if (err instanceof LunaConfigError) return fail(err.message);
        throw err;
      }
      // пользовательский mcp.json (Python `project=False`); `${VAR}` пишется и подключается
      // как есть — mcpAdded разворачивает и редактирует сам
      // Не стирать ручные переменные и не переносить их в другую команду.
      const existing = loadMcpConfig([mcpFiles(root, env)[0]], {})[name];
      if (existing?.env !== undefined || existing?.headers !== undefined)
        return fail(
          "This MCP server has env or headers. Edit its existing mcp.json entry instead of replacing it.",
        );
      addMcpServer(name, spec, { workdir: root, env });
      // офлайн: сервер добавляется, но предупреждение о npx/uvx идёт в ответе
      const warning = offline ? mcpOfflineWarning(commandLine(spec)) : null;
      const warn = warning ? [warning] : [];
      const result = await live.mcpAdded(name, spec);
      if ("error" in result) {
        // запасной путь: пересборка после хода попробует ещё раз
        ctx.emit({ event: "reload_requested" });
        return ok(
          [`added MCP server ${pyRepr(name)}, but it did not start: ${result.error}`, ...warn].join(
            "\n",
          ),
        );
      }
      return ok([addedText(name, result.tools, result.skipped), ...warn].join("\n"));
    },
  });
}

function manageSkills(
  live: LiveExtensions,
  env: Env,
  run: SkillRunner | undefined,
  offline: boolean,
  skills: ExtensionToolsOptions["skills"],
): Tool {
  return jsonTool({
    name: "manage_skills",
    description:
      "Add, remove or list skills (add: a registry name, owner/repo or owner/repo/subdir).",
    properties: {
      action: ACTION,
      name: { type: "string", description: "Skill name." },
      source: { type: "string", description: "Where to install it from." },
    },
    required: ["action"],
    mutating: true,
    describe(args) {
      const name = optStr(args, "name");
      const source = optStr(args, "source");
      if (args.action === "list") return "list skills";
      if (args.action === "remove") return `remove skill ${pyRepr(name ?? "")}`;
      if (name && source) return `add skill ${pyRepr(name)} from ${pyRepr(source)}`;
      return `add skill ${pyRepr(source || name || "")}`;
    },
    async run(args, ctx) {
      const root = ctx.workspace.root;
      const name = optStr(args, "name");
      const source = optStr(args, "source");
      if (args.action === "list") {
        const installed = (
          skills?.() ?? listSkills(root, env).map(([scope, name]) => ({ scope, name }))
        )
          .map(({ scope, name }) => `${name} (${scope})`)
          .join(", ");
        return ok(`installed: ${installed || "(none)"}\nknown: ${knownSkills(env).join(", ")}`);
      }
      if (args.action === "remove") {
        const scope = skills?.().find((skill) => skill.name === name)?.scope;
        const onlyScope = scope === "user" || scope === "project" ? scope : undefined;
        if (
          name &&
          (!skills || onlyScope) &&
          removeSkill(name, {
            ...(onlyScope ? { onlyScope } : {}),
            workdir: root,
            env,
            onRemoved: (scope) => live.skillsChanged({ scope, name, removed: true }),
          })
        ) {
          return ok(`removed ${pyRepr(name)}`);
        }
        return fail(`${name === undefined ? "None" : pyRepr(name)} is not installed`);
      }
      const target = source || name;
      if (!target) return fail("source (or name) is required for add");
      if (offline && isRemoteSource(target, root)) return fail(OFFLINE_SKILLS_REFUSAL);
      let message: string;
      try {
        message = await installSkill(target, {
          onInstalled: (name) => live.skillsChanged({ scope: "user", name }),
          name: source ? name : undefined,
          workdir: root,
          env,
          run,
        });
      } catch (err) {
        if (err instanceof LunaConfigError) return fail(err.message);
        throw err;
      }
      return ok(message);
    },
  });
}

/** `manage_mcp`, `manage_skills`, `web_search` поверх горячего подключения бандла. */
export function makeExtensionTools(live: LiveExtensions, opts: ExtensionToolsOptions = {}): Tool[] {
  const env = opts.env ?? process.env;
  const offline = opts.offline === true;
  const tools = [
    manageMcp(live, env, offline),
    manageSkills(live, env, opts.skillRunner, offline, opts.skills),
  ];
  // В закрытой поставке внутренние модели могут работать при offline=false.
  // Публичный поиск всё равно должен оставаться недоступным.
  if (!offline && resolvePluginPolicy({ env, offline }).mode === "online") {
    tools.push(
      makeWebSearch({
        env,
        ...(opts.fetch ? { fetch: opts.fetch } : {}),
        offline: () => userOffline(env) || resolvePluginPolicy({ env, offline }).mode !== "online",
      }),
    );
  }
  return tools;
}
