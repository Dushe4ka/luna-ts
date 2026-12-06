/**
 * Разбор аргументов подкоманд `luna config|sessions|skills|mcp|agents|subagents` с текстами
 * ошибок Python `argparse` (usage, `error: …`, код выхода 2). Поддержано то, что нужно этим подкомандам:
 * одна подкоманда, позиционные (обязательные и `?`), опции-флаги и опции со значением
 * (`--x v`, `--x=v`, уникальный префикс), `--`, `-h`/`--help`.
 */
import { pyRepr } from "@luna/core";

/** Опция подкоманды: флаг или значение. */
export interface OptionSpec {
  kind: "flag" | "value";
  /** Проверка и преобразование значения; бросает `ArgTypeError`. */
  convert?: (raw: string) => unknown;
}

export interface SubSpec {
  /** `luna sessions prune` и т. п. */
  prog: string;
  /** Строка `usage: …` дословно как у Python. */
  usage: string;
  /** Обязательные позиционные по порядку. */
  required?: string[];
  /** Необязательные позиционные (`nargs="?"`) после обязательных. */
  optional?: string[];
  options?: Record<string, OptionSpec>;
}

export interface GroupSpec {
  prog: string;
  usage: string;
  subs: Record<string, SubSpec>;
  /** Подкоманда без имени (Python `required=False`); нет — «arguments are required: cmd». */
  defaultSub?: string;
}

/** Ошибка значения опции (Python `argparse.ArgumentTypeError`). */
export class ArgTypeError extends Error {
  override name = "ArgTypeError";
}

/** Python `parser.error`: usage, `prog: error: …`, выход 2. */
export class UsageError extends Error {
  override name = "UsageError";
  constructor(
    readonly usage: string,
    readonly prog: string,
    readonly detail: string,
    /** Разобранная подкоманда (для «unrecognized arguments»), если до неё дошли. */
    readonly cmd?: string,
  ) {
    super(detail);
  }

  text(): string {
    return `${this.usage}\n${this.prog}: error: ${this.detail}\n`;
  }
}

/** `-h` / `--help`: напечатать usage и выйти с 0. */
export class HelpRequested extends Error {
  override name = "HelpRequested";
  constructor(readonly usage: string) {
    super("help");
  }
}

export interface Parsed {
  cmd: string;
  args: Record<string, string | undefined>;
  options: Record<string, unknown>;
}

/** Python `argparse`: `-1`, `-.5` — отрицательные числа, а не опции. */
const NEGATIVE = /^-\d+$|^-\d*\.\d+$/;

const looksLikeOption = (arg: string): boolean =>
  arg.length > 1 && arg.startsWith("-") && !NEGATIVE.test(arg);

/** Опция по имени или уникальному префиксу (`allow_abbrev`); иначе `null`. */
function matchOption(
  options: Record<string, OptionSpec>,
  name: string,
): [string, OptionSpec] | null {
  if (Object.hasOwn(options, name)) return [name, options[name] as OptionSpec];
  const hits = Object.keys(options).filter((key) => key.startsWith(name));
  if (hits.length === 1) {
    const key = hits[0] as string;
    return [key, options[key] as OptionSpec];
  }
  return null;
}

/**
 * Разобрать `argv` подкоманды. Лишние аргументы возвращаются в `extras` (Python сообщает о
 * них в конце, с usage всей группы).
 */
