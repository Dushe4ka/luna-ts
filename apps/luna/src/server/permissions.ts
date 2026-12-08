/**
 * `GET/PUT /permissions`: правила доступа пользователя «разрешено / спрашивать / запрещено»
 * для десктоп-клиента. Это таблица `[permissions]` пользовательского `config.toml` — тот же
 * файл, который агент читает через `Rules.load` (см. `agent.ts`), поэтому правило из окна
 * действует так же, как написанное руками.
 *
 * `PUT` заменяет все три списка целиком. Каждое новое правило проверяется до записи: форма
 * `<инструмент или группа>:<шаблон>` (как его делит `Rules`), без управляющих символов,
 * известный инструмент или группа, а allow-правило — `checkRuleSafe` ядра (то же, что не даёт
 * сохранить «всегда разрешать» на любой путь или любую команду). Правила, которые уже лежат в
 * том же списке файла (например, написанные руками), не перепроверяются: иначе одно старое
 * широкое правило запретило бы любую правку, даже добавление запрета. Неверное правило —
 * `400 invalid_setting`, файл не трогается; запись атомарная (`writeConfigTable`), остальные
 * секции и комментарии сохраняются. Правила читаются агентом при сборке: открытые задачи
 * видят их после `/reload`.
 */
import { join } from "node:path";
import {
  CHILD_FORBIDDEN,
  checkRuleSafe,
  LSP_TOOL_NAMES,
  loadMcpConfig,
  RULE_GROUPS,
  UnsafeRule,
  userConfigDir,
  VALID_TOOLS,
} from "@luna/core";
import { type Permissions, ProtocolError, parsePermissions } from "@luna/protocol";
import type { Hono } from "hono";
import { userSetting, writeConfigTable } from "../config/config.ts";
import { LunaConfigError } from "../config/credentials.ts";
import type { ServerState } from "./app.ts";

type Env = Record<string, string | undefined>;

const KINDS = ["allow", "ask", "deny"] as const;

/** Имя инструмента или группы: без пробелов и двоеточий (`fs`, `execute`, `srv_write`). */
const TOOL = /^[^\s:]+$/;

/** Управляющие символы (перевод строки, табуляция, …) в правиле. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: ищем именно управляющие символы
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * Инструменты, которые знает правило: встроенные ядра (файлы, `execute`, `write_todos`),
 * субагенты и расширения (`task*`, `manage_*`, `save_skill`), LSP, память и веб-поиск
 * приложения, группы правил. MCP-инструменты — `<сервер>_<инструмент>` серверов из
 * пользовательского `mcp.json`.
 */
const BUILTIN_TOOLS: ReadonlySet<string> = new Set([
  ...RULE_GROUPS,
  ...VALID_TOOLS,
  ...CHILD_FORBIDDEN,
  ...LSP_TOOL_NAMES,
  "remember",
  "web_search",
]);

/** Имя MCP-инструмента начинается с имени сервера (как в `McpManager`). */
const MCP_NAME = /[^A-Za-z0-9_-]/gu;

/** Префиксы MCP-инструментов серверов пользовательского `mcp.json`; битый файл — нет. */
function mcpPrefixes(env: Env): string[] {
  try {
    const servers = loadMcpConfig([join(userConfigDir(env), "mcp.json")], env);
    return Object.keys(servers).map((name) => `${name.replace(MCP_NAME, "_")}_`);
  } catch {
    return [];
  }
}

/** Знает ли Luna инструмент (или группу) `tool`. */
function knownTool(tool: string, prefixes: readonly string[]): boolean {
  return BUILTIN_TOOLS.has(tool) || prefixes.some((p) => tool.startsWith(p) && tool !== p);
}

const invalid = (detail: string) =>
  Response.json({ error: "invalid_setting", detail }, { status: 400 });

/** Строки списка `value` таблицы `[permissions]`; не список — пустой. */
const stringsOf = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

