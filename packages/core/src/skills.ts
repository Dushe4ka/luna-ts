/**
 * Agent Skills: каталоги с `SKILL.md` и YAML-frontmatter (перенос `PY/.../luna_core/skills.py`).
 *
 * YAML разбирается и пишется только библиотекой `yaml` (схема 1.1, как PyYAML `safe_load`):
 * никакой ручной сборки или разбора frontmatter.
 */

import {
  copyFileSync,
  type Dirent,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import { parseDocument, stringify } from "yaml";
import { LunaError } from "./errors.ts";
import { gitEnv, gitHardening } from "./platform/git.ts";
import { type AbsPath, realpathLoose } from "./platform/paths.ts";
import { type RunOptions, type RunResult, runArgv } from "./platform/process.ts";
import { comparePy, pyRepr, pyStr, pyTruthy, rstrip, strip } from "./policy/pystr.ts";
import { argsPreview, fail, ok, type Tool, type ToolOutput } from "./tools/base.ts";
import { writeProjectFile } from "./util/projectwrite.ts";
import { Workspace } from "./workspace.ts";

const NAME = /^[A-Za-z0-9_-]{1,64}$/;
/** Python `str.splitlines()` делит по этим символам: описание с ними — не одна строка. */
const LINE_BREAKS = "\n\r\x0b\x0c\x1c\x1d\x1e\x85  ";
/** Python ждёт `git clone` без ограничения; здесь — щедрый предел, чтобы не висеть вечно. */
const CLONE_TIMEOUT_MS = 600_000;

/** Скил не удалось прочитать, сохранить или установить. */
export class SkillError extends LunaError {
  override name = "SkillError";
}

/** Один установленный скил (Python `SkillInfo`). */
export interface SkillInfo {
  readonly name: string;
  readonly description: string;
  /** Каталог скила с `SKILL.md`. */
  readonly path: string;
  readonly scope: string;
}

/** Пары `(scope, dir)`: более поздний каталог перекрывает имя из раннего. */
export type SkillDirs = readonly (readonly [scope: string, dir: string])[];

/** Запуск `git clone` (подменяется в тестах); по умолчанию — `runArgv`. */
export type SkillRunner = (argv: readonly string[], opts: RunOptions) => Promise<RunResult>;

/** Python `yaml.safe_load`: YAML 1.1, повторный ключ — последний побеждает. */
const PARSE_OPTIONS = { version: "1.1", uniqueKeys: false } as const;
/**
 * Python `yaml.safe_dump(allow_unicode=True, sort_keys=False, width=10_000)`: одна строка
 * на значение (без переноса), юникод как есть, порядок ключей сохранён, одинарные кавычки
 * там, где хватает их (как у PyYAML).
 */
const DUMP_OPTIONS = {
  version: "1.1",
  lineWidth: 0,
  minContentWidth: 0,
  sortMapEntries: false,
  singleQuote: true,
} as const;

/**
 * Отделить `---` YAML-frontmatter от тела (`{ meta: {}, body: text }`, если его нет).
 * Ошибка разбора — как `yaml.YAMLError` у Python: нет метаданных, тело — исходный текст.
 * Неизвестный тег (`!foo`, `!!python/...`) PyYAML `safe_load` не принимает — здесь он тоже
 * ошибка, а не тихо прочитанная строка.
 */
export function parseFrontmatter(text: string): { meta: Record<string, unknown>; body: string } {
  if (!text.startsWith("---")) return { meta: {}, body: text };
  const cut = text.indexOf("\n---");
  if (cut < 0) return { meta: {}, body: text };
  const rest = text.slice(cut + 4);
  let meta: unknown;
  try {
    const doc = parseDocument(text.slice(3, cut), PARSE_OPTIONS);
    if (doc.errors.length || doc.warnings.length) return { meta: {}, body: text };
    meta = doc.toJS();
  } catch {
    return { meta: {}, body: text };
  }
  const nl = rest.indexOf("\n");
  return { meta: isDict(meta) ? meta : {}, body: nl >= 0 ? rest.slice(nl + 1) : "" };
}

const isDict = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype;

function statOrNull(path: string): ReturnType<typeof statSync> | null {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

const isDir = (path: string): boolean => statOrNull(path)?.isDirectory() === true;
const isFile = (path: string): boolean => statOrNull(path)?.isFile() === true;
const exists = (path: string): boolean => statOrNull(path) !== null;

/** Python `read_text(encoding="utf-8")`: неверный UTF-8 — ошибка; BOM не срезается. */
const readStrict = (path: string): string =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path));

