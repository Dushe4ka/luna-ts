/** Просмотр расширений в проверенной сервером папке, без запуска инструментов. */
import { join } from "node:path";
import { discover, loadBody, Policy, Rules, skillTool, userConfigDir } from "@luna/core";
import { mcpSnapshot } from "../extensions/mcp.ts";
import { skillSnapshot } from "../extensions/skills.ts";
import { switches } from "../extensions/switches.ts";
import { type CommandHandler, commandResult } from "./base.ts";
import { register } from "./registry.ts";

function error(text: string) {
  return commandResult({ notices: [{ level: "error", text }] });
}

const mcp: CommandHandler = ({ workdir, env, bundle }, arg) => {
  try {
    const { configured, servers } = mcpSnapshot(workdir, env);
    const manager = bundle?.mcp;
    const statuses = manager?.status() ?? {};
    const lines: string[] = [];
    for (const name of [...configured].sort()) {
      if (arg && arg !== name) continue;
      // Ни параметры запуска, ни исходный текст ошибки не должны попасть в ответ.
      const label = /^[\p{L}\p{N}_.-]+$/u.test(name) ? name : "[скрытое имя]";
      if (!Object.hasOwn(servers, name)) {
        lines.push(`${label} — отключён`);
        continue;
      }
      const status = manager?.isClosed ? undefined : statuses[name];
      if (status !== "connected") {
        lines.push(
          `${label} — ${typeof status === "string" ? "ошибка подключения" : "не подключён"}`,
        );
        continue;
      }
      const tools =
        manager
          ?.toolsOf(name)
          .filter((tool) => bundle?.agent.tool(tool.name) === tool)
          .map((tool) => tool.name) ?? [];
      lines.push(
        `${label} — подключён · инструментов ${tools.length}`,
        ...tools.map((tool) => `  • ${tool}`),
      );
    }
    if (arg && !lines.length) return error("Сервер не найден. Список серверов — /mcp.");
    return commandResult({ text: lines.join("\n") || "Нет настроенных серверов MCP." });
  } catch {
    return error("Не удалось прочитать настройки MCP.");
  }
};

const skills: CommandHandler = ({ workdir, env, bundle }, arg) => {
  try {
    // Учитываем и свежие правила, и ограничения уже работающей сессии.
    const rules = Rules.load([
      join(userConfigDir(env), "config.toml"),
      join(workdir, ".luna", "permissions.toml"),
    ]);
    const tool = skillTool(() => []);
    const args = { name: arg };
    if (
      new Policy({ rules }).check(tool, args).action !== "allow" ||
      (bundle && bundle.agent.policy.check(tool, args).action !== "allow")
    ) {
      return error("Просмотр скилов ограничен правилами доступа.");
    }
    const dirs = skillSnapshot(workdir, env, switches(workdir, env)).dirs();
    const items = discover(dirs);
    if (arg) {
      if (!items.some((item) => item.name === arg))
        return error("Скил недоступен. Список скилов — /skills.");
      return commandResult({ text: `${arg}\n\n${loadBody(arg, dirs)}` });
    }
    const lines = items.map(
      ({ name, scope, description }) =>
        `${name}${scope === "builtin" ? " (встроенный)" : ""} — ${description}`,
    );
    return commandResult({
      text: lines.length ? ["Скилы · /skill [имя]", ...lines].join("\n") : "Нет доступных скилов.",
    });
  } catch {
    return error("Не удалось прочитать скилы или правила доступа.");
  }
};

register("/mcp", "серверы MCP, состояние и инструменты (/mcp [сервер])", "read", mcp);
register("/skill", "открыть скил или показать список (/skill [имя])", "read", skills);
register("/skills", "список скилов или просмотр по имени (/skills [имя])", "read", skills);
