/**
 * Разбор ответа slash-команды для TUI (перенос частей `ChatPane._render_command_result`,
 * `_run_command_as_toast` и `_help_markdown` из `PY/luna/tui/chat.py`). Чистые функции, без
 * рендеринга.
 */
import type { CommandInfo, CommandResultWire } from "@luna/protocol";
import { assertNever } from "@luna/protocol";
import type { KeyNeed } from "./modals/key.tsx";

/**
 * Эффекты, которые ставят команды TS-реестра (`apps/luna/src/commands/*`). Новые имена
 * добавляются сюда — `switch` в {@link readEffects} не даст забыть их разобрать. Неизвестное
 * имя (сервер новее клиента) пропускается: протокол меняется аддитивно.
 */
export const KNOWN_EFFECTS = [
  "theme",
  "pick_theme",
  "need_key",
  "session",
  "reload_after_turn",
  "plan",
  "access",
  "model",
  "provider",
  "undo_depth",
  "pinned",
  "path",
  "agent_rebuilt",
] as const;
export type EffectName = (typeof KNOWN_EFFECTS)[number];

/** Что эффекты команды требуют от TUI. */
export interface CommandEffects {
  /** Применить и запомнить тему (`theme`). */
  theme: string | null;
  /** Открыть выбор темы (`pick_theme`). */
  pickTheme: boolean;
  /** Собрать ключ провайдера (`need_key`). */
  needKey: KeyNeed | null;
  /** Переключиться на сессию (`session`, `/fork`). */
  session: string | null;
  /** Промпт команды уходит с `reload_after` (`reload_after_turn`, `/init`). */
  reloadAfterTurn: boolean;
  /** Провайдер, на который переключилась команда (`provider`); `null` — не переключалась. */
  provider: string | null;
  /** Были ли эффекты вообще (Python `if effects: refresh_state()`). */
  any: boolean;
}

const isKnown = (name: string): name is EffectName =>
  (KNOWN_EFFECTS as readonly string[]).includes(name);

const str = (value: unknown): string | null => (typeof value === "string" ? value : null);

/** Нужда в ключе из эффекта `need_key`; без провайдера — `null`. */
function keyNeed(value: unknown): KeyNeed | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  const provider = str(raw.provider);
  if (!provider) return null;
  const need: KeyNeed = { provider };
  const envVar = str(raw.env_var);
  if (envVar) need.env_var = envVar;
  const path = str(raw.path);
  if (path) need.path = path;
  const hint = str(raw.hint);
  if (hint) need.hint = hint;
  return need;
}

/** Разобрать `effects` ответа команды. */
export function readEffects(effects: Record<string, unknown>): CommandEffects {
  const out: CommandEffects = {
    theme: null,
    pickTheme: false,
    needKey: null,
    session: null,
    reloadAfterTurn: false,
    provider: null,
    any: Object.keys(effects).length > 0,
  };
  for (const [name, value] of Object.entries(effects)) {
    if (!isKnown(name)) continue;
    switch (name) {
      case "theme":
        out.theme = str(value);
        break;
      case "pick_theme":
        out.pickTheme = true;
        break;
      case "need_key":
        out.needKey = keyNeed(value);
        break;
      case "session":
        out.session = str(value) || null;
        break;
      case "reload_after_turn":
        out.reloadAfterTurn = Boolean(value);
        break;
      case "provider":
        out.provider = str(value);
        break;
      case "plan":
      case "access":
      case "model":
      case "undo_depth":
      case "pinned":
      case "path":
      case "agent_rebuilt":
        // строка статуса перечитывается по `any`
        break;
      default:
        assertNever(name, "command effect");
    }
  }
  return out;
}

/** Текст уведомления вместо уведомлений команды, когда нужен ключ (Python, дословно). */
export function needKeyText(provider: string): string {
  return `нужен ключ для ${provider} — введите его в окне (или: luna config set-key ${provider})`;
}

/** Тело тоста команды, выполненной во время хода (Python `_run_command_as_toast`). */
export function commandToastBody(result: CommandResultWire): string {
  const parts = result.notices.map((n) => n.text);
  if (result.text) parts.push(result.text);
  return parts.join("\n") || "—";
}

/** Справка `/help` во время хода: строка на команду. */
export function helpToastBody(commands: readonly CommandInfo[]): string {
  return commands.map((c) => `${c.name} — ${c.help}`).join("\n");
}

/** Группы справки по виду команды (Python `_help_markdown`). */
const HELP_GROUPS: ReadonlyArray<readonly [string, string]> = [
  ["ui", "Интерфейс"],
  ["read", "Просмотр"],
  ["mutate", "Изменения"],
  ["prompt", "Задачи агенту"],
];

/** Справка `/help` markdown-ом, по группам. */
export function helpMarkdown(commands: readonly CommandInfo[]): string {
  const lines = ["**Команды**"];
  for (const [kind, title] of HELP_GROUPS) {
    const items = commands.filter((c) => c.kind === kind);
    if (items.length === 0) continue;
    lines.push(`\n*${title}*\n`);
    for (const c of items) lines.push(`- \`${c.name}\` — ${c.help}`);
  }
  return lines.join("\n");
}

/** Имя команды строки и её аргумент (Python `line.partition(" ")`). */
export function splitCommand(line: string): { name: string; arg: string } {
  const space = line.indexOf(" ");
  return space === -1
    ? { name: line, arg: "" }
    : { name: line.slice(0, space), arg: line.slice(space + 1) };
}