/** Python `Path.is_relative_to` для уже разрешённых путей. */
function isWithin(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Скилы в порядке `(scope, dir)`; более поздний каталог перекрывает имя. */
export function discover(dirs: SkillDirs): SkillInfo[] {
  const found = new Map<string, SkillInfo>();
  for (const [scope, root] of dirs) {
    if (!isDir(root)) continue;
    for (const child of readdirSync(root).sort(comparePy)) {
      const path = join(root, child);
      const md = join(path, "SKILL.md");
      if (!isFile(md)) continue;
      // Python: `errors="replace"` — битые байты не прячут скил
      const { name, description } = parseFrontmatter(readFileSync(md, "utf8")).meta;
      if (typeof name === "string" && typeof description === "string") {
        found.set(child, { name: child, description: strip(description), path, scope });
      }
    }
  }
  return [...found.values()].sort((a, b) => comparePy(a.name, b.name));
}

/** Инструкции скила `name`. */
export function loadBody(name: string, dirs: SkillDirs): string {
  for (const info of discover(dirs)) {
    if (info.name === name) return parseFrontmatter(readStrict(join(info.path, "SKILL.md"))).body;
  }
  throw new SkillError(`no skill named ${pyRepr(name)}`);
}

/** `SkillError`, если `name` нельзя использовать как один сегмент пути. */
function validateName(name: string): void {
  if (!NAME.test(name)) {
    throw new SkillError(
      `${pyRepr(name)} is not a valid skill name (letters, digits, - and _, max 64)`,
    );
  }
}

function validate(name: string, description: string): void {
  validateName(name);
  if (!strip(description)) throw new SkillError("description must not be empty");
  if ([...description].some((ch) => LINE_BREAKS.includes(ch))) {
    throw new SkillError("description must be a single line");
  }
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Записать `destDir/<name>/SKILL.md` и вернуть его путь. Каталог скила и сам файл не ведут
 * по ссылкам за пределы `destDir` (проектный каталог скилов может менять модель): запись —
 * через `writeProjectFile` с корнем `destDir`.
 */
export function save(name: string, description: string, body: string, destDir: string): string {
  validate(name, description);
  mkdirSync(destDir, { recursive: true });
  const front = stringify({ name, description }, DUMP_OPTIONS);
  const text = `---\n${front}---\n\n${rstrip(body)}\n`;
  try {
    writeProjectFile(new Workspace(destDir), [name], "SKILL.md", text, "replace");
  } catch (err) {
    throw new SkillError(`cannot save skill ${pyRepr(name)}: ${errText(err)}`);
  }
  return join(destDir, name, "SKILL.md");
}

/** Удалить скил `name` из первого каталога, где он есть. */
export function remove(name: string, dirs: SkillDirs): boolean {
  validateName(name);
  for (const [, root] of dirs) {
    const realRoot = realpathLoose(root);
    const target = realpathLoose(join(root, name));
    // ссылка на сам каталог скилов стёрла бы все скилы разом
    if (!isWithin(target, realRoot) || target === realRoot) continue;
    if (isFile(join(target, "SKILL.md"))) {
      rmSync(target, { recursive: true, force: true });
      return true;
    }
  }
  return false;
}

/** Python `Path(src).expanduser()`. */
function expandUser(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/") || path.startsWith(`~${sep}`)) return join(homedir(), path.slice(2));
  return path;
}

/** Python `Path(p).name`. */
function pathName(path: string): string {
  const norm = normalize(path || ".");
  return norm === "." || norm === sep ? "" : basename(norm);
}

interface Source {
  clone: string;
  subdir: string | null;
  name: string;
  /** Локальный путь или `file://`: клон через `file`-транспорт с `--no-local`. */
  local: boolean;
}

/** Python `_source`: что клонировать, какой подкаталог взять и имя по умолчанию. */
function parseSource(source: string, resolve?: (s: string) => Record<string, unknown>): Source {
  const src = source.replace(/\/+$/, "");
  const local = expandUser(src);
  // `isAbsolute` добавляет пути Windows с диском; на POSIX они и так начинаются с `/`
  if (src.includes("://") || /^[/~.]/.test(src) || isAbsolute(local)) {
    if (exists(local)) {
      const probe = normalize(isDir(local) ? local : dirname(local));
      let root = probe;
      while (root !== dirname(root) && !exists(join(root, ".git"))) root = dirname(root);
      if (exists(join(root, ".git"))) {
        const sub = relative(root, probe).split(sep).join("/");
        return { clone: root, subdir: sub === "" ? null : sub, name: pathName(probe), local: true };
      }
    }
    const isLocal = !src.includes("://") || src.startsWith("file://");
    return { clone: src, subdir: null, name: pathName(src), local: isLocal };
  }
  const parts = src.split("/");
  safeSegments(source, parts);
  const [owner, repo] = parts;
  if (parts.length === 2) {
    return { clone: `https://github.com/${src}.git`, subdir: null, name: repo ?? "", local: false };
  }
  if (parts.length >= 3) {
    return {
      clone: `https://github.com/${owner}/${repo}.git`,
      subdir: parts.slice(2).join("/"),
      name: parts.at(-1) ?? "",
      local: false,
    };
  }
  if (resolve === undefined) throw new SkillError(`unknown skill source ${pyRepr(source)}`);
  const spec = resolve(src);
  const path = pyTruthy(spec.path) ? pyStr(spec.path) : null;
  if (path !== null) safeSegments(source, path.split("/"));
  return {
    clone: `https://github.com/${pyStr(spec.repo)}.git`,
    subdir: path,
    name: pathName(path ?? src),
    local: false,
  };
}

/** Отказ на пустом, `.`/`..` или содержащем `\` сегменте источника owner/repo/subdir. */
function safeSegments(source: string, parts: readonly string[]): void {
  if (parts.some((p) => p === "" || p === "." || p === ".." || p.includes("\\"))) {
    throw new SkillError(`unsafe skill source ${pyRepr(source)}: bad path segment`);
  }
}

/** Все записи под `dir` без перехода по ссылкам (Python `rglob("*")`). */
function* walk(dir: string): Generator<{ path: string; entry: Dirent }> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    yield { path, entry };
    if (entry.isDirectory()) yield* walk(path);
  }
}

