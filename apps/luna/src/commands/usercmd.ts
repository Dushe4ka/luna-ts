/**
 * Пользовательские slash-команды: шаблоны промптов `.luna/commands/<name>.md` (порт
 * `PY/luna/repl/usercmd.py`).
 *
 * Отличия от Python (безопасность):
 * - команды грузятся только для доверенной папки (`trusted`): `` !`cmd` `` в них запускает
 *   shell, а `.luna/commands` недоверенного репозитория — чужой код;
 * - `$ARGUMENTS` подставляется только в текст шаблона, *после* того как `` !`cmd` `` найдены в
 *   исходном шаблоне: аргумент никогда не становится командой. Внутри `` !`cmd` `` аргумент
 *   доступен как переменная окружения `$ARGUMENTS` (оболочка раскрывает её как данные, без
 *   подстановки команд); Python вставлял его в саму командную строку. В шаблоне пишите
 *   `"$ARGUMENTS"` в кавычках: без кавычек значение проходит разбиение на слова и раскрытие
 *   масок (`*`), хотя и не исполняется. Аргумент с NUL в окружение не передать — команда
 *   тогда не запускается (вывод пустой);
 * - команда запускается без секретных переменных окружения (`scrubEnv`), с таймаутом и
 *   ограничением вывода; stderr отбрасывается (Python его тоже не брал);
 * - frontmatter читается как YAML (PyYAML `safe_load`, как у скилов), а не построчно;
 *   закрытый блок с неверным YAML всё равно снимается с тела, описание не строкой (`42`) —
 *   его исходный текст, как у построчного разбора Python;
 * - чтение ограничено по размеру; файл проекта, ведущий ссылкой за корень проекта, пропускается.
 */
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  comparePy,
  pySlice,
  pyYamlLoad,
  realpathLoose,
  runCommand,
  ShellNotFound,
  scrubEnv,
  splitFrontmatter,
  strip,
  toAbsPath,
  userConfigDir,
} from "@luna/core";

type Env = Record<string, string | undefined>;

