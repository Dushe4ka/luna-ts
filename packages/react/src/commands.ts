/**
 * Slash-команды для автодополнения ввода (перенос `luna/tui/commands.py`).
 *
 * В `@luna/protocol` таблицы справки нет, а импорт реестра приложения (`apps/luna`) отсюда
 * запрещён, поэтому `HELP` — статическая таблица. Источник — Python `HELP`
 * (`luna/repl/commands.py`, порядок `builtin.py`): с TS-реестром `apps/luna/src/commands`
 * совпадает дословно.
 */
import type { CommandInfo } from "@luna/protocol";

/** Имя → описание встроенных команд (Python `HELP`). */
const HELP: readonly (readonly [string, string])[] = [
  ["/help", "show this help"],
  ["/tools", "list the agent's tools"],
  ["/mcp", "серверы MCP, состояние и инструменты (/mcp [сервер])"],
  ["/skill", "открыть скил или показать список (/skill [имя])"],
  ["/skills", "список скилов или просмотр по имени (/skills [имя])"],
  ["/agents", "subagents and background work"],
  ["/subagents", "auto-profiles: distill | history | undo|disable|enable <name>"],
  ["/sessions", "list past sessions for this directory"],
  ["/resume", "resume a past session"],
  ["/usage", "show token usage and cost this session"],
  ["/compact", "summarise old history to free context (/compact [focus])"],
  ["/diff", "show file changes made this session"],
  ["/review", "ревью текущих изменений Git без правок (/review [фокус])"],
  ["/undo", "revert the last turn (files + conversation)"],
  ["/redo", "re-apply the last undone turn"],
  ["/rewind", "undo the last N turns (/rewind 3)"],
  ["/export", "save the transcript (/export [md|html|json] [path] [--force])"],
  ["/btw", "ask a side question without adding it to the conversation"],
  ["/steer", "add guidance to the running turn (read at the next step)"],
  ["/fork", "continue in a new session that copies this one"],
  ["/background", "run a prompt in the background (/background <prompt>)"],
  ["/add", "pin files into context (/add path ...)"],
  ["/drop", "unpin files (/drop path ...)"],
  ["/context", "list pinned files"],
  ["/verify", "run the project's verify command now"],
  ["/diagnose", "run the project's diagnostics command now"],
  ["/doctor", "диагностика установки Luna"],
  ["/init", "generate or update AGENTS.md"],
  ["/model", "pick a model of any connected provider, or /model [provider] <name>"],
  ["/provider", "show or switch the provider (/provider <key>)"],
  ["/reload", "rebuild the agent with the current config"],
  ["/theme", "pick the color theme, or /theme <id|auto> to switch directly"],
  ["/new", "start a fresh conversation thread"],
  ["/commands", "list custom slash commands"],
  ["/plan", "toggle plan mode (blocks writes/execute)"],
  ["/access", "access level: ask, edits, auto, full (/access [level] [--project|--always])"],
  ["/clear", "clear the screen"],
  ["/exit", "leave Luna (also /quit, Ctrl-D)"],
];

/** Команды сервера, которых нет в `HELP` (Python `_EXTRA`): имя → [описание, вид]. */
const EXTRA: readonly (readonly [string, string, string])[] = [
  ["/background", "run a prompt in the background (/background <prompt>)", "ui"],
  ["/btw", "ask a side question without adding it to the conversation", "read"],
  ["/steer", "add guidance to the running turn (read at the next step)", "read"],
  ["/rewind", "undo the last N turns (/rewind 3)", "mutate"],
  ["/export", "save the transcript (/export [md|html|json] [path] [--force])", "mutate"],
  ["/fork", "continue in a new session that copies this one", "mutate"],
];

function fallback(): readonly CommandInfo[] {
  const out: CommandInfo[] = HELP.map(([name, help]) => ({
    name,
    help,
    kind: ["/mcp", "/skill", "/skills", "/review", "/doctor"].includes(name) ? "read" : "mutate",
  }));
  for (const [name, help, kind] of EXTRA) {
    if (out.every((c) => c.name !== name)) out.push({ name, help, kind });
  }
  return Object.freeze(out.map((c) => Object.freeze(c)));
}

/** Список команд, пока не пришёл список сервера (или если его не получить). */
export const FALLBACK_COMMANDS: readonly CommandInfo[] = fallback();

/** Пары `{name, help}` команд, чьё имя начинается с `prefix` (Python `filter_commands`). */
export function filterCommands(
  prefix: string,
  commands: readonly CommandInfo[] = FALLBACK_COMMANDS,
): Array<{ name: string; help: string }> {
  return commands
    .filter((c) => c.name.startsWith(prefix))
    .map((c) => ({ name: c.name, help: c.help }));
}