/**
 * Отказ, если в папке скила есть ссылка наружу. Копия сохраняет ссылки ссылками (не читает
 * их цели), но ссылку за пределы папки потом можно было бы пройти изнутри установленного
 * скила — поэтому такой скил не устанавливается вовсе.
 */
function rejectExternalSymlinks(src: string): void {
  const root = realpathLoose(src);
  for (const { path, entry } of walk(src)) {
    if (entry.isSymbolicLink() && !isWithin(realpathLoose(path), root)) {
      throw new SkillError(`skill contains a symlink escaping its folder: ${entry.name}`);
    }
  }
}

/**
 * Python `shutil.copytree(src, dest, symlinks=True, ignore=ignore_patterns(".git"))`:
 * ссылки копируются ссылками, `.git` пропускается на любом уровне. Каждый каталог создаётся
 * своим `mkdir` без `recursive` (уже существующий — ошибка), так что запись не уходит по
 * подложенным ссылкам.
 */
function copyTree(src: string, dest: string): void {
  mkdirSync(dest);
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const from = join(src, entry.name);
    const to = join(dest, entry.name);
    if (entry.isSymbolicLink()) symlinkSync(readlinkSync(from), to);
    else if (entry.isDirectory()) copyTree(from, to);
    else if (entry.isFile()) copyFileSync(from, to);
  }
}

