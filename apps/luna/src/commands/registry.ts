/**
 * Единый реестр slash-команд для сервера и клиентов (порт `PY/luna/commands/registry.py`).
 */
import { comparePy, strip } from "@luna/core";
import type { CommandInfo } from "@luna/protocol";
import {
  type Command,
  type CommandEnv,
  type CommandHandler,
  type CommandKind,
  type CommandResult,
  commandResult,
} from "./base.ts";
import { isManagement } from "./management.ts";
import { expandUserCommand, type UserCommand } from "./usercmd.ts";

/** Зарегистрированные команды (порядок вставки — как Python `dict`). */
export const REGISTRY = new Map<string, Command>();

/**
 * Порядок встроенных команд в Python (`builtin.py`). Команды регистрируются в разных модулях,
 * поэтому список и справка сортируются по нему, а не по порядку импорта; команда не из этого
 * списка идёт в конец в порядке регистрации.
 */
export const BUILTIN_ORDER: readonly string[] = [
  "/help",
  "/tools",
  "/mcp",
  "/skill",
  "/skills",
  "/agents",
  "/subagents",
  "/sessions",
  "/resume",
  "/usage",
  "/compact",
  "/diff",
  "/review",
  "/undo",
  "/redo",
  "/rewind",
  "/export",
  "/btw",
  "/steer",
  "/fork",
  "/background",
  "/add",
  "/drop",
  "/context",
  "/verify",
  "/diagnose",
  "/doctor",
  "/init",
  "/model",
  "/provider",
  "/reload",
  "/theme",
  "/new",
  "/commands",
  "/plan",
  "/access",
  "/clear",
  "/exit",
];

export interface RegisterOptions {
  /** Обработчик читает `env.agent()`. */
  agent?: boolean;
}

/** Зарегистрировать `run(env, arg)` (синхронный или асинхронный) как команду `name`. */
export function register(
  name: string,
  help: string,
  kind: CommandKind,
  run: CommandHandler,
  opts: RegisterOptions = {},
): void {
  REGISTRY.set(name, { name, help, kind, run, agent: opts.agent ?? false });
}

/** Команда клиента: есть в справке и автодополнении, здесь не выполняется. */
export function registerUi(name: string, help: string): void {
  REGISTRY.set(name, { name, help, kind: "ui", run: null, agent: false });
}

/** Читает ли встроенная команда `name` агента (`env.agent()`). */
export function needsAgent(name: string): boolean {
  return REGISTRY.get(name)?.agent ?? false;
}

/** Вид команды `name`: пользовательская — `prompt`, неизвестная — `mutate`. */
export function commandKind(
  name: string,
  userCommands: ReadonlyMap<string, UserCommand>,
): CommandKind {
  const command = REGISTRY.get(name);
  if (command !== undefined) return command.kind;
  if (isManagement(name)) return "ui";
  return userCommands.has(name.slice(1)) ? "prompt" : "mutate";
}

/** Встроенные команды в порядке Python. */
export function builtins(): Command[] {
  const rank = (name: string) => {
    const k = BUILTIN_ORDER.indexOf(name);
    return k < 0 ? BUILTIN_ORDER.length : k;
  };
  // `sort` устойчива: незнакомые команды остаются в порядке регистрации
  return [...REGISTRY.values()].sort((a, b) => rank(a.name) - rank(b.name));
}

/** Справка: имя → описание, по реестру (Python `HELP` из `luna/repl/commands.py`). */
export function helpEntries(): Map<string, string> {
  return new Map(builtins().map((c) => [c.name, c.help]));
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Выполнить строку `/command args` над `env` (Python `run_line`). Упавший обработчик —
 * уведомление об ошибке: команда никогда не роняет сервер или клиент.
 */
export async function dispatch(env: CommandEnv, line: string): Promise<CommandResult> {
  const stripped = strip(line);
  const space = stripped.indexOf(" ");
  const name = space < 0 ? stripped : stripped.slice(0, space);
  const arg = space < 0 ? "" : strip(stripped.slice(space + 1));
  const command = REGISTRY.get(name);
  if (command?.run) {
    try {
      return await command.run(env, arg);
    } catch (err) {
      return commandResult({
        notices: [{ level: "error", text: `${name} failed: ${errorText(err)}` }],
      });
    }
  }
  const user =
    command === undefined && !isManagement(name) ? env.userCommands.get(name.slice(1)) : undefined;
  if (user !== undefined) {
    return commandResult({ prompt: await expandUserCommand(user, arg, env.workdir) });
  }
  return commandResult({
    notices: [{ level: "error", text: `неизвестная команда ${name} — /help` }],
  });
}

/** Встроенные и пользовательские команды `[{name, help, kind}]` для справки и автодополнения. */
export function listCommands(userCommands: ReadonlyMap<string, UserCommand>): CommandInfo[] {
  const out: CommandInfo[] = builtins().map((c) => ({ name: c.name, help: c.help, kind: c.kind }));
  const names = [...userCommands.keys()].sort(comparePy);
  for (const name of names) {
    if (!REGISTRY.has(`/${name}`) && !isManagement(`/${name}`)) {
      out.push({
        name: `/${name}`,
        help: userCommands.get(name)?.description ?? "",
        kind: "prompt",
      });
    }
  }
  return out;
}
