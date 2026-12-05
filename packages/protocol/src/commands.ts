/**
 * Slash-команды на проводе: `GET /commands` и ответ `POST /sessions/{id}/command`
 * (Python `luna.commands.base.CommandResult.to_json`). Лишние поля допускаются (протокол
 * меняется только аддитивно).
 */
import { z } from "zod";
import { NOTICE_LEVELS, ProtocolError } from "./events.ts";
import { JsonObject } from "./util.ts";

/**
 * `ui` — команду выполняет клиент; `read` — можно посреди хода; `mutate` — меняет сессию;
 * `prompt` — становится сообщением агенту.
 */
export const COMMAND_KINDS = ["ui", "read", "mutate", "prompt"] as const;
export type CommandKind = (typeof COMMAND_KINDS)[number];

/**
 * Одна команда из `GET /commands`. `kind` — строка, а не перечисление: вид новее клиента не
 * ломает список (клиент обращается с ним как с `mutate`).
 */
export const CommandInfo = z.looseObject({
  name: z.string(),
  help: z.string(),
  kind: z.string(),
});
export type CommandInfo = z.output<typeof CommandInfo>;

/** Уведомление команды (`{level, text}`). */
export const CommandNotice = z.looseObject({ level: z.enum(NOTICE_LEVELS), text: z.string() });

/**
 * Выбор одного варианта: клиент заново шлёт `resubmit` с `{value}` = значение варианта.
 * Значение `""` — заголовок группы: показывается, но не выбирается.
 */
export const CommandChoice = z.looseObject({
  title: z.string(),
  options: z.array(z.tuple([z.string(), z.string()])),
  resubmit: z.string(),
});

/** Да/нет: на «да» клиент шлёт `resubmit`, на «нет» показывает `cancelled`. */
export const CommandConfirm = z.looseObject({
  question: z.string(),
  resubmit: z.string(),
  cancelled: z.string(),
});

/** Ответ `POST /sessions/{id}/command`. */
export const CommandResultWire = z.looseObject({
  text: z.string(),
  notices: z.array(CommandNotice),
  choice: CommandChoice.nullable(),
  confirm: CommandConfirm.nullable(),
  prompt: z.string().nullable(),
  effects: JsonObject,
});
export type CommandResultWire = z.output<typeof CommandResultWire>;

/** Разобрать ответ команды; кривой — `ProtocolError`. */
export function parseCommandResult(raw: unknown): CommandResultWire {
  const parsed = CommandResultWire.safeParse(raw);
  if (!parsed.success) throw new ProtocolError(`command result: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/** Разобрать список `GET /commands`; кривой — `ProtocolError`. */
export function parseCommandList(raw: unknown): CommandInfo[] {
  const parsed = z.array(CommandInfo).safeParse(raw);
  if (!parsed.success) throw new ProtocolError(`commands: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}