/**
 * Аргументы `git clone` над недоверенным источником. Конфиг, хуки и фильтры источника в клон
 * не попадают, а глобальный и системный конфиг, `GIT_*` окружения (`GIT_TEMPLATE_DIR`…) и
 * секреты отброшены `gitEnv`; поверх — общий `gitHardening` (хуки в никуда, без fsmonitor,
 * файлов атрибутов, подмодулей; `-c` доходит и до `upload-pack` источника). Из протоколов
 * разрешён один: `file` для локального источника, `https` для GitHub; остальные — `never`
 * (`ext::`, `ssh` и т. п.). Локальный путь клонируется с `--no-local`: без жёстких ссылок и
 * копирования `.git/objects` источника как есть, и `--depth 1` действительно работает.
 */
function cloneArgv(source: Source, into: string): string[] {
  const protocol = source.local ? "file" : "https";
  return [
    "git",
    ...gitHardening(),
    "-c",
    `protocol.${protocol}.allow=always`,
    "clone",
    "--depth",
    "1",
    ...(source.local ? ["--no-local"] : []),
    "--",
    source.clone,
    into,
  ];
}

export interface InstallOptions {
  /** Имя установленного скила вместо имени из источника. */
  name?: string;
  /** Запуск `git clone`; по умолчанию `runArgv` (stdin не наследуется). */
  run?: SkillRunner;
  /** Короткое имя источника → `{ repo, path }` (курируемый реестр). */
  resolve?: (s: string) => Record<string, unknown>;
}

/** Склонировать `source` и скопировать скил в `destDir`; возвращает строку статуса. */
export async function install(
  source: string,
  destDir: string,
  opts: InstallOptions = {},
): Promise<string> {
  const parsed = parseSource(source, opts.resolve);
  const skillName = opts.name || parsed.name;
  validateName(skillName);
  const run = opts.run ?? runArgv;
  const tmp = mkdtempSync(join(tmpdir(), "luna-skill-"));
  try {
    const repo = join(tmp, "repo");
    const result = await run(cloneArgv(parsed, repo), {
      // относительный локальный источник — от каталога процесса, как у Python
      cwd: process.cwd() as AbsPath,
      timeoutMs: CLONE_TIMEOUT_MS,
      env: gitEnv(),
      stderr: "separate",
    });
    const stderr = result.stderrText ?? result.output;
    if (result.exitCode === 127 && stderr.startsWith("failed to start ")) {
      throw new SkillError("git is required to install skills");
    }
    if (result.exitCode !== 0) {
      const why = result.timedOut ? "timed out" : strip(stderr) || `exit status ${result.exitCode}`;
      throw new SkillError(`git clone failed: ${why}`);
    }
    const src = join(repo, parsed.subdir ?? "");
    if (!isWithin(realpathLoose(src), realpathLoose(repo))) {
      throw new SkillError(`${pyRepr(source)} points outside the cloned repository`);
    }
    const md = join(src, "SKILL.md");
    if (!isFile(md)) throw new SkillError(`no SKILL.md at ${source}`);
    // до чтения SKILL.md: сам файл может оказаться ссылкой наружу
    rejectExternalSymlinks(src);
    const { meta } = parseFrontmatter(readStrict(md));
    if (typeof meta.name !== "string" || typeof meta.description !== "string") {
      throw new SkillError(
        `${source}: SKILL.md needs YAML frontmatter with 'name' and 'description'`,
      );
    }
    mkdirSync(destDir, { recursive: true });
    const destRoot = realpathLoose(destDir);
    const dest = realpathLoose(join(destRoot, skillName));
    if (!isWithin(dest, destRoot) || dest === destRoot) {
      throw new SkillError(`${pyRepr(skillName)} escapes the destination directory`);
    }
    rmSync(dest, { recursive: true, force: true });
    copyTree(src, dest);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return `installed skill ${pyRepr(skillName)}`;
}

/** Python `Tool.invoke`: исключение обработчика — результат с ошибкой. */
function failed(name: string, err: unknown): ToolOutput {
  const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return fail(`${name} failed: ${text}`);
}

/** Python `str(args.get(key, fallback))`. */
const argStr = (args: Record<string, unknown>, key: string, fallback: unknown = ""): string =>
  pyStr(Object.hasOwn(args, key) ? args[key] : fallback);

const SKILL_NAME = "skill";
const SKILL_DESCRIPTION = "Load the full instructions of a skill listed in the system prompt.";
const SKILL_SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string", description: "Skill name from the Skills list." },
  },
  required: ["name"],
  additionalProperties: false,
};