/** Таблица `[permissions]` пользовательского конфига (или пустая). */
function table(env: Env): Record<string, unknown> {
  const raw = userSetting("permissions", env);
  return typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

/** Правила пользовательского конфига. */
function readPermissions(env: Env): Permissions {
  const t = table(env);
  return { allow: stringsOf(t.allow), ask: stringsOf(t.ask), deny: stringsOf(t.deny) };
}

/**
 * Проверить правило `rule` списка `kind`; вернуть очищенное правило или текст ошибки.
 * Текст ошибки для человека: правило в нём цитируется, оно не секретно.
 */
function checkRule(
  kind: (typeof KINDS)[number],
  raw: string,
  prefixes: readonly string[],
): { rule: string } | { error: string } {
  const rule = raw.trim();
  if (CONTROL.test(rule)) {
    return { error: `${kind}: rule ${JSON.stringify(rule)} contains control characters` };
  }
  const at = rule.indexOf(":");
  if (at <= 0 || !TOOL.test(rule.slice(0, at))) {
    return {
      error: `${kind}: rule ${JSON.stringify(rule)} must look like tool:pattern (e.g. fs:.env)`,
    };
  }
  const tool = rule.slice(0, at);
  if (!knownTool(tool, prefixes)) {
    return {
      error:
        `${kind}: unknown tool or group ${JSON.stringify(tool)} in ${JSON.stringify(rule)} ` +
        "(groups: *, fs, write; tools: read_file, write_file, edit_file, delete, execute, …)",
    };
  }
  if (kind === "allow") {
    try {
      checkRuleSafe(rule);
    } catch (err) {
      if (err instanceof UnsafeRule) return { error: `allow: ${err.message}` };
      throw err;
    }
  }
  return { rule };
}

/** `GET/PUT /permissions`. */
export function permissionRoutes(app: Hono, state: ServerState): void {
  const { env } = state;

  app.get("/permissions", (c) => {
    try {
      return c.json(readPermissions(env));
    } catch (err) {
      if (!(err instanceof LunaConfigError)) throw err;
      return c.json({ error: "config_invalid", detail: err.message }, 500);
    }
  });

  app.put("/permissions", async (c) => {
    const raw = await c.req.json().catch(() => null);
    let body: Permissions;
    try {
      body = parsePermissions(raw);
    } catch (err) {
      if (err instanceof ProtocolError) return c.json({ error: "bad_request" }, 400);
      throw err;
    }
    let stored: Permissions;
    try {
      stored = readPermissions(env);
    } catch (err) {
      if (!(err instanceof LunaConfigError)) throw err;
      return c.json({ error: "config_invalid", detail: err.message }, 500);
    }
    const prefixes = mcpPrefixes(env);
    // вся проверка — до записи: неверное правило не оставляет файл наполовину изменённым
    const next = { allow: [], ask: [], deny: [] } as Permissions;
    for (const kind of KINDS) {
      for (const item of body[kind]) {
        // уже лежащее в этом списке правило (например, написанное руками) не перепроверяется
        const kept = stored[kind].includes(item.trim()) ? { rule: item.trim() } : null;
        const checked = kept ?? checkRule(kind, item, prefixes);
        if ("error" in checked) return invalid(checked.error);
        if (!next[kind].includes(checked.rule)) next[kind].push(checked.rule);
      }
    }
    try {
      // прочие ключи `[permissions]` (если кто-то их добавил руками) сохраняются
      const rest = Object.fromEntries(
        Object.entries(table(env)).filter(([key]) => !(KINDS as readonly string[]).includes(key)),
      );
      const values: Record<string, unknown> = { ...rest };
      for (const kind of KINDS) if (next[kind].length > 0) values[kind] = next[kind];
      writeConfigTable(["permissions"], Object.keys(values).length > 0 ? values : null, env);
    } catch (err) {
      if (!(err instanceof LunaConfigError)) throw err;
      return c.json({ error: "config_invalid", detail: err.message }, 500);
    }
    state.status.publish({ event: "settings_changed" });
    return c.json(readPermissions(env));
  });
}
