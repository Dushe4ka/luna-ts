/**
 * Подтверждение мутирующего вызова инструмента в терминале (порт `PY/luna/ui/approve.py`).
 *
 * В TS — только текст: панель с действием в stderr и строка выбора Python без стрелочного
 * меню (`[Enter] approve · [e] edit · [a] always · [n] reject > `). Решение — в форме провода
 * (`POST /sessions/{id}/approve`).
 */
import {
  LunaError,
  pyLower,
  pyRepr,
  pyStr,
  pyTruthy,
  splitlines,
  strip,
  suggestRule,
  unifiedDiff,
} from "@luna/core";
import { UserQuestion, type WireDecision } from "@luna/protocol";

/** Запрос подтверждения в том виде, в каком его читает диалог (Python `_request_dict`). */
export interface ApprovalAction {
  name: string;
  args: Record<string, unknown>;
  suggested_rule?: string | undefined;
  suggested_rules?: readonly string[] | undefined;
}

/** Решение в форме провода (Python `Decision.to_dict`): схема `@luna/protocol`. */
export type PromptDecision = WireDecision;

/** Ввод и вывод диалога. */
export interface PromptIO {
  /** Задать вопрос и прочитать строку; Ctrl+C и EOF — отклонённый промис. */
  ask(question: string): Promise<string>;
  /** Вывести текст (в stderr). */
  print(text: string): void;
  /** Окружение (`$EDITOR`). */
  env: Record<string, string | undefined>;
}

/** Вопрос прерван (Ctrl+C, EOF, отмена хода): ответа нет, ход отменяется. */
export class ApprovalInterrupted extends LunaError {
  override name = "ApprovalInterrupted";
}

const MAX_PREVIEW_LINES = 40;

/** Python `_truncate`. */
function truncate(text: string, limit = MAX_PREVIEW_LINES): string {
  const lines = splitlines(text);
  if (lines.length <= limit) return text;
  return [...lines.slice(0, limit), `… (+${lines.length - limit} more lines)`].join("\n");
}

/** Python `args.get(key, default)`. */
const get = (args: Record<string, unknown>, key: string, fallback: unknown): unknown =>
  Object.hasOwn(args, key) ? args[key] : fallback;

/** Python `repr()` значения из JSON. */
const reprValue = (value: unknown): string =>
  typeof value === "string" ? pyRepr(value) : pyStr(value);

/** Человекочитаемое описание ожидающего вызова (Python `describe_action`). */
export function describeAction(request: ApprovalAction): string {
  const action = request.name || "tool";
  const args = request.args ?? {};
  switch (action) {
    case "execute":
      return `$ ${pyStr(get(args, "command", ""))}`;
    case "delete":
      return `delete ${pyStr(get(args, "file_path", get(args, "path", "?")))}`;
    case "write_file": {
      const path = pyStr(get(args, "file_path", "?"));
      return `write ${path}\n\n${truncate(pyStr(get(args, "content", "")))}`;
    }
    case "edit_file": {
      const path = pyStr(get(args, "file_path", "?"));
      const old = pyStr(get(args, "old_string", ""));
      const fresh = pyStr(get(args, "new_string", ""));
      const diff = unifiedDiff(splitlines(old), splitlines(fresh), path, path).join("\n");
      return `edit ${path}\n\n${truncate(diff)}`;
    }
    case "save_skill": {
      const scope = pyTruthy(get(args, "project", true)) ? "project" : "user";
      const name = pyStr(get(args, "name", "?"));
      const description = pyStr(get(args, "description", ""));
      return (
        `save skill '${name}' (${scope} scope)\n` +
        `description: ${description}\n\n` +
        `${truncate(pyStr(get(args, "body", "")))}`
      );
    }
    default: {
      const rendered = Object.entries(args)
        .map(([k, v]) => `${k}=${reprValue(v)}`)
        .join(", ");
      return `${action}(${rendered})`;
    }
  }
}

/**
 * Управляющие символы, кроме `\n` и `\t`: C0, DEL и C1 (U+0080–U+009F), в том числе ESC; и
 * невидимые символы формата, меняющие порядок или вид текста (Trojan Source): ALM U+061C,
 * U+200B–U+200F, U+202A–U+202E, U+2060, изоляты U+2066–U+2069, BOM U+FEFF.
 */
const CONTROL =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ищем именно управляющие символы
  /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g;

/**
 * Текст модели — видимым: управляющие символы (ESC/CSI, BS, BEL, CR, C1…) показываются как
 * `\x1b`, `\x08`…, символы формата — как `\u202e`… Иначе аргументы вызова могли бы стереть,
 * переписать или переставить в терминале то, что пользователь одобряет.
 */
export function visible(text: string): string {
  return text.replace(CONTROL, (ch) => {
    const code = ch.codePointAt(0) as number;
    return code <= 0xff
      ? `\\x${code.toString(16).padStart(2, "0")}`
      : `\\u${code.toString(16).padStart(4, "0")}`;
  });
}

