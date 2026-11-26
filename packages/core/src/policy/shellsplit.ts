/**
 * Разбор командной строки shell на простые команды, которые сверяют правила политики.
 *
 * Перенос 1:1 `luna_core/shellsplit.py`. Правила `execute` — `fnmatch`-шаблоны по строке
 * команды. По всей строке `deny = ["execute:rm *"]` обходится через `cd x && rm -rf y`.
 * {@link splitCommand} режет строку на сегменты по разделителям shell (`&&`, `||`, `;`,
 * `|`, `&`, переводы строк, скобки подоболочек), вынимает тела `$(...)` / обратных кавычек
 * и полезную нагрузку `bash -c '...'` / `sh -c` / `eval` отдельными сегментами и
 * нормализует каждый сегмент (снимает ведущие `NAME=value`, ключевые слова shell и префиксы
 * `sudo` / `doas` / `command` / `env` / `exec` / `nohup` / `nice` / `stdbuf` / `time` /
 * `timeout`). Кавычки учитываются, включая bash-овские `$'...'` и here-doc: разделитель в
 * кавычках не режет. {@link roughSubjects} — слепой к кавычкам двойник, страховочная сетка
 * для deny/ask.
 *
 * Это консервативное приближение грамматики shell, а не полный парсер: строка, которую он
 * не может прочитать (несбалансированные кавычки или скобки), даёт `null`, и вызывающий
 * код обязан не разрешать её автоматически.
 */

import { DEFAULT_PLATFORM, type PolicyPlatform } from "./platform.ts";
import { ShlexError, shlexSplit } from "./shlex.ts";

// Классы символов Python `re` (Unicode-режим) и `str.isspace()`: `\s` JS не совпадает с
// Python (`\x1c`–`\x1f`, `\x85` есть только в Python, `\ufeff` — только в JS), а `\w` / `\d`
// в JS — только ASCII.
const WS =
  "\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const WORD = "\\p{L}\\p{N}_";
