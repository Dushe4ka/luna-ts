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
 *   подстановки команд); Python вставлял его в саму командную строку;
 * - команда запускается без секретных переменных окружения (`scrubEnv`), с таймаутом и
 *   ограничением вывода;
 * - frontmatter читается как YAML (PyYAML `safe_load`, как у скилов), а не построчно;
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
  parseFrontmatter,
  pySlice,
  realpathLoose,
  runCommand,
  ShellNotFound,
  scrubEnv,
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
      const { meta, body } = parseFrontmatter(text);
      const name = stem(file);
      const description = typeof meta.description === "string" ? meta.description : "";
      commands.set(name, { name, description, body });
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
  let result: Awaited<ReturnType<typeof runCommand>>;
  try {
    result = await runCommand(command, {
      cwd: toAbsPath(resolve(workdir)),
      timeoutMs,
      // аргумент — данные в окружении, а не текст командной строки
      env: { ...scrubEnv(process.env), ARGUMENTS: arg },
      stderr: "separate",
      maxOutput: SHELL_MAX_OUTPUT,
    });
  } catch (err) {
    if (err instanceof ShellNotFound) return "";
    throw err;
  }
  // Python: `TimeoutExpired` и ошибка запуска — пустая строка; stderr не нужен
  if (result.timedOut) return "";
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