/**
 * Панель действия (Python `_panel`: заголовок `<tool> wants to run` и полоса `┃` слева).
 * Без рамки и подсветки: текстовый терминал.
 */
export function renderPanel(request: ApprovalAction): string {
  // до разбиения на строки: иначе CR и прочие разделители Python `splitlines` пропали бы
  const body = splitlines(visible(describeAction(request)))
    .map((line) => (line ? `┃ ${line}` : "┃"))
    .join("\n");
  return `${visible(request.name || "tool")} wants to run\n${body}\n\n`;
}

const CHOICE = "[Enter] approve · [e] edit · [a] always · [n] reject > ";
/** Ответы, которые диалог понимает; на любой другой вопрос повторяется. */
const CHOICES: ReadonlySet<string> = new Set([
  "",
  "y",
  "yes",
  "n",
  "no",
  "a",
  "always",
  "e",
  "edit",
]);

async function ask(io: PromptIO, question: string): Promise<string> {
  try {
    return await io.ask(question);
  } catch (err) {
    throw new ApprovalInterrupted(err instanceof Error ? err.message : String(err));
  }
}

/** Ответ человека никогда не проходит через выбор прав, даже при --yes. */
async function promptQuestion(args: ApprovalAction["args"], io: PromptIO): Promise<PromptDecision> {
  const parsed = UserQuestion.safeParse(args);
  if (!parsed.success) return { type: "reject" };
  const { question, options, multiple } = parsed.data;
  io.print(`\n${visible(question)}\n`);
  for (const [i, option] of options.entries())
    io.print(`  ${i + 1}. ${visible(option).replaceAll("\n", "\\n")}\n`);
  const hint = options.length
    ? `${multiple ? "Номера через запятую" : "Номер"} или свой ответ (= для буквального ввода)`
    : "Ваш ответ";
  for (;;) {
    const line = (await ask(io, `${hint} · Enter пропустить > `)).trim();
    if (!line) return { type: "reject" };
    if (options.length && /^[\d,\s]+$/.test(line)) {
      const numbers = line.split(/[,\s]+/);
      if (
        (!multiple && numbers.length !== 1) ||
        numbers.some((n) => !/^[1-6]$/.test(n) || Number(n) > options.length)
      ) {
        io.print("Проверьте номера вариантов. Для своего ответа начните строку с =.\n");
        continue;
      }
      const answers = [...new Set(numbers)].map((n) => options[Number(n) - 1]);
      return { type: "edit", args: { answers } };
    }
    const answer = options.length ? line.replace(/^=/, "").trim() : line;
    if (answer.length > 4000) io.print("Сократите ответ до 4000 символов.\n");
    else if (answer) return { type: "edit", args: { answers: [answer] } };
  }
}

/**
 * Показать ожидающее действие и получить решение (Python `prompt_decision`). Ctrl+C или EOF на
 * любом вопросе — {@link ApprovalInterrupted}: такой ответ никогда не считается одобрением.
 */
export async function promptDecision(
  request: ApprovalAction,
  io: PromptIO,
): Promise<PromptDecision> {
  if (request.name === "ask_user") return promptQuestion(request.args, io);
  io.print(renderPanel(request));
  // Отличие от Python (там незнакомый ответ — одобрение): незнакомый ответ, в том числе
  // набранный в русской раскладке (`т`, `н`), — вопрос повторяется
  let choice = pyLower(strip(await ask(io, CHOICE)));
  while (!CHOICES.has(choice)) choice = pyLower(strip(await ask(io, CHOICE)));

  if (choice === "" || choice === "y" || choice === "yes") return { type: "approve" };

  if (choice === "n" || choice === "no") {
    const reason = strip(await ask(io, "reason > "));
    return { type: "reject", message: reason || "rejected by user" };
  }

  if (choice === "a" || choice === "always") {
    const args = request.args ?? {};
    const rule = request.suggested_rule || suggestRule(request.name, args);
    // составной команде нужно правило на каждую программу; правило без правки агент
    // сохраняет все
    const shown = (request.suggested_rules?.length ? request.suggested_rules : [rule]).join(" + ");
    const edited = strip(await ask(io, `rule [${visible(shown)}] > `));
    return { type: "approve", always: edited || rule };
  }

  if (choice === "e" || choice === "edit") {
    const args = { ...(request.args ?? {}) };
    if (request.name === "execute") {
      const replacement = strip(await ask(io, "new command > "));
      if (replacement) {
        args.command = replacement;
        return { type: "edit", args };
      }
    } else if (io.env.EDITOR) {
      io.print("inline editing is not wired yet; approving as-is\n");
    }
    return { type: "approve" };
  }

  // «» / y / yes — разрешить один раз
  return { type: "approve" };
}