const SHELL_RE = /!`([^`]*)`/g;
/** Таймаут одной `` !`cmd` ``, мс (Python `_SHELL_TIMEOUT = 30` с). */
export const SHELL_TIMEOUT_MS = 30_000;
/** Сколько символов вывода `` !`cmd` `` попадает в промпт (Python `_SHELL_CAP`). */
export const SHELL_CAP = 4000;
/** Сколько вывода собирать до обрезки до `SHELL_CAP`. */
const SHELL_MAX_OUTPUT = 64_000;
/** Файл команды больше этого не читается (пропускается). */
export const MAX_COMMAND_BYTES = 256 * 1024;

/** Разобранный файл `.luna/commands/<name>.md`. */
export interface UserCommand {
  readonly name: string;
  readonly description: string;
  readonly body: string;
}

export interface LoadOptions {
  /** Окружение: каталог настроек пользователя. */
  env: Env;
  /** Доверена ли папка `workdir`; нет — команд нет совсем (ни проектных, ни пользовательских). */
  trusted: boolean;
}

/** Python `Path.is_relative_to` для уже разрешённых путей. */
function isWithin(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Python `Path.stem`. */
function stem(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 && i < name.length - 1 ? name.slice(0, i) : name;
}

/**
 * Python `Path.read_text(encoding="utf-8")`: строгий UTF-8 (битые байты — `null`, файл
 * пропускается), `\r\n` и `\r` — `\n`. Не обычный файл, ошибка чтения или файл больше
 * {@link MAX_COMMAND_BYTES} — `null`.
 */
function readStrict(path: string): string | null {
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
  } catch {
    return null;
  }
  try {
    if (!fstatSync(fd).isFile()) return null;
    const raw = Buffer.alloc(MAX_COMMAND_BYTES + 1);
    let got = 0;
    while (got < raw.length) {
      const n = readSync(fd, raw, got, raw.length - got, null);
      if (n <= 0) break;
      got += n;
    }
    if (got > MAX_COMMAND_BYTES) return null;
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      raw.subarray(0, got),
    );
    return text.replace(/\r\n?/g, "\n");
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/**
 * Python `_frontmatter`, построчное значение ключа: `key: value` без пробелов и кавычек по
 * краям; повторный ключ — последний побеждает.
 */
function rawField(block: string, key: string): string {
  let value = "";
  for (const line of block.split("\n")) {
    const colon = line.indexOf(":");
    if (colon >= 0 && strip(line.slice(0, colon)) === key) {
      value = strip(line.slice(colon + 1)).replace(/^["']+|["']+$/g, "");
    }
  }
  return value;
}

const isDict = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Описание и тело файла команды. Frontmatter — YAML (как у скилов); закрытый блок снимается с
 * тела, даже если YAML в нём неверный (описание тогда `""`). Описание не строкой (`42`,
 * `yes`) — исходный текст значения, как у построчного разбора Python.
 */
function parseCommandFile(text: string): { description: string; body: string } {
  const split = splitFrontmatter(text);
  if (split === null) return { description: "", body: text };
  let meta: unknown;
  try {
    meta = pyYamlLoad(split.block);
  } catch {
    // как построчный разбор Python: невалидный YAML не мешает взять описание
    return { description: rawField(split.block, "description"), body: split.body };
  }
  if (!isDict(meta) || !("description" in meta)) return { description: "", body: split.body };
  const value = meta.description;
  const description = typeof value === "string" ? value : rawField(split.block, "description");
  return { description, body: split.body };
}

/** Python `sorted(d.glob("*.md"))`. */
function mdFiles(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const md = (n: string) =>
    process.platform === "win32" ? n.toLowerCase().endsWith(".md") : n.endsWith(".md");
  return names.filter(md).sort(comparePy);
}

/**
 * Все команды `*.md`: сначала пользовательские (`<config>/commands`), затем проектные
 * (`<workdir>/.luna/commands`) — проектная перекрывает одноимённую пользовательскую.
 * Недоверенная папка — пустой словарь.
 */
export function loadUserCommands(workdir: string, opts: LoadOptions): Map<string, UserCommand> {
  const commands = new Map<string, UserCommand>();
  if (!opts.trusted) return commands;
  const root = resolve(workdir);
  let realRoot: string | null = null;
  const dirs: Array<[string, boolean]> = [
    [join(userConfigDir(opts.env), "commands"), false],
    [join(root, ".luna", "commands"), true],
  ];
  for (const [dir, project] of dirs) {
    for (const file of mdFiles(dir)) {
      let path = join(dir, file);
      if (project) {
        realRoot ??= realpathLoose(root);
        const real = realpathLoose(path);
        // ссылка за корень проекта: чужой файл в промпт не попадает
        if (!isWithin(real, realRoot)) continue;
        path = real;
      }
      const text = readStrict(path);
      if (text === null) continue;
      const name = stem(file);
      commands.set(name, { name, ...parseCommandFile(text) });
    }
  }
  return commands;
}

export interface ExpandOptions {
  /** Таймаут одной `` !`cmd` ``, мс. */
  timeoutMs?: number;
}

/** Вывод одной `` !`cmd` `` (stdout, без крайних пробелов, не больше `SHELL_CAP` символов). */
async function runShell(
  command: string,
  arg: string,
  workdir: string,
  timeoutMs: number,
): Promise<string> {
  // переменную окружения с NUL не передать: команда не запускается (Python — без 500)
  if (arg.includes("\0")) return "";
  let result: Awaited<ReturnType<typeof runCommand>>;
  try {
    result = await runCommand(command, {
      cwd: toAbsPath(resolve(workdir)),
      timeoutMs,
      // аргумент — данные в окружении, а не текст командной строки
      env: { ...scrubEnv(process.env), ARGUMENTS: arg },
      stderr: "discard",
      maxOutput: SHELL_MAX_OUTPUT,
    });
  } catch (err) {
    if (err instanceof ShellNotFound) return "";
    throw err;
  }
  // Python: `TimeoutExpired` и ошибка запуска — пустая строка; stderr не нужен
  if (result.timedOut || result.startFailed) return "";
  return pySlice(strip(result.output.replace(/\r\n?/g, "\n")), 0, SHELL_CAP);
}

/** Python `str.replace("$ARGUMENTS", arg)` (без шаблонов `$&` у `String.replace`). */
const substitute = (text: string, arg: string): string => text.split("$ARGUMENTS").join(arg);

/**
 * Текст команды: `` !`shell` `` исходного шаблона заменяются их выводом, `$ARGUMENTS` в
 * остальном тексте — аргументом (как текст, никогда не исполняется).
 *
 * `@file` / `@agent` не трогаются — их разбирает вызывающий (как в Python).
 */
export async function expandUserCommand(
  cmd: UserCommand,
  arg: string,
  workdir: string,
  opts: ExpandOptions = {},
): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? SHELL_TIMEOUT_MS;
  let out = "";
  let last = 0;
  for (const match of cmd.body.matchAll(SHELL_RE)) {
    out += substitute(cmd.body.slice(last, match.index), arg);
    out += await runShell(match[1] ?? "", arg, workdir, timeoutMs);
    last = match.index + match[0].length;
  }
  out += substitute(cmd.body.slice(last), arg);
  return strip(out);
}