const DIGIT = "\\p{Nd}";
const IS_SPACE = new RegExp(`^[${WS}]$`, "u");
const STRIP = new RegExp(`^[${WS}]+|[${WS}]+$`, "gu");
const SPLIT_WS = new RegExp(`[${WS}]+`, "u");

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
// Слова, которые могут стоять перед командой, не будучи самой программой.
const LEADING: ReadonlySet<string> = new Set([
  "{",
  "!",
  "if",
  "then",
  "else",
  "elif",
  "while",
  "until",
  "do",
]);
// Префиксы, запускающие остаток строки как команду, и их опции, забирающие следующее слово.
const PREFIXES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["sudo", new Set(["-u", "-g", "-h", "-p", "-C", "-D", "-r", "-t", "-U", "-T"])],
  ["doas", new Set(["-u", "-C"])],
  ["command", new Set<string>()],
  ["env", new Set(["-u", "-C", "-S"])],
  ["exec", new Set(["-a"])],
  ["nohup", new Set<string>()],
  ["nice", new Set(["-n"])],
  ["stdbuf", new Set(["-i", "-o", "-e"])],
  ["time", new Set(["-f", "-o"])],
  ["timeout", new Set(["-s", "-k"])],
]);
// Позиционные слова префикса перед командой (`timeout 5 cmd`).
const PREFIX_POSITIONAL: ReadonlyMap<string, number> = new Map([["timeout", 1]]);
// Оператор перенаправления в начале слова: `>f`, `2>&1`, `<<'E'` ...
const REDIRECT = new RegExp(`^[${DIGIT}]*(?:<<-|<<<|<<|>>|>\\||<>|>&|<&|&>>|&>|[<>])(.*)$`, "su");
// Слово-ограничитель here-doc, которое разбор декодирует так же, как shell.
const DELIMITER = /^(?:[A-Za-z0-9_.+-]+|'[^']*'|"[^"$`\\]*")+$/;
// Два слепых к кавычкам разреза: с фигурными скобками как границами и без (скобка может
// быть группой, `{ rm x; }`, или частью слова, например ограничителя here-doc).
const ROUGH_SPLITS: readonly RegExp[] = [/[;&|\n`]/, /\$\(|[;&|\n()`]/, /\$\(|[;&|\n(){}`]/];
// Оператор перенаправления в любом месте грубого куска.
const REDIRECT_OP = new RegExp(`[${DIGIT}]*(?:<<-|<<<|<<|>>|>\\||<>|>&|<&|&>>|&>|[<>])`, "gu");
// Ведущие перенаправления с простой целью (`>/dev/null 2>&1 cmd`): снимаются до перебора
// срезов, чтобы их серия не исчерпала бюджет срезов.
const SIMPLE_LEADING_REDIRECTS = new RegExp(
  `^(?:[${DIGIT}]*(?:>>|>\\||>&|<&|&>>|&>|<>|>|<)[^${WS}'"\\\\$\`<>|&;(){}]+[${WS}]+)+`,
  "u",
);
const MAX_ROUGH_CUTS = 512;
/** Непарсящаяся строка длиннее этого не доверяется одной грубой сетке. */
const MAX_UNPARSEABLE = 4096;
const MAX_DEPTH = 8;
// Префиксы, меняющие, кто запускает команду или как она ищется.
const ELEVATING_PREFIXES: ReadonlySet<string> = new Set(["sudo", "doas", "env", "exec", "command"]);
// Переменные, присваивание которых позволяет разрешённой программе запустить чужой код.
const INJECTING_VAR = new RegExp(
  `^(?:LD_[${WORD}]*|DYLD_[${WORD}]*|PATH|PYTHONPATH|PYTHONSTARTUP|PYTHONHOME|NODE_OPTIONS|NODE_PATH` +
    "|BASH_ENV|ENV|IFS|PERL5OPT|PERL5LIB|PERLLIB|RUBYOPT|RUBYLIB" +
    `|GIT_SSH|GIT_SSH_COMMAND|GIT_EXEC_PATH|GIT_CONFIG[${WORD}]*|GIT_ASKPASS|GIT_EXTERNAL_DIFF` +
    "|GIT_PROXY_COMMAND|GIT_TEMPLATE_DIR|GIT_PAGER|GIT_EDITOR" +
    "|PAGER|MANPAGER|EDITOR|VISUAL|LESSOPEN|LESSCLOSE)=",
  "u",
);

/** Строку нельзя безопасно прочитать. */
class Unparseable extends Error {
  override name = "Unparseable";
}

/** Python `str.strip()` без аргументов. */
const strip = (s: string): string => s.replace(STRIP, "");

/** Python `str.split()` без аргументов. */
const splitWords = (s: string): string[] => {
  const t = strip(s);
  return t ? t.split(SPLIT_WS) : [];
};

/** Python `str.isspace()` для одного символа. */
const isSpace = (ch: string): boolean => IS_SPACE.test(ch);

/** Убирает кавычки и `\\` (Python `str.translate({ord(c): None for c in "'\"\\\\"})`). */
const dropQuotes = (s: string): string => s.replace(/['"\\]/g, "");

const UNSAFE = /[^\w@%+=:,./-]/;

/** Python `shlex.quote` (поиск небезопасных символов там — `re.ASCII`). */
function shlexQuote(s: string): string {
  if (!s) return "''";
  if (!UNSAFE.test(s)) return s;
  return `'${s.replaceAll("'", "'\"'\"'")}'`;
}

/**
 * Части одной командной строки.
 *
 * `commands` — нормализованные простые команды, которые реально запускаются (их должно
 * покрыть allow-правило); `subjects` — дополнительно каждый сырой сегмент и каждая обёртка
 * (`bash -c '...'`): всё, с чем сверяются deny и ask. `elevated` — команды, у которых
 * нормализация сняла префикс привилегий/запуска (`sudo`, `env`, ...) или присваивание
 * внедряющей код переменной (`LD_PRELOAD=...`): allow-правило их покрывать не должно.
 */
export class CommandParts {
  commands: string[] = [];
  subjects: string[] = [];
  elevated: string[] = [];

  /** Имя программы первой простой команды, если она есть. */
  get firstProgram(): string | null {
    for (const command of this.commands) {
      const words = splitWords(command);
      if (words.length) return words[0] as string;
    }
    return null;
  }
}

export interface SplitOptions {
  /** `$'...'` как ANSI-C-кавычки bash/zsh (по умолчанию); `false` — как POSIX `sh`. */
  readonly ansiC?: boolean;
  readonly platform?: PolicyPlatform;
}

/**
 * Сегменты `command` или `null`, если строку нельзя разобрать.
 *
 * `ansiC` читает `$'...'` как ANSI-C-кавычки bash/zsh; при `false` — как POSIX `sh`
 * (`$` и строка в одинарных кавычках). Кто должен держаться для любого shell, разбирает
 * обоими способами.
 */
export function splitCommand(command: string, opts: SplitOptions = {}): CommandParts | null {
  const parts = new CommandParts();
  try {
    collect(command, parts, 0, opts.ansiC ?? true, opts.platform ?? DEFAULT_PLATFORM);
  } catch (err) {
    if (err instanceof Unparseable) return null;
    throw err;
  }
  return parts;
}

/** Слепые к кавычкам куски `command` для deny/ask (см. {@link roughSplit}). */
export function roughSubjects(
  command: string,
  platform: PolicyPlatform = DEFAULT_PLATFORM,
): string[] {
  return roughSplit(command, platform).pieces;
}

/**
 * Слепые к кавычкам куски `command` для deny/ask и признак их полноты.
 *
 * Режет по каждому `;`, `&`, `|`, переводу строки и обратной кавычке (и отдельно ещё по
 * `( )`, `$(` и `{ }`) без учёта кавычек, here-doc и комментариев, перебирает все срезы
 * перенаправления с его целью и убирает символы кавычек. Нарочно с запасом: deny-правило
 * может задеть текст в кавычках или тело here-doc, зато ни одна команда, которую запустит
 * shell, не спрячется в трюке с кавычками или в строке, которую разбор не прочёл.
 *
 * `complete === false`, когда сетка сдалась (кончился бюджет срезов или строка длинная и
 * не разбирается): тогда вызывающий код обязан отказать, а не доверять кускам.
 */
export function roughSplit(
  command: string,
  platform: PolicyPlatform = DEFAULT_PLATFORM,
): { pieces: string[]; complete: boolean } {
  let complete = true;
  // длина в кодовых точках, как Python `len`
  if (
    Array.from(command).length > MAX_UNPARSEABLE &&
    splitCommand(command, { platform }) === null
  ) {
    complete = false;
  }
  const out: string[] = [];
  // ещё и со склеенными продолжениями `\<перевод строки>`, как их читает shell;
  // в Python это set (порядок обхода зависит от хеша) — здесь порядок вставки
  const texts = [...new Set([command, command.replaceAll("\\\n", "")])];
  const pieces = texts.flatMap((text) => ROUGH_SPLITS.flatMap((split) => text.split(split)));
  for (const piece of pieces) {
    const [cuts, whole] = redirectCuts(strip(piece));
    complete = complete && whole;
    for (const cut of cuts) {
      const bare = strip(dropQuotes(cut));
      const words = normalise(splitWords(bare), platform);
      for (const variant of [cut, bare, ...variants(words, platform)]) {
        if (variant && !out.includes(variant)) out.push(variant);
      }
    }
  }
  return { pieces: out, complete };
}

/**
 * `piece` и его формы с вырезанным перенаправлением и угаданной целью.
 *
 * Без учёта кавычек протяжённость цели неизвестна (`>'a b' rm`, экранированный пробел в
 * ограничителе here-doc), поэтому пробуется каждый пробельный промежуток после оператора.
 * Флаг `false`, когда кончился бюджет срезов.
 */
function redirectCuts(piece: string): [string[], boolean] {
  const cuts = piece ? [piece] : [];
  const rest = piece.replace(SIMPLE_LEADING_REDIRECTS, "");
  if (rest && !cuts.includes(rest)) cuts.push(rest);
  const gaps = new RegExp(`[${WS}]+`, "gu");
  for (const op of rest.matchAll(REDIRECT_OP)) {
    const opEnd = op.index + op[0].length;
    const tail = rest.slice(opEnd);
    for (const gap of tail.matchAll(gaps)) {
      if (cuts.length >= MAX_ROUGH_CUTS) return [cuts, false];
      const cut = strip(rest.slice(0, op.index) + rest.slice(opEnd + gap.index + gap[0].length));
      if (cut && !cuts.includes(cut)) cuts.push(cut);
    }
  }
  return [cuts, true];
}

const WIN_EXTENSIONS: ReadonlySet<string> = new Set(["exe", "cmd", "bat", "com"]);

/** Python `str.rpartition(sep)`. */
function rpartition(s: string, sep: string): [string, string, string] {
  const at = s.lastIndexOf(sep);
  return at < 0 ? ["", "", s] : [s.slice(0, at), sep, s.slice(at + sep.length)];
}

/** Имя программы Windows в нижнем регистре и без хвостового `.exe` и подобных. */
function stripWindows(name: string): string {
  const lower = name.toLowerCase();
  const [stem, dot, ext] = rpartition(lower, ".");
  return dot && stem && WIN_EXTENSIONS.has(ext) ? stem : lower;
}

/**
 * Базовое имя слова-программы; на Windows ещё и в нижнем регистре без `.exe` и подобных.
 *
 * На Windows путь делят и `/`, и `\` (MSYS bash запускает Win32-пути).
 *
 * Windows находит `rm.exe` для `RM`, `Rm.EXE` или `C:/Git/usr/bin/rm`, поэтому deny-правило
 * на `rm` должно видеть их все как `rm`.
 */
export function programName(word: string, platform: PolicyPlatform = DEFAULT_PLATFORM): string {
  if (!platform.windows) return word.split("/").at(-1) as string;
  return stripWindows(word.split(/[/\\]/).at(-1) as string);
}

/** Слово-программа так, как его видит allow-правило: путь сохранён, Windows-нормализовано. */
export function allowForm(word: string, platform: PolicyPlatform = DEFAULT_PLATFORM): string {
  if (!platform.windows) return word;
  const [head, sep, tail] = rpartition(word, "/");
  return `${head}${sep}${stripWindows(tail)}`;
}

/** Склеенная команда и форма с программой, урезанной до {@link programName}. */
function variants(words: string[], platform: PolicyPlatform): string[] {
  const first = words[0];
  if (first === undefined) return [];
  const out = [words.join(" ")];
  const base = programName(first, platform);
  if (base !== first) out.push([base, ...words.slice(1)].join(" "));
  return out;
}

function collect(
  text: string,
  parts: CommandParts,
  depth: number,
  ansiC: boolean,
  platform: PolicyPlatform,
  elevated = false,
): void {
  if (depth > MAX_DEPTH) throw new Unparseable("nested too deeply");
  const [segments, substitutions] = scan(text, ansiC);
  for (const segment of segments) {
    const raw = strip(segment);
    if (!raw) continue;
    let split: string[];
    try {
      split = shlexSplit(raw);
    } catch (err) {
      if (err instanceof ShlexError) throw new Unparseable(err.message);
      throw err;
    }
    const flags: string[] = [];
    const words = normalise(split, platform, flags);
    const segmentElevated = elevated || flags.length > 0;
    if (!parts.subjects.includes(raw)) parts.subjects.push(raw);
    const first = words[0];
    if (first === undefined) continue;
    const payload = payloadOf(words, platform);
    const normalised = [allowForm(first, platform), ...words.slice(1)].join(" ");
    for (const variant of variants(words, platform)) {
      if (!parts.subjects.includes(variant)) parts.subjects.push(variant);
    }
    if (payload === null) {
      parts.commands.push(normalised);
      if (segmentElevated) parts.elevated.push(normalised);
    } else {
      collect(payload, parts, depth + 1, ansiC, platform, segmentElevated);
    }
  }
  for (const body of substitutions) collect(body, parts, depth + 1, ansiC, platform);
}

/**
 * Снимает ведущие присваивания, ключевые слова, скобки групп и префиксы-запускатели.
 *
 * Снятые префиксы привилегий/запуска и присваивания внедряющих переменных дописываются
 * в `flags`, если он передан.
 */
function normalise(input: string[], platform: PolicyPlatform, flags: string[] = []): string[] {
  const words = [...input];
  let changed = true;
  while (words.length && changed) {
    changed = false;
    while (
      words.length &&
      (ASSIGNMENT.test(words[0] as string) || LEADING.has(words[0] as string))
    ) {
      if (INJECTING_VAR.test(words[0] as string)) flags.push(words[0] as string);
      words.shift();
      changed = true;
    }
    if (words.length && words.at(-1) === "}") {
      words.pop();
      changed = true;
    }
    for (;;) {
      const redirect = words.length ? REDIRECT.exec(words[0] as string) : null;
      if (!redirect) break;
      words.shift(); // ведущее перенаправление и его цель
      if (!redirect[1] && words.length) words.shift();
      changed = true;
    }
    if (words.length && PREFIXES.has(programName(words[0] as string, platform))) {
      const prefix = programName(words.shift() as string, platform);
      if (ELEVATING_PREFIXES.has(prefix)) flags.push(prefix);
      const takesValue = PREFIXES.get(prefix) as ReadonlySet<string>;
      while (words.length && (words[0] as string).startsWith("-")) {
        const option = words.shift() as string;
        if (option === "--") break;
        if (takesValue.has(option) && words.length) words.shift();
      }
      words.splice(0, PREFIX_POSITIONAL.get(prefix) ?? 0);
      changed = true;
    }
  }
  return words;
}

/** Строка команды, которую запускает `bash -c '...'` / `eval ...`, иначе `null`. */
function payloadOf(words: string[], platform: PolicyPlatform): string | null {
  const program = programName(words[0] as string, platform);
  if (program === "eval") return words.slice(1).join(" ");
  if (!SHELLS.has(program)) return null;
  for (let index = 1; index < words.length; index++) {
    const word = words[index] as string;
    if (!word.startsWith("-") || word === "--") return null;
    if (!word.startsWith("--") && word.slice(1).includes("c")) {
      return index + 1 < words.length ? (words[index + 1] as string) : "";
    }
  }
  return null;
}

const ANSI_ESCAPES: Readonly<Record<string, string>> = {
  n: "\n",
  t: "\t",
  r: "\r",
  a: "\x07",
  b: "\b",
  e: "\x1b",
};

/** Читает тело `$'...'` с `start`; возвращает индекс закрывающей кавычки и значение. */
function ansiCEnd(text: string, start: number): [number, string] {
  const out: string[] = [];
  let i = start;
  while (i < text.length) {
    const ch = text[i] as string;
    if (ch === "\\" && i + 1 < text.length) {
      const nxt = text[i + 1] as string;
      out.push(ANSI_ESCAPES[nxt] ?? nxt);
      i += 2;
      continue;
    }
    if (ch === "'") return [i, out.join("")];
    out.push(ch);
    i += 1;
  }
  throw new Unparseable("unbalanced $'...' quoting");
}

type HereDocSpec = [delim: string, strip: boolean, quoted: boolean];

/** Разбирает `<<[-]WORD` в `text[i:]`; возвращает индекс конца и (delim, strip, quoted). */
function hereDoc(text: string, i: number): [number, HereDocSpec] {
  let j = i + 2;
  const stripTabs = text.startsWith("-", j);
  if (stripTabs) j += 1;
  while (j < text.length && " \t".includes(text[j] as string)) j += 1;
  const start = j;
  while (j < text.length && !isSpace(text[j] as string) && !";&|<>()".includes(text[j] as string)) {
    j += 1;
  }
  const word = text.slice(start, j);
  if (!DELIMITER.test(word)) {
    // `E$""`, `E\`, ...: fail closed
    throw new Unparseable(`here-doc delimiter ${JSON.stringify(word)} is not plain`);
  }
  const quoted = word.includes("'") || word.includes('"');
  const delim = word.replace(/['"]/g, "");
  if (!delim) throw new Unparseable("here-doc without a delimiter");
  return [j, [delim, stripTabs, quoted]];
}

/**
 * Пропускает тела ожидающих here-doc начиная с `i`.
 *
 * Возвращает индекс после последнего тела и тела незакавыченных here-doc (в них всё ещё
 * подставляются `$(...)` и обратные кавычки).
 */
function hereDocBodies(text: string, start: number, pending: HereDocSpec[]): [number, string[]] {
  const expanded: string[] = [];
  let i = start;
  for (const [delim, stripTabs, quoted] of pending) {
    const lines: string[] = [];
    for (;;) {
      if (i >= text.length) {
        // shell принял бы концом другую строку
        throw new Unparseable(`here-doc ${JSON.stringify(delim)} is never terminated`);
      }
      let end = text.indexOf("\n", i);
      end = end < 0 ? text.length : end;
      const line = text.slice(i, end);
      i = end + 1;
      if ((stripTabs ? line.replace(/^\t+/, "") : line) === delim) break;
      lines.push(line);
    }
    if (!quoted) expanded.push(lines.join("\n"));
  }
  return [Math.min(i, text.length), expanded];
}

/** Тела подстановок `$(...)` и обратных кавычек в тексте here-doc. */
function substitutionsIn(body: string, ansiC: boolean): string[] {
  const found: string[] = [];
  let i = 0;
  while (i < body.length) {
    if (body[i] === "\\") {
      i += 2;
    } else if (body.startsWith("$(", i)) {
      const end = closingParen(body, i + 2, ansiC);
      found.push(body.slice(i + 2, end));
      i = end + 1;
    } else if (body[i] === "`") {
      const end = closingBacktick(body, i + 1);
      found.push(body.slice(i + 1, end));
      i = end + 1;
    } else {
      i += 1;
    }
  }
  return found;
}

/**
 * Режет `text` по незакавыченным разделителям и собирает тела подстановок.
 *
 * Возвращает сырые сегменты (подстановки оставлены на месте, `$'...'` заменено
 * равносильным словом в одинарных кавычках, тела here-doc убраны) и тела всех подстановок
 * `$(...)`, `<(...)`, `>(...)` и обратных кавычек, включая те, что в незакавыченных here-doc.
 */
function scan(text: string, ansiC = true): [string[], string[]] {
  const segments: string[] = [];
  let substitutions: string[] = [];
  const current: string[] = [];
  const pending: HereDocSpec[] = [];
  const n = text.length;
  let i = 0;
  let quote: string | null = null;

  const cut = (): void => {
    segments.push(current.join(""));
    current.length = 0;
  };
  const lastChar = (): string => (current.at(-1) ?? "").slice(-1);

  while (i < n) {
    const ch = text[i] as string;
    if (quote === "'") {
      current.push(ch);
      if (ch === "'") quote = null;
      i += 1;
      continue;
    }
    if (ch === "\\") {
      if (text.startsWith("\n", i + 1)) {
        // продолжение строки
        i += 2;
        continue;
      }
      current.push(text.slice(i, i + 2));
      i += 2;
      continue;
    }
    if (ch === "`") {
      const end = closingBacktick(text, i + 1);
      substitutions.push(text.slice(i + 1, end));
      current.push(text.slice(i, end + 1));
      i = end + 1;
      continue;
    }
    if (ch === "(" && i > 0 && "$<>".includes(text[i - 1] as string)) {
      const end = closingParen(text, i + 1, ansiC);
      substitutions.push(text.slice(i + 1, end));
      current.push(text.slice(i, end + 1));
      i = end + 1;
      continue;
    }
    if (text.startsWith("${", i)) {
      const end = closingBrace(text, i + 2, ansiC);
      substitutions = substitutions.concat(substitutionsIn(text.slice(i + 2, end), ansiC));
      current.push(text.slice(i, end + 1));
      i = end + 1;
      continue;
    }
    if (quote === '"') {
      current.push(ch);
      if (ch === '"') quote = null;
      i += 1;
      continue;
    }
    if (ansiC && text.startsWith("$'", i)) {
      const [end, value] = ansiCEnd(text, i + 2);
      current.push(shlexQuote(value));
      i = end + 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current.push(ch);
      i += 1;
      continue;
    }
    if (ch === "#" && (!current.length || isSpace(lastChar()))) {
      // комментарий до конца строки
      while (i < n && text[i] !== "\n") i += 1;
      continue;
    }
    if (text.startsWith("<<", i) && !text.startsWith("<<<", i)) {
      const [end, spec] = hereDoc(text, i);
      pending.push(spec);
      current.push(text.slice(i, end));
      i = end;
      continue;
    }
    if (text.startsWith("&&", i) || text.startsWith("||", i)) {
      cut();
      i += 2;
      continue;
    }
    if (
      (ch === "&" || ch === "|") &&
      ((current.length && "<>".includes(lastChar())) || text.startsWith("&>", i))
    ) {
      // `2>&1` / `&>file` / `>|file` — перенаправления, а не разделители
      current.push(ch);
      i += 1;
      continue;
    }
    if (ch === "\n" && pending.length) {
      cut();
      const [next, bodies] = hereDocBodies(text, i + 1, pending);
      i = next;
      for (const body of bodies) substitutions = substitutions.concat(substitutionsIn(body, ansiC));
      pending.length = 0;
      continue;
    }
    if (";|&\n()".includes(ch)) {
      cut();
      i += 1;
      continue;
    }
    current.push(ch);
    i += 1;
  }
  if (quote !== null) throw new Unparseable("unbalanced quotes");
  if (pending.length) throw new Unparseable("here-doc without a body");
  cut();
  return [segments, substitutions];
}

/** Индекс `}`, закрывающей `${`, которая кончается прямо перед `start`. */
function closingBrace(text: string, start: number, ansiC: boolean): number {
  let depth = 1;
  let i = start;
  let quote: string | null = null;
  while (i < text.length) {
    const ch = text[i] as string;
    if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (ch === "\\") {
      i += 2;
      continue;
    } else if (text.startsWith("$(", i)) {
      i = closingParen(text, i + 2, ansiC) + 1;
      continue;
    } else if (ch === "`") {
      i = closingBacktick(text, i + 1) + 1;
      continue;
    } else if (text.startsWith("${", i)) {
      depth += 1;
      i += 2;
      continue;
    } else if (quote === '"') {
      if (ch === '"') quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  // biome-ignore lint/suspicious/noTemplateCurlyInString: текст ошибки Python, не шаблон
  throw new Unparseable("unbalanced ${...}");
}

function closingBacktick(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === "`") return i;
    i += 1;
  }
  throw new Unparseable("unbalanced backticks");
}

/** Индекс `)`, закрывающей `(`, открытую прямо перед `start`. */
function closingParen(text: string, start: number, ansiC = true): number {
  let depth = 1;
  let i = start;
  let quote: string | null = null;
  while (i < text.length) {
    const ch = text[i] as string;
    if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (ch === "\\") {
      i += 2;
      continue;
    } else if (quote === '"') {
      if (ch === '"') quote = null;
    } else if (ansiC && text.startsWith("$'", i)) {
      i = ansiCEnd(text, i + 2)[0] + 1;
      continue;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  throw new Unparseable("unbalanced parentheses");
}
