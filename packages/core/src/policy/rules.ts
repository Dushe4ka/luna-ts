/**
 * Правила allow / ask / deny вида `<инструмент или группа>:<шаблон fnmatch>`, файлы правил,
 * проверка «безопасных» allow-правил и подсказки правил (порт `luna_core.policy`, до
 * `class Decision`).
 *
 * Безопасность прежде всего: путь или команда, записанные иначе (`src/../.env`, ` rm`,
 * `RM.EXE`, команда внутри `$(...)`), не должны проскользнуть мимо deny-правила.
 */

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { parse, TomlDate } from "smol-toml";
import { LunaError } from "../errors.ts";
import { realpathLoose } from "../platform/paths.ts";
import { fnmatch, fnmatchcase } from "./fnmatch.ts";
import { DEFAULT_PLATFORM, type PolicyPlatform } from "./platform.ts";
import { isSpace, pyCasefold, pyRepr, pyStr, pyTruthy, splitWords, strip } from "./pystr.ts";
import { type CommandParts, programName, roughSplit, splitCommand } from "./shellsplit.ts";
import { PY_SPACE, PY_WORD } from "./unicode-py.ts";

export const MUTATING_FILE_TOOLS: ReadonlySet<string> = new Set([
  "write_file",
  "edit_file",
  "delete",
]);
export const DEFAULT_APPROVAL: ReadonlySet<string> = new Set([
  "write_file",
  "edit_file",
  "delete",
  "execute",
]);
const GROUPS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["write", MUTATING_FILE_TOOLS],
  ["fs", new Set(["write_file", "edit_file", "delete", "read_file", "ls", "glob", "grep"])],
]);

/** Имена групп в правилах (`*` — любой инструмент), кроме имён самих инструментов. */
export const RULE_GROUPS: readonly string[] = Object.freeze(["*", ...GROUPS.keys()]);

export type RuleKind = "allow" | "deny" | "ask";
const KINDS: readonly RuleKind[] = ["allow", "deny", "ask"];

/** Python `str.partition(sep)`. */
function partition(s: string, sep: string): [string, string, string] {
  const at = s.indexOf(sep);
  return at < 0 ? [s, "", ""] : [s.slice(0, at), sep, s.slice(at + sep.length)];
}

/** CPython `posixpath.normpath`. */
export function posixNormpath(path: string): string {
  if (!path) return ".";
  let initial = path.startsWith("/") ? 1 : 0;
  if (initial && path.startsWith("//") && !path.startsWith("///")) initial = 2;
  const comps: string[] = [];
  for (const comp of path.split("/")) {
    if (comp === "" || comp === ".") continue;
    if (comp !== ".." || (!initial && !comps.length) || (comps.length && comps.at(-1) === "..")) {
      comps.push(comp);
    } else if (comps.length) {
      comps.pop();
    }
  }
  const out = "/".repeat(initial) + comps.join("/");
  return out || ".";
}

/**
 * Путь относительно проекта в POSIX-форме со схлопнутыми `..` / `.` / `/` (порт `_relpath`).
 *
 * Без схлопывания `src/../.env` отличался бы от `.env` и обходил deny-правило. На Windows
 * `\` — тоже разделитель и превращается в `/` и в субъектах, и в шаблонах.
 */
export function relPath(raw: string, platform: PolicyPlatform = DEFAULT_PLATFORM): string {
  if (!raw) return "";
  const text = platform.windows ? raw.replaceAll("\\", "/") : raw;
  // `PurePosixPath(...).as_posix()` перед `normpath` ничего не меняет в результате
  let lo = 0;
  const norm = posixNormpath(text);
  while (lo < norm.length && norm[lo] === "/") lo++;
  return norm.slice(lo);
}

