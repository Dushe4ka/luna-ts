/**
 * Agent Skills: каталоги с `SKILL.md` и YAML-frontmatter (перенос `PY/.../luna_core/skills.py`).
 *
 * YAML разбирается и пишется только библиотекой `yaml` с разрешением скаляров как у PyYAML
 * (`util/pyyaml.ts`): никакой ручной сборки или разбора frontmatter.
 *
 * Каждый каталог скилов привязан к корню, которому принадлежит (проектный — к корню проекта,
 * пользовательский — к каталогу конфигурации). Проектные каталоги может менять модель,
 * поэтому запись (в любой области) и чтение проектных скилов не идут по ссылкам за пределы
 * корня; пользовательские скилы читаются по ссылкам, как у Python.
 */

import {
  copyFileSync,
  type Dirent,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { readCapped, readCappedStrict } from "./context.ts";
import { LunaError, ToolError } from "./errors.ts";
import { gitEnv, gitHardening } from "./platform/git.ts";
import { type AbsPath, realpathLoose } from "./platform/paths.ts";
import { type RunOptions, type RunResult, runArgv } from "./platform/process.ts";
import { comparePy, pyRepr, pyStr, pyTruthy, rstrip, strip } from "./policy/pystr.ts";
import { argsPreview, fail, failure, ok, type Tool } from "./tools/base.ts";
import { isDir, isFile, isWithin, isWithinReal } from "./util/fsx.ts";
import { ensureProjectDir, writeProjectFile } from "./util/projectwrite.ts";
import { PY_UNPRINTABLE, pyYamlDump, pyYamlLoad } from "./util/pyyaml.ts";
import { Workspace } from "./workspace.ts";

const NAME = /^[A-Za-z0-9_-]{1,64}$/;
/** Python `str.splitlines()` делит по этим символам: описание с ними — не одна строка. */
const LINE_BREAKS = "\n\r\x0b\x0c\x1c\x1d\x1e\x85  ";
/**
 * Предел чтения `SKILL.md` в символах — как у вложений `@file` (`MAX_ATTACH`). У Python
 * предела нет, но файл из проекта может быть сколь угодно большим.
 */
export const MAX_SKILL = 100_000;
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

export type SkillScope = "user" | "project";

/**
 * Каталог скилов `dir` внутри корня `root`: проектный — корень проекта, пользовательский —
 * каталог конфигурации. Запись не уходит из `root` по ссылкам; чтение — только проектное.
 */
export interface SkillDest {
  readonly dir: string;
  readonly root: string;
}

/** Каталог скилов с областью; более поздний в списке перекрывает имя из раннего. */
export interface SkillDir extends SkillDest {
  readonly scope: SkillScope;
  readonly embedded?: readonly { name: string; description: string; body: string; path?: string }[];
  readonly included?: ReadonlySet<string>;
  readonly enabled?: (name: string) => boolean;
}

/** Запуск `git clone` (подменяется в тестах); по умолчанию — `runArgv`. */
export type SkillRunner = (argv: readonly string[], opts: RunOptions) => Promise<RunResult>;

/**
 * Отделить `---` YAML-frontmatter от тела (`{ meta: {}, body: text }`, если его нет).
 * Ошибка разбора — как `yaml.YAMLError` у Python: нет метаданных, тело — исходный текст.
 * Неизвестный тег (`!foo`, `!!python/...`) PyYAML `safe_load` не принимает — здесь он тоже
 * ошибка, а не тихо прочитанная строка.
 */
export function parseFrontmatter(text: string): { meta: Record<string, unknown>; body: string } {
  const split = splitFrontmatter(text);
  if (split === null) return { meta: {}, body: text };
  let meta: unknown;
  try {
    meta = pyYamlLoad(split.block);
  } catch {
    return { meta: {}, body: text };
  }
  return { meta: isDict(meta) ? meta : {}, body: split.body };
}

/**
 * Границы frontmatter без разбора YAML: `block` — текст между `---` и `\n---`, `body` — всё
 * после строки закрывающего `---`. Нет закрытого блока — `null`.
 */
export function splitFrontmatter(text: string): { block: string; body: string } | null {
  if (!text.startsWith("---")) return null;
  const cut = text.indexOf("\n---");
  if (cut < 0) return null;
  const rest = text.slice(cut + 4);
  const nl = rest.indexOf("\n");
  return { block: text.slice(3, cut), body: nl >= 0 ? rest.slice(nl + 1) : "" };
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

const exists = (path: string): boolean => statOrNull(path) !== null;

/** Ссылка на месте каталога скила: удаление или замена стёрли бы её цель. */
function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Части `dest.dir` от `dest.root` или `null`, если каталог вне корня уже по пути. */
function dirParts(dest: SkillDest): string[] | null {
  const root = resolve(dest.root);
  const dir = resolve(dest.dir);
  if (!isWithin(dir, root)) return null;
  const rel = relative(root, dir);
  return rel === "" ? [] : rel.split(sep);
}

/**
 * Каталог скилов, разрешённый внутри корня: вне корня (по пути или ссылкой по дороге) —
 * `null`. С `create` недостающие каталоги создаются по одному (`ensureProjectDir`), и ни
 * один `mkdir` не идёт за корень по ссылке.
 */
function skillsDir(dest: SkillDest, create: boolean): AbsPath | null {
  const parts = dirParts(dest);
  if (parts === null) return null;
  try {
    if (create) {
      mkdirSync(dest.root, { recursive: true });
      return ensureProjectDir(new Workspace(dest.root), parts);
    }
    return new Workspace(dest.root).resolve(`./${parts.join("/")}`);
  } catch (err) {
    if (err instanceof ToolError) return null;
    throw err;
  }
}

/** Разрешённый `SKILL.md`, если и каталог скила, и файл (после ссылок) внутри корня. */
function containedSkill(skill: string, realRoot: string): string | null {
  try {
    if (!isWithin(realpathLoose(skill), realRoot)) return null;
    const md = realpathLoose(join(skill, "SKILL.md"));
    return isWithin(md, realRoot) && isFile(md) ? md : null;
  } catch (err) {
    // цикл ссылок — не скил
    if (err instanceof LunaError) return null;
    throw err;
  }
}

interface Found {
  embeddedBody?: string;
  info: SkillInfo;
  /** Проектная область: разрешённый корень, за который чтение не выходит; иначе `null`. */
  realRoot: string | null;
}

/**
 * `SKILL.md` скила для чтения. Проектный — только внутри корня (`containedSkill`), его
 * каталог может менять модель. Пользовательский идёт по ссылкам, как у Python: каталог
 * конфигурации — пользователя (скилы из dotfiles по ссылке — обычное дело).
 */
function skillFile(skill: string, realRoot: string | null): string | null {
  if (realRoot !== null) return containedSkill(skill, realRoot);
  const md = join(skill, "SKILL.md");
  // разрешённый путь: `readCapped` открывает файл без следования по последней ссылке
  return isFile(md) ? realpathLoose(md) : null;
}

function scan(dirs: readonly SkillDir[]): Found[] {
  const found = new Map<string, Found>();
  for (const dir of dirs) {
    for (const { name, description, body, path } of dir.embedded ?? []) {
      found.set(name, {
        info: { name, description, path: path ?? `builtin:${name}`, scope: "builtin" },
        realRoot: null,
        embeddedBody: body,
      });
    }
    const project = dir.scope === "project";
    const base = project ? skillsDir(dir, false) : dir.dir;
    if (base === null || !isDir(base)) continue;
    const realRoot = project ? realpathLoose(dir.root) : null;
    for (const child of readdirSync(base).sort(comparePy)) {
      if (dir.included && !dir.included.has(child)) continue;
      const md = skillFile(join(base, child), realRoot);
      if (md === null) continue;
      // Python: `errors="replace"` — битые байты не прячут скил
      const { name, description } = parseFrontmatter(readCapped(md, MAX_SKILL)).meta;
      if (typeof name !== "string" || typeof description !== "string") continue;
      const path = join(dir.dir, child);
      // Выключенный проектный скил всё равно скрывает одноимённый пользовательский.
      if (dir.enabled && !dir.enabled(child)) {
        found.delete(child);
        continue;
      }
      found.set(child, {
        info: { name: child, description: strip(description), path, scope: dir.scope },
        realRoot,
      });
    }
  }
  return [...found.values()].sort((a, b) => comparePy(a.info.name, b.info.name));
}

/**
 * Скилы в порядке каталогов; более поздний каталог перекрывает имя. Проектный скил, каталог
 * или `SKILL.md` которого ведёт ссылкой за корень проекта, пропускается.
 */
export function discover(dirs: readonly SkillDir[]): SkillInfo[] {
  return scan(dirs).map((f) => f.info);
}

/**
 * Инструкции скила `name` (не больше `MAX_SKILL` символов). Ошибка открытия или чтения —
 * исключение, как у Python `read_text`, а не пустые инструкции.
 */
export function loadBody(name: string, dirs: readonly SkillDir[]): string {
  for (const { info, realRoot, embeddedBody } of scan(dirs)) {
    if (info.name !== name) continue;
    if (embeddedBody !== undefined) return embeddedBody;
    // ссылку могли подменить после обхода каталога: проверка — прямо перед чтением
    const md = skillFile(info.path, realRoot);
    if (md === null) break;
    return parseFrontmatter(readCappedStrict(md, MAX_SKILL)).body;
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
  // Python пишет их экранированными; `yaml` часть пишет как есть, и PyYAML файл не прочтёт
  if (PY_UNPRINTABLE.test(description)) {
    throw new SkillError("description must not contain control characters");
  }
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Записать `<dest.dir>/<name>/SKILL.md` и вернуть его путь. Каталоги создаются по одному
 * внутри `dest.root`, файл открывается без следования по ссылке (`writeProjectFile`):
 * ссылка `.luna`, `.luna/skills`, каталога скила или `SKILL.md` наружу — `SkillError`.
 */
export function save(name: string, description: string, body: string, dest: SkillDest): string {
  validate(name, description);
  const parts = dirParts(dest);
  if (parts === null) throw new SkillError(`${dest.dir} is outside ${dest.root}`);
  const text = `---\n${pyYamlDump({ name, description })}---\n\n${rstrip(body)}\n`;
  try {
    mkdirSync(dest.root, { recursive: true });
    writeProjectFile(new Workspace(dest.root), [...parts, name], "SKILL.md", text, "replace");
  } catch (err) {
    throw new SkillError(`cannot save skill ${pyRepr(name)}: ${errText(err)}`);
  }
  return join(dest.dir, name, "SKILL.md");
}

/** Удалить скил `name` из первого каталога, где он есть; ссылку на месте скила — отказ. */
export function remove(name: string, dirs: readonly SkillDir[]): boolean {
  validateName(name);
  for (const dir of dirs) {
    const base = skillsDir(dir, false);
    if (base === null) continue;
    const target = join(base, name);
    if (isLink(target)) throw new SkillError(`${pyRepr(name)} is a symbolic link; not removing it`);
    if (isDir(target) && containedSkill(target, realpathLoose(dir.root)) !== null) {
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
function parseSource(source: string, resolver?: (s: string) => Record<string, unknown>): Source {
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
  if (resolver === undefined) throw new SkillError(`unknown skill source ${pyRepr(source)}`);
  const spec = resolver(src);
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
  /** Не заменять существующую установку. */
  createOnly?: boolean;
  onInstalled?: (name: string) => void;
  /** Копировать локальную папку без git clone. */
  localFolder?: boolean;
  /** Имя установленного скила вместо имени из источника. */
  name?: string;
  /** Запуск `git clone`; по умолчанию `runArgv` (stdin не наследуется). */
  run?: SkillRunner;
  /** Короткое имя источника → `{ repo, path }` (курируемый реестр). */
  resolve?: (s: string) => Record<string, unknown>;
}

/**
 * Склонировать `source` и скопировать скил в `dest.dir`; возвращает строку статуса.
 * Каталог назначения создаётся внутри `dest.root` без ссылок наружу; ссылка на месте
 * `<dir>/<name>` — отказ (замена стёрла бы её цель).
 */
export async function install(
  source: string,
  dest: SkillDest,
  opts: InstallOptions = {},
): Promise<string> {
  const parsed = parseSource(source, opts.resolve);
  const folder = opts.localFolder ? expandUser(source) : undefined;
  if (folder && (!parsed.local || !isDir(folder))) throw new SkillError("expected local folder");
  const skillName = opts.name || parsed.name;
  validateName(skillName);
  const run = opts.run ?? runArgv;
  const tmp = mkdtempSync(join(tmpdir(), "luna-skill-"));
  try {
    const repo = folder ?? join(tmp, "repo");
    if (!folder) {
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
        const why = result.timedOut
          ? "timed out"
          : strip(stderr) || `exit status ${result.exitCode}`;
        throw new SkillError(`git clone failed: ${why}`);
      }
    }
    const src = folder ?? join(repo, parsed.subdir ?? "");
    if (!isWithin(realpathLoose(src), realpathLoose(repo))) {
      throw new SkillError(`${pyRepr(source)} points outside the cloned repository`);
    }
    const md = join(src, "SKILL.md");
    if (!isFile(md)) throw new SkillError(`no SKILL.md at ${source}`);
    // до чтения SKILL.md: сам файл может оказаться ссылкой наружу
    rejectExternalSymlinks(src);
    const { meta } = parseFrontmatter(readCapped(md, MAX_SKILL));
    if (typeof meta.name !== "string" || typeof meta.description !== "string") {
      throw new SkillError(
        `${source}: SKILL.md needs YAML frontmatter with 'name' and 'description'`,
      );
    }
    const base = skillsDir(dest, true);
    const target = base === null ? null : join(base, skillName);
    if (target === null || isLink(target)) {
      throw new SkillError(`${pyRepr(skillName)} escapes the destination directory`);
    }
    if (folder && isWithinReal(target, src)) {
      throw new SkillError("destination inside source");
    }
    if (!opts.createOnly && !folder) rmSync(target, { recursive: true, force: true });
    copyTree(src, target);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  opts.onInstalled?.(skillName);
  return `installed skill ${pyRepr(skillName)}`;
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
export function skillTool(dirsFn: () => readonly SkillDir[]): Tool {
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
        return failure(SKILL_NAME, err);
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
export function saveSkillTool(destFn: (project: boolean) => SkillDest): Tool {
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
          `saved skill at ${path.split(sep).join("/")}; it is available right away`,
          `saved skill ${argStr(args, "name", null)}`,
        );
      } catch (err) {
        return failure(SAVE_NAME, err);
      }
    },
  };
}