/** Инструмент `skill`: инструкции скила по имени (Python `raw=True`, схема дословно). */
export function skillTool(dirsFn: () => SkillDirs): Tool {
  return {
    name: SKILL_NAME,
    description: SKILL_DESCRIPTION,
    mutating: false,
    spec: { name: SKILL_NAME, description: SKILL_DESCRIPTION, parameters: SKILL_SCHEMA },
    describe: (args) => argsPreview(args),
    async invoke(_ctx, args) {
      try {
        const name = argStr(args, "name");
        try {
          return ok(loadBody(name, dirsFn()), `skill ${name}`);
        } catch (err) {
          if (!(err instanceof SkillError)) throw err;
          const names = discover(dirsFn())
            .map((s) => s.name)
            .join(", ");
          return fail(`no skill named ${pyRepr(name)}; available: ${names || "(none installed)"}`);
        }
      } catch (err) {
        return failed(SKILL_NAME, err);
      }
    },
  };
}

const SAVE_NAME = "save_skill";
const SAVE_DESCRIPTION = "Save a reusable multi-step pattern you just completed as a skill.";
const SAVE_SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string", description: "Letters, digits, - and _." },
    description: { type: "string", description: "One line: when to use it." },
    body: { type: "string", description: "The reusable steps." },
    project: {
      type: "boolean",
      description: "Project scope (default) or user scope.",
      default: true,
    },
  },
  required: ["name", "description", "body"],
  additionalProperties: false,
};

/** Инструмент `save_skill`: сохранить повторяемый многошаговый приём как скил. */
export function saveSkillTool(destFn: (project: boolean) => string): Tool {
  return {
    name: SAVE_NAME,
    description: SAVE_DESCRIPTION,
    mutating: true,
    spec: { name: SAVE_NAME, description: SAVE_DESCRIPTION, parameters: SAVE_SCHEMA },
    // Python: своего описания нет — диалог подтверждения показывает `args_preview(args, 80)`
    describe: (args) => argsPreview(args, 80),
    async invoke(_ctx, args) {
      try {
        const project = pyTruthy(Object.hasOwn(args, "project") ? args.project : true);
        let path: string;
        try {
          const [name, description, body] = ["name", "description", "body"].map((k) =>
            argStr(args, k),
          ) as [string, string, string];
          path = save(name, description, body, destFn(project));
        } catch (err) {
          if (err instanceof SkillError) return fail(err.message);
          throw err;
        }
        return ok(
          `saved skill at ${path.split(sep).join("/")}; it is listed from the next session (or /reload)`,
          `saved skill ${argStr(args, "name", null)}`,
        );
      } catch (err) {
        return failed(SAVE_NAME, err);
      }
    },
  };
}