function parseSub(
  spec: SubSpec,
  argv: readonly string[],
): {
  args: Record<string, string | undefined>;
  options: Record<string, unknown>;
  extras: string[];
} {
  const options: Record<string, unknown> = {};
  const positionals: string[] = [];
  const extras: string[] = [];
  const known = spec.options ?? {};
  let rest = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (rest || !looksLikeOption(arg)) {
      positionals.push(arg);
      continue;
    }
    if (arg === "--") {
      rest = true;
      continue;
    }
    if (arg === "-h" || arg === "--help") throw new HelpRequested(spec.usage);
    if (!arg.startsWith("--")) {
      extras.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg : arg.slice(0, eq);
    const match = matchOption(known, name);
    if (match === null) {
      extras.push(arg);
      continue;
    }
    const [key, opt] = match;
    if (opt.kind === "flag") {
      if (eq !== -1) {
        throw new UsageError(
          spec.usage,
          spec.prog,
          `argument ${key}: ignored explicit argument ${pyRepr(arg.slice(eq + 1))}`,
        );
      }
      options[key] = true;
      continue;
    }
    let raw: string;
    if (eq !== -1) {
      raw = arg.slice(eq + 1);
    } else {
      const next = argv[i + 1];
      if (next === undefined || looksLikeOption(next)) {
        throw new UsageError(spec.usage, spec.prog, `argument ${key}: expected one argument`);
      }
      raw = next;
      i++;
    }
    try {
      options[key] = opt.convert ? opt.convert(raw) : raw;
    } catch (err) {
      if (!(err instanceof ArgTypeError)) throw err;
      throw new UsageError(spec.usage, spec.prog, `argument ${key}: ${err.message}`);
    }
  }
  const required = spec.required ?? [];
  const optional = spec.optional ?? [];
  const missing = required.slice(positionals.length);
  if (missing.length > 0) {
    throw new UsageError(
      spec.usage,
      spec.prog,
      `the following arguments are required: ${missing.join(", ")}`,
    );
  }
  const args: Record<string, string | undefined> = {};
  const names = [...required, ...optional];
  names.forEach((name, i) => {
    args[name] = positionals[i];
  });
  extras.push(...positionals.slice(names.length));
  return { args, options, extras };
}

/** Разобрать `luna <group> <cmd> …`; ошибки — `UsageError`, `-h` — `HelpRequested`. */
export function parseGroup(group: GroupSpec, argv: readonly string[]): Parsed {
  const choices = Object.keys(group.subs);
  const extras: string[] = [];
  let i = 0;
  // опции до подкоманды: у группы их нет, кроме `-h`
  for (; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "-h" || arg === "--help") throw new HelpRequested(group.usage);
    if (arg === "--") {
      i++;
      break;
    }
    if (!looksLikeOption(arg)) break;
    extras.push(arg);
  }
  const name = argv[i];
  let cmd: string;
  let parsed: ReturnType<typeof parseSub>;
  if (name === undefined) {
    if (group.defaultSub === undefined) {
      throw new UsageError(group.usage, group.prog, "the following arguments are required: cmd");
    }
    cmd = group.defaultSub;
    parsed = { args: {}, options: {}, extras: [] };
  } else {
    if (!Object.hasOwn(group.subs, name)) {
      const listed = choices.map((c) => pyRepr(c)).join(", ");
      throw new UsageError(
        group.usage,
        group.prog,
        `argument cmd: invalid choice: ${pyRepr(name)} (choose from ${listed})`,
      );
    }
    cmd = name;
    parsed = parseSub(group.subs[name] as SubSpec, argv.slice(i + 1));
  }
  extras.push(...parsed.extras);
  if (extras.length > 0) {
    throw new UsageError(
      group.usage,
      group.prog,
      `unrecognized arguments: ${extras.join(" ")}`,
      name === undefined ? undefined : cmd,
    );
  }
  return { cmd, args: parsed.args, options: parsed.options };
}

/** Код выхода и вывод для `UsageError` / `HelpRequested`; иначе `null`. */
export function usageExit(
  err: unknown,
  io: { out: (text: string) => void; err: (text: string) => void },
): number | null {
  if (err instanceof HelpRequested) {
    io.out(`${err.usage}\n`);
    return 0;
  }
  if (err instanceof UsageError) {
    io.err(err.text());
    return 2;
  }
  return null;
}

/**
 * Python `_split_ddash`: аргументы до первого `--` (их разбирает `parseGroup`) и после него
 * (команда MCP-сервера для `luna mcp add NAME -- cmd args…`, как есть).
 */
export function splitDdash(argv: readonly string[]): [string[], string[]] {
  const i = argv.indexOf("--");
  return i === -1 ? [[...argv], []] : [argv.slice(0, i), argv.slice(i + 1)];
}