/** Часть шаблона fnmatch с подстановкой: от неё и дальше путь не раскрывается. */
const GLOB_PART = /[*?[]/;

/**
 * Абсолютный шаблон пути с раскрытой буквальной частью — так, как {@link Workspace} раскрывает
 * субъект правила (`realpathLoose`), — или `null`, если раскрывать нечего.
 *
 * В `full` субъектом правила для файла вне проекта служит настоящий путь, а пользователь пишет
 * deny-правило путём, который видит сам: через симлинк (`/tmp` → `/private/tmp` на macOS)
 * или коротким именем 8.3 Windows (`C:/Users/RUNNER~1`). Без раскрытия шаблона такое правило
 * молча не срабатывало бы. Раскрывается только начало до первой части с `*?[`; на хосте
 * Windows разделитель шаблона — и `\`, и `/`. Шаблон относительно проекта не трогается.
 *
 * `~`, `~/…` (на хосте Windows и `~\…`) — домашний каталог `home` (по умолчанию
 * `os.homedir()`), раскрытый так же: deny `fs:~/.ssh/**` в `full` ловит настоящий
 * `<home>/.ssh/id_rsa`. Сам шаблон как записан по-прежнему сверяется отдельно (`<root>/~/…`).
 */
export function canonicalPattern(
  pattern: string,
  opts: { hostWindows?: boolean; home?: string } = {},
): string | null {
  const hostWindows = opts.hostWindows ?? process.platform === "win32";
  let source = pattern;
  if (pattern === "~" || pattern.startsWith("~/") || (hostWindows && pattern.startsWith("~\\"))) {
    const home = opts.home ?? homedir();
    if (!isAbsolute(home)) return null;
    source = home + pattern.slice(1);
  }
  if (!isAbsolute(source)) return null;
  const text = hostWindows ? source.replaceAll("\\", "/") : source;
  const parts = text.split("/");
  let glob = parts.findIndex((part) => GLOB_PART.test(part));
  if (glob < 0) glob = parts.length;
  // `/*`, `C:/*`: буквальной части, кроме корня, нет — раскрывать нечего
  if (glob <= 1) return null;
  let real: string;
  try {
    real = realpathLoose(parts.slice(0, glob).join("/"));
  } catch {
    return null; // петля ссылок: остаётся шаблон как записан
  }
  if (hostWindows) real = real.replaceAll("\\", "/");
  const out = [real.replace(/\/+$/, ""), ...parts.slice(glob)].join("/") || "/";
  return out === text && source === pattern ? null : out;
}

/** Аргумент `args[key]` как Python `args.get(key, fallback)`. */
function argOr(args: Record<string, unknown>, key: string, fallback: unknown): unknown {
  return Object.hasOwn(args, key) && args[key] !== undefined ? args[key] : fallback;
}

function subjectOf(tool: string, args: Record<string, unknown>, platform: PolicyPlatform): string {
  if (tool === "execute") return strip(pyStr(argOr(args, "command", "")));
  // `file` — аргумент LSP-инструментов: правила с путём применяются и к ним
  const raw = argOr(args, "file_path", argOr(args, "path", argOr(args, "file", "")));
  // Python: `if not raw: return ""`, затем `str(raw)`
  if (!pyTruthy(raw)) return "";
  return relPath(pyStr(raw), platform);
}

function toolMatches(ruleTool: string, tool: string): boolean {
  return ruleTool === "*" || ruleTool === tool || (GROUPS.get(ruleTool)?.has(tool) ?? false);
}

/**
 * На Windows приводит буквальное слово-программу deny/ask-шаблона к {@link programName}:
 * `execute:rm.exe *` должен ловить `rm` и `RM.EXE`. Слово с `*?[` остаётся как есть.
 */
function foldProgram(pattern: string, platform: PolicyPlatform): string {
  if (!platform.windows) return pattern;
  const [word, sep, rest] = partition(pattern, " ");
  if (!word || /[*?[]/.test(word)) return pattern;
  return programName(word, platform) + sep + rest;
}

/** Строка так, как её видит нечувствительная к регистру ФС (NFC + Python `casefold()`). */
function foldPath(text: string): string {
  return pyCasefold(text.normalize("NFC"));
}

const PROBE_LETTERS = "abcdefghijklmnopqrstuvwxyz0123456789_";

const swapcase = (s: string): string =>
  Array.from(s, (ch) => {
    const lower = ch.toLowerCase();
    return ch === lower ? ch.toUpperCase() : lower;
  }).join("");

/**
 * Не различает ли ФС каталога `root` регистр букв (по умолчанию macOS / Windows).
 *
 * Пробует временным файлом; если проба сама не удалась — `true`: deny-правила тогда
 * совпадают чаще, а не реже.
 */
export function caseInsensitiveFs(root: string): boolean {
  let suffix = "";
  for (let k = 0; k < 8; k++) {
    suffix += PROBE_LETTERS[Math.floor(Math.random() * PROBE_LETTERS.length)];
  }
  const name = `.luna-CaseProbe-${suffix}`;
  const probe = join(root, name);
  let fd: number;
  try {
    fd = openSync(probe, "wx", 0o600);
  } catch {
    return true;
  }
  try {
    return existsSync(join(root, swapcase(name)));
  } finally {
    closeSync(fd);
    rmSync(probe, { force: true });
  }
}

/** Файл правил существует, но его нельзя прочитать или разобрать. */
export class RulesFileError extends LunaError {
  override name = "RulesFileError";
}

/** Правило, которое «всегда разрешать» не сохраняет: оно разрешило бы любые команды. */
export class UnsafeRule extends LunaError {
  override name = "UnsafeRule";
}

export interface RulesInit {
  allow: string[];
  deny: string[];
  ask: string[];
  /** Сравнивать шаблоны путей без учёта регистра (для нечувствительных к регистру проектов). */
  foldCase: boolean;
  /** Домашний каталог для шаблонов `~/…` (по умолчанию `os.homedir()`; в тестах — временный). */
  home: string;
}

type Table = Record<string, unknown>;

const isTable = (value: unknown): value is Table =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof TomlDate) &&
  !(value instanceof Date);

/** Правила allow / ask / deny вида `<инструмент или группа>:<шаблон fnmatch>`. */
export class Rules {
  allow: string[];
  deny: string[];
  ask: string[];
  foldCase: boolean;
  /** Домашний каталог для `~/…`; `undefined` — `os.homedir()` в момент сверки. */
  readonly home: string | undefined;
  readonly platform: PolicyPlatform;

  constructor(init: Partial<RulesInit> = {}, platform: PolicyPlatform = DEFAULT_PLATFORM) {
    this.allow = init.allow ?? [];
    this.deny = init.deny ?? [];
    this.ask = init.ask ?? [];
    this.foldCase = init.foldCase ?? false;
    this.home = init.home;
    this.platform = platform;
  }

  /**
   * `outside` — субъект — настоящий путь вне проекта в `full` (это знает только `Policy`):
   * только тогда он сверяется ещё и с раскрытым шаблоном (`canonicalPattern`). По виду строки
   * это не угадывается: ниже `full` внешний путь Windows приходит как `C:/…` из `relPath`.
   */
  private hit(
    rules: readonly string[],
    tool: string,
    subject: string,
    fold = false,
    outside = false,
  ): boolean {
    for (const rule of rules) {
      const [ruleTool, , raw] = partition(rule, ":");
      if (!toolMatches(ruleTool, tool)) continue;
      let pattern = raw;
      if (fold && tool === "execute") pattern = foldProgram(pattern, this.platform);
      if (tool !== "execute") {
        // шаблон как записан и, для абсолютного, его настоящий путь (см. `canonicalPattern`)
        const real = outside
          ? canonicalPattern(raw, {
              hostWindows: this.platform.windows,
              ...(this.home !== undefined ? { home: this.home } : {}),
            })
          : null;
        const patterns = real === null ? [raw] : [raw, real];
        for (const candidate of patterns.map((p) => relPath(p, this.platform))) {
          if (this.foldCase) {
            if (fnmatchcase(foldPath(subject), foldPath(candidate))) return true;
          } else if (fnmatch(subject, candidate, this.platform)) {
            return true;
          }
        }
        continue;
      }
      if (fnmatch(subject, pattern, this.platform)) return true;
      // `execute:ls *` покрывает и голый `ls`
      if (
        tool === "execute" &&
        pattern.endsWith(" *") &&
        fnmatch(subject, pattern.slice(0, -2), this.platform)
      ) {
        return true;
      }
    }
    return false;
  }

  /** Покрывает ли allow-правило `subject` вызова `tool` (без свёртки программы). */
  hitAllow(tool: string, subject: string): boolean {
    return this.hit(this.allow, tool, subject);
  }

  /**
   * `"deny"`, `"ask"`, `"allow"` или `null` (deny сильнее всех).
   *
   * `outside: true` — путь-субъект уже раскрыт `Policy` в настоящий путь вне проекта (уровень
   * `full`): абсолютные шаблоны и `~/…` сверяются тогда и в раскрытом виде.
   */
  match(
    tool: string,
    args: Record<string, unknown>,
    opts: { outside?: boolean } = {},
  ): RuleKind | null {
    const subject = subjectOf(tool, args, this.platform);
    if (tool === "execute") return this.matchExecute(subject);
    const outside = opts.outside === true;
    for (const kind of ["deny", "ask", "allow"] as const) {
      if (this.hit(this[kind], tool, subject, false, outside)) return kind;
    }
    return null;
  }

  private static coversExecute(rules: readonly string[]): boolean {
    return rules.some((r) => toolMatches(partition(r, ":")[0], "execute"));
  }

  /**
   * Сверка строки shell по сегментам (см. `shellsplit.ts`).
   *
   * deny / ask: хватает совпадения всей строки, любого разобранного сегмента или любого
   * слепого к кавычкам куска. allow: каждая простая команда должна совпасть и при чтении
   * bash (`$'...'` — ANSI-C), и при чтении POSIX `sh`; неразбираемая строка правилом не
   * разрешается никогда. Если грубая сетка сдалась, строка запрещается при любом deny-правиле
   * на `execute`, иначе — вопрос. На Windows строка с одним из {@link WINDOWS_RUNNERS}
   * при deny-правиле на `execute` — вопрос: их полезная нагрузка не разбирается.
   */
  private matchExecute(command: string): RuleKind | null {
    const platform = this.platform;
    const readings: (CommandParts | null)[] = [splitCommand(command, { platform })];
    if (command.includes("$'")) readings.push(splitCommand(command, { ansiC: false, platform }));
    const rough = roughSplit(command, platform);
    if (!rough.complete) {
      // сетка сдалась: fail closed (yolo не пропускает "ask")
      return Rules.coversExecute(this.deny) ? "deny" : "ask";
    }
    const subjects = [command, ...rough.pieces];
    for (const parts of readings) if (parts) subjects.push(...parts.subjects);
    for (const kind of ["deny", "ask"] as const) {
      const rules = this[kind];
      if (subjects.some((s) => this.hit(rules, "execute", s, true))) return kind;
    }
    if (platform.windows && Rules.coversExecute(this.deny)) {
      // нагрузку `cmd /c`, `wsl`, `powershell -c` ... не разбираем — deny её не видит: вопрос
      for (const s of subjects) {
        const first = splitWords(s)[0];
        if (first !== undefined && WINDOWS_RUNNERS.has(programName(first, platform))) return "ask";
      }
    }
    const parsed: CommandParts[] = [];
    for (const parts of readings) {
      if (parts === null) return null;
      parsed.push(parts);
    }
    if (parsed.some((parts) => parts.elevated.length)) return null; // sudo/env/LD_PRELOAD=...
    let commands = parsed.flatMap((parts) => parts.commands.filter((c) => !isShellSyntax(c)));
    if (!commands.length) commands = [command];
    return commands.every((c) => this.hit(this.allow, "execute", c)) ? "allow" : null;
  }

  /**
   * Сливает файлы правил по порядку; отсутствующий файл пропускается.
   *
   * Fail closed: нечитаемый или невалидный файл — {@link RulesFileError}, а не пропуск,
   * иначе его deny-правила молча потерялись бы.
   */
  static load(paths: readonly string[], platform: PolicyPlatform = DEFAULT_PLATFORM): Rules {
    const rules = new Rules({}, platform);
    for (const path of paths) {
      const data = readRules(path);
      const table = Object.hasOwn(data, "permissions") ? data.permissions : data;
      if (!isTable(table)) throw new RulesFileError(`${path}: [permissions] must be a table`);
      for (const kind of KINDS) {
        const values = Object.hasOwn(table, kind) ? table[kind] : [];
        if (Array.isArray(values)) {
          const dest = rules[kind];
          // как Python `dest += [...]`: сверка только с уже слитыми правилами
          const fresh = values.filter(
            (r): r is string => typeof r === "string" && !dest.includes(r),
          );
          dest.push(...fresh);
        }
      }
    }
    return rules;
  }
}

/**
 * Разбор TOML вместо Python `tomllib`: BOM в начале — ошибка (smol-toml его пропускает).
 *
 * Принятое расхождение: smol-toml понимает формы TOML 1.1, которые `tomllib` (TOML 1.0)
 * отвергает: `\xHH` и `\e` в строках, время без секунд, невозможные даты, висячая запятая
 * и перевод строки в inline-таблице. Это не fail-open: такой файл читается так, как написан,
 * его deny-правила не теряются.
 */
function parseToml(text: string): Table {
  if (text.startsWith("﻿")) throw new Error("Invalid statement (at line 1, column 1)");
  return parse(text) as Table;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Строгое UTF-8 с сохранением BOM (как `bytes.decode()` в `tomllib.load`). */
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function readRules(path: string): Table {
  let text: string;
  try {
    text = UTF8.decode(readFileSync(path));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw rulesFileError(path, err);
  }
  try {
    return parseToml(text);
  } catch (err) {
    throw rulesFileError(path, err);
  }
}

function rulesFileError(path: string, err: unknown): RulesFileError {
  return new RulesFileError(
    `cannot load permission rules from ${path}: ${errorText(err)} ` +
      "(fix or remove the file; its deny rules would otherwise be lost)",
    { cause: err },
  );
}

// Python `^\[\s*permissions\s*\][ \t]*(#.*)?$` с `re.MULTILINE`: строки делит только `\n`
// (в JS-режиме `m` ещё и `\r`, `U+2028`, `U+2029`), `.` — всё, кроме `\n`
const PERM_HEADER = new RegExp(
  `(?<![^\\n])\\[[${PY_SPACE}]*permissions[${PY_SPACE}]*\\][ \\t]*(?:#[^\\n]*)?(?=\\n|$)`,
  "u",
);
const NEXT_HEADER = /(?<![^\n])\[/;

/** Чтение в текстовом режиме Python: строгое UTF-8 и универсальные переводы строк. */
function readText(path: string): string {
  return UTF8.decode(readFileSync(path)).replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

/**
 * Добавляет `rule` в список `kind` TOML-файла с таблицей `[permissions]`.
 *
 * Отсутствующий файл создаётся с голой таблицей `[permissions]`. Существующий файл обязан
 * разбираться как TOML: битый файл не трогается, а бросается {@link LunaError} (иначе его
 * правила пропали бы при перезаписи). Если в файле только правила (или проектная форма
 * `permissions.toml` с `allow`/`deny`/`ask` на верхнем уровне), он переписывается целиком;
 * если есть и другие таблицы, заменяется только секция `[permissions]`, остальные строки
 * сохраняются байт в байт. `wholeTools` — как у {@link checkRuleSafe}.
 */
export function appendRule(
  path: string,
  rule: string,
  kind: RuleKind = "allow",
  platform: PolicyPlatform = DEFAULT_PLATFORM,
  wholeTools?: ReadonlySet<string>,
): string {
  if (kind === "allow") checkRuleSafe(rule, platform, wholeTools);
  let raw = "";
  let data: Table = {};
  if (existsSync(path)) {
    try {
      raw = readText(path);
    } catch (err) {
      // битый UTF-8 (TypeError из TextDecoder): файл не трогаем
      if (err instanceof TypeError) throw rulesFileError(path, err);
      throw err;
    }
    try {
      data = strip(raw) ? parseToml(raw) : {};
    } catch (err) {
      throw new LunaError(`${path} is not valid TOML: ${errorText(err)}`, { cause: err });
    }
  }
  const hasHeader = Object.hasOwn(data, "permissions");
  const table = hasHeader ? data.permissions : data;
  if (!isTable(table)) throw new LunaError(`${path}: [permissions] must be a table`);
  const own = hasHeader ? new Set(["permissions"]) : new Set(KINDS as readonly string[]);
  const foreign = Object.keys(data).some((key) => !own.has(key));
  const lists = {} as Record<RuleKind, string[]>;
  for (const k of KINDS) {
    const values = Object.hasOwn(table, k) ? table[k] : [];
    if (!Array.isArray(values) || !values.every((v) => typeof v === "string")) {
      throw new LunaError(`${path}: permissions.${k} must be a list of strings`);
    }
    lists[k] = [...values];
  }
  if (!lists[kind].includes(rule)) lists[kind].push(rule);
  const block = permissionsBlock(lists);
  const text = foreign ? splicePermissions(raw, block) : block;
  try {
    parseToml(text);
  } catch (err) {
    throw new LunaError(
      `cannot add a rule to ${path} without breaking it (${errorText(err)}); edit it by hand`,
      { cause: err },
    );
  }
  mkdirSync(dirname(path), { recursive: true });
  // Python `write_text` в текстовом режиме: `\n` → `os.linesep`
  writeFileSync(path, process.platform === "win32" ? text.replaceAll("\n", "\r\n") : text, "utf8");
  return path;
}

function permissionsBlock(lists: Record<RuleKind, string[]>): string {
  const lines = ["[permissions]"];
  for (const k of KINDS) {
    const values = lists[k];
    if (values.length) lines.push(`${k} = [`, ...values.map((r) => `    ${tomlStr(r)},`), "]");
  }
  return `${lines.join("\n")}\n`;
}

/** Заменяет таблицу `[permissions]` в `raw` на `block` или дописывает её в конец. */
function splicePermissions(raw: string, block: string): string {
  const match = PERM_HEADER.exec(raw);
  if (!match) {
    const sep = !raw ? "" : raw.endsWith("\n") ? "\n" : "\n\n";
    return raw + sep + block;
  }
  const headerEnd = match.index + match[0].length;
  const rest = raw.slice(headerEnd);
  const next = NEXT_HEADER.exec(rest);
  const end = headerEnd + (next ? next.index : rest.length);
  return raw.slice(0, match.index) + block + raw.slice(end);
}

const CONTROL_ESCAPES: Readonly<Record<string, string>> = {
  "\\": "\\\\",
  '"': '\\"',
  "\n": "\\n",
  "\t": "\\t",
  "\r": "\\r",
};

/** Базовая строка TOML: экранирует `\`, кавычки и управляющие символы. */
function tomlStr(value: string): string {
  let out = "";
  for (const ch of value) {
    const escaped = CONTROL_ESCAPES[ch];
    if (escaped !== undefined) out += escaped;
    else if ((ch.codePointAt(0) as number) < 0x20) {
      out += `\\u${(ch.codePointAt(0) as number).toString(16).padStart(4, "0")}`;
    } else out += ch;
  }
  return `"${out}"`;
}

const NO_TOOLS: ReadonlySet<string> = new Set();

// Имя программы, которое может назвать правило «всегда разрешать»: без glob, кавычек, `$`, `=`
const PLAIN_PROGRAM = /^[A-Za-z0-9_./+-]+$/;

/**
 * Программы, запускающие другие команды (оболочки, `eval`, обёртки привилегий и процессов,
 * `xargs` / `find -exec`): `execute:<одна из них> *` разрешило бы что угодно, поэтому
 * «всегда разрешать» её не предлагает и не сохраняет.
 */
// biome-ignore format: список как в Python
export const RUNNER_PROGRAMS: ReadonlySet<string> = new Set([
  "sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh",
  "eval", "exec", "source", ".", "env", "command", "builtin",
  "sudo", "doas", "su", "xargs", "find", "nohup", "nice", "timeout",
  "time", "stdbuf", "watch", "busybox", "parallel",
  "cmd", "cmd.exe", "powershell", "pwsh", "wsl", "start", "cygstart", "winpty",
]);

/**
 * Программы Windows, запускающие строку, которую разборщик Luna не читает (`cmd /c`, `wsl`,
 * `powershell -c` ...): при любом deny-правиле на `execute` строка с ними — вопрос.
 */
export const WINDOWS_RUNNERS: ReadonlySet<string> = new Set([
  "cmd",
  "powershell",
  "pwsh",
  "wsl",
  "start",
  "cygstart",
  "winpty",
]);

/**
 * Бросает {@link UnsafeRule}, если `rule` нельзя сохранить как allow-правило.
 *
 * Правило для `execute` должно называть простую программу (`execute:pytest *`,
 * `execute:./run.sh *`), не glob (`execute:*`, `execute:? *`), не переменную и не запускатель
 * команд вроде `bash`. Правило для файлового инструмента или группы не должно быть голым
 * «всё подряд» (`write_file:*`, `delete:**`, `write:*\/**`).
 *
 * `wholeTools` — инструменты, которые спрашивают по флагу `requiresApproval` (мутирующие
 * MCP): правило на такой инструмент целиком (`srv_write:`, `srv_write:*`) и есть «всегда
 * разрешать» вызова без пути, поэтому оно сохраняется.
 */
export function checkRuleSafe(
  rule: string,
  platform: PolicyPlatform = DEFAULT_PLATFORM,
  wholeTools: ReadonlySet<string> = NO_TOOLS,
): void {
  const [tool, , pattern] = partition(rule, ":");
  if (tool !== "execute" && !wholeTools.has(tool) && matchesEverything(pattern)) {
    throw new UnsafeRule(`refusing to save ${pyRepr(rule)}: it matches every path`);
  }
  if (!toolMatches(tool, "execute")) return;
  const program = splitWords(pattern)[0] ?? "";
  if (!PLAIN_PROGRAM.test(program)) {
    throw new UnsafeRule(
      `refusing to save ${pyRepr(rule)}: ${pyRepr(program)} is not a plain program name`,
    );
  }
  if (RUNNER_PROGRAMS.has(programName(program, platform))) {
    throw new UnsafeRule(
      `refusing to save ${pyRepr(rule)}: ${pyRepr(program)} can run any command`,
    );
  }
}

/** Шаблон пути только из `*`, `/` и `.` (`**\/*`) с хотя бы одной звёздочкой. */
function matchesEverything(pattern: string): boolean {
  const stripped = strip(pattern);
  return !stripped || (stripped.includes("*") && /^[*/.]+$/.test(stripped));
}

const GLOB_ESCAPES: Readonly<Record<string, string>> = { "*": "[*]", "?": "[?]", "[": "[[]" };

/** Экранирует метасимволы `fnmatch`, чтобы шаблон совпадал только с `path`. */
function globEscape(path: string): string {
  return path.replace(/[*?[]/g, (ch) => GLOB_ESCAPES[ch] as string);
}

const SYNTAX_TERMINATORS: ReadonlySet<string> = new Set(["done", "fi", "esac", "}"]);
// Python `^(?:for|select)\s+\w+(?:\s+in(?:\s.*)?)?$`; линейно: `\s+` и `\w+` не пересекаются
const LOOP_HEADER = new RegExp(
  `^(?:for|select)[${PY_SPACE}]+[${PY_WORD}]+(?:[${PY_SPACE}]+in(?:[${PY_SPACE}][^\\n]*)?)?$`,
  "u",
);

/**
 * Python `^case\s.*\sin\s.*$|^case\s.*\sin$` (`.` — всё, кроме `\n`) без регулярки:
 * `.*\sin\s.*$` с откатом квадратичен на строке с многими ` in ` и `\n` в конце.
 * `text = "case" s1 X s2 "in" [s3 Y]`, где `X` и `Y` без `\n`.
 */
function isCaseHeader(text: string): boolean {
  if (!text.startsWith("case") || text.length < 5 || !isSpace(text[4] as string)) return false;
  const firstNl = text.indexOf("\n", 5);
  const lastNl = text.lastIndexOf("\n");
  const last = Math.min(firstNl < 0 ? text.length : firstNl, text.length - 3);
  for (let i = 5; i <= last; i++) {
    if (!isSpace(text[i] as string) || text[i + 1] !== "i" || text[i + 2] !== "n") continue;
    const after = i + 3;
    if (after === text.length) return true;
    if (isSpace(text[after] as string) && lastNl <= after) return true;
  }
  return false;
}

/**
 * Это «команда» из одного синтаксиса shell: `done`, `fi`, `for x in a b`?
 *
 * `splitCommand` перечисляет терминаторы и заголовки циклов/условий рядом с настоящими
 * командами; сами по себе они ничего не запускают (перенаправление или `$(...)` / обратная
 * кавычка в заголовке — уже не синтаксис: последние перечислены отдельно).
 */
export function isShellSyntax(simple: string): boolean {
  const text = strip(simple);
  if (SYNTAX_TERMINATORS.has(text)) return true;
  if (["$(", "`", "<", ">"].some((token) => text.includes(token))) return false;
  return LOOP_HEADER.test(text) || isCaseHeader(text);
}

function programRule(command: string, platform: PolicyPlatform): string | null {
  const first = splitWords(command)[0];
  if (first === undefined) return null;
  const rule = `execute:${first} *`;
  try {
    checkRuleSafe(rule, platform);
  } catch (err) {
    if (err instanceof UnsafeRule) return null;
    throw err;
  }
  return rule;
}

/**
 * Все правила, которые разрешат этот вызов в следующий раз.
 *
 * Для `execute` — по правилу `execute:<программа> *` на каждую простую команду строки,
 * кроме уже разрешённых `rules`. Пусто, если у какой-то команды нет безопасного правила
 * (glob или имя в кавычках, переменная, запускатель команд — см. {@link checkRuleSafe}) или
 * строка не разбирается: тогда «всегда» может сохранить только {@link suggestRule}.
 */
export function suggestRules(
  tool: string,
  args: Record<string, unknown>,
  rules?: Rules,
  platform: PolicyPlatform = DEFAULT_PLATFORM,
): string[] {
  if (tool !== "execute") return [suggestRule(tool, args, platform)];
  const command = pyStr(argOr(args, "command", ""));
  const out: string[] = [];
  for (const ansiC of [true, false]) {
    const reading = splitCommand(command, { ansiC, platform });
    if (reading === null) return [];
    for (const simple of reading.commands) {
      if (isShellSyntax(simple)) continue;
      if (rules?.hitAllow("execute", simple)) continue;
      const rule = programRule(simple, platform);
      if (rule === null) return [];
      if (!out.includes(rule)) out.push(rule);
    }
  }
  return out;
}

/** Правило, которое разрешит этот вызов в следующий раз. */
export function suggestRule(
  tool: string,
  args: Record<string, unknown>,
  platform: PolicyPlatform = DEFAULT_PLATFORM,
): string {
  if (tool === "execute") {
    const command = pyStr(argOr(args, "command", ""));
    const parts = splitCommand(command, { platform });
    const program = parts?.firstProgram ?? splitWords(command)[0] ?? null;
    return program ? `execute:${program} *` : "execute:*";
  }
  // файл с именем `*` не должен превратиться в `write_file:*`
  return `${tool}:${globEscape(subjectOf(tool, args, platform))}`;
}
