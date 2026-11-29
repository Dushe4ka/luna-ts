/**
 * Состояние git проекта только для чтения (никогда не бросает). Перенос `PY/luna/turn/gitinfo.py`.
 *
 * Git в репозитории пользователя не запускается вовсе: его `.git/config`, хуки, `.git/info`
 * и `.git/modules` может менять модель (`execute`, в том числе из Docker), а git выполняет из
 * них команды (`core.fsmonitor`, filter/textconv, `core.hooksPath`, `core.worktree`,
 * подмодули). Поэтому `git status` идёт над временным репозиторием Luna вне проекта:
 * объекты пользователя подключены через `objects/info/alternates`, HEAD — id коммита,
 * который Luna сама прочла из `.git/HEAD` / refs / `packed-refs`, индекс — копия. Конфиг
 * временного репозитория пишет Luna (только проверенные булевы `core.*` и формат хеша), так
 * что ни одного драйвера, хука или fsmonitor git не знает. Всё, что прочесть безопасно не
 * удалось, — «не знаю» (`null`), и вызывающий ведёт себя как вне репозитория.
 */

import { constants as fsConstants, statSync } from "node:fs";
import { type FileHandle, mkdir, mkdtemp, open, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { type AbsPath, realpathLoose, runGit } from "@luna/core";

/** Python `timeout=5` у `git status`. */
const GIT_TIMEOUT_MS = 5_000;
/** Вывод длиннее — сбой (обрезка сдвинула бы пары `-z`). */
const STATUS_MAX_OUTPUT = 16_000_000;
/** `.git`-файл, HEAD, refs, `commondir`. */
const SMALL_MAX = 64 * 1024;
const CONFIG_MAX = 1024 * 1024;
const EXCLUDE_MAX = 1024 * 1024;
const PACKED_REFS_MAX = 64 * 1024 * 1024;
/** Индекс и общие индексы (split index) вместе. */
const INDEX_MAX = 512 * 1024 * 1024;
const MAX_SYMREF_DEPTH = 5;
/** Открытие без ожидания: FIFO на месте файла не блокирует (на Windows флага нет). */
const READ_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);
/**
 * `info/attributes` временного репозитория (приоритет над `.gitattributes` дерева): драйверы
 * `filter`/`diff`/`merge` не заданы ни для одного пути. Встроенные `text`/`eol` остаются —
 * иначе файл, записанный в индекс с нормализацией строк, считался бы изменённым.
 */
const STATUS_ATTRIBUTES = "* !filter !diff !merge\n";
const IS_WIN = process.platform === "win32";
const IS_MAC = process.platform === "darwin";
const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const SHARED_INDEX = /^sharedindex\.[0-9a-f]{40,64}$/;
/** Refs, которые у каждого worktree свои (лежат в его gitdir, а не в общем каталоге). */
const PER_WORKTREE = ["refs/bisect/", "refs/worktree/", "refs/rewritten/"];

/** Чтение не удалось безопасно — `dirtyPaths` «не знает». */
class Unreadable extends Error {
  override name = "Unreadable";
}

const errCode = (err: unknown): string | undefined =>
  (err as NodeJS.ErrnoException | undefined)?.code;
const missing = (err: unknown): boolean => {
  const code = errCode(err);
  return code === "ENOENT" || code === "ENOTDIR";
};

/** `.git` в самом `workdir` (не в родителе): Python `is_git_repo`, только без запуска git. */
export function isGitRepo(workdir: string): boolean {
  try {
    // Python `Path.exists()` идёт по ссылке
    statSync(join(realpathLoose(workdir), ".git"));
    return true;
  } catch {
    return false;
  }
}

/** Обычный файл целиком, не больше `max` байт; FIFO, каталог, устройство — `Unreadable`. */
async function readRegular(path: string, max: number): Promise<Buffer> {
  const fh = await open(path, READ_FLAGS);
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new Unreadable(`${path} is not a regular file`);
    if (st.size > max) throw new Unreadable(`${path} is too large`);
    const buf = Buffer.alloc(Math.min(st.size, max) + 1);
    let got = 0;
    while (got < buf.length) {
      const { bytesRead } = await fh.read(buf, got, buf.length - got, null);
      if (bytesRead <= 0) break;
      got += bytesRead;
    }
    if (got > max) throw new Unreadable(`${path} is too large`);
    return buf.subarray(0, got);
  } finally {
    await fh.close();
  }
}

/** Как `readRegular`, но нет файла — `undefined`. */
async function readOptional(path: string, max: number): Promise<Buffer | undefined> {
  try {
    return await readRegular(path, max);
  } catch (err) {
    if (missing(err)) return undefined;
    throw err;
  }
}

const text = (buf: Buffer): string => buf.toString("utf8");

/**
 * Копия обычного файла `src` в `dest` (не больше `budget.left` байт) с тем же mtime: по mtime
 * индекса git узнаёт «гоночно чистые» записи, свежий mtime копии спрятал бы правку.
 */
async function copyRegular(src: string, dest: string, budget: { left: number }): Promise<void> {
  const from = await open(src, READ_FLAGS);
  let to: FileHandle | undefined;
  try {
    const st = await from.stat();
    if (!st.isFile()) throw new Unreadable(`${src} is not a regular file`);
    if (st.size > budget.left) throw new Unreadable(`${src} is too large`);
    to = await open(dest, "wx", 0o600);
    const chunk = Buffer.alloc(1024 * 1024);
    for (;;) {
      const { bytesRead } = await from.read(chunk, 0, chunk.length, null);
      if (bytesRead <= 0) break;
      budget.left -= bytesRead;
      if (budget.left < 0) throw new Unreadable(`${src} is too large`);
      await to.write(chunk, 0, bytesRead);
    }
    await to.utimes(st.atime, st.mtime);
  } finally {
    await to?.close();
    await from.close();
  }
}

/** Каталоги репозитория: `gitDir` (HEAD, индекс) и общий (`objects`, refs, config). */
interface RepoDirs {
  gitDir: string;
  commonDir: string;
}

/** `.git` — каталог или файл `gitdir: …` (worktree, подмодуль); `commondir` — общий каталог. */
async function repoDirs(root: string): Promise<RepoDirs> {
  const dotGit = join(root, ".git");
  const st = statSync(dotGit);
  let gitDir: string;
  if (st.isDirectory()) {
    gitDir = dotGit;
  } else if (st.isFile()) {
    const first = text(await readRegular(dotGit, SMALL_MAX)).split("\n", 1)[0] ?? "";
    if (!first.startsWith("gitdir:")) throw new Unreadable(".git file without gitdir");
    const target = first.slice("gitdir:".length).trim();
    if (!target) throw new Unreadable(".git file without gitdir");
    gitDir = resolve(root, target);
  } else {
    throw new Unreadable(".git is neither a directory nor a file");
  }
  if (!statSync(gitDir).isDirectory()) throw new Unreadable("gitdir is not a directory");
  const common = await readOptional(join(gitDir, "commondir"), SMALL_MAX);
  const commonDir = common === undefined ? gitDir : resolve(gitDir, text(common).trim());
  if (!statSync(commonDir).isDirectory()) throw new Unreadable("commondir is not a directory");
  return { gitDir, commonDir };
}

/** Имя ref, которое безопасно превратить в путь: `refs/…`, без `.`/`..`/скрытых частей. */
function validRef(name: string): boolean {
  if (!name.startsWith("refs/") || name.endsWith("/")) return false;
  for (const ch of name) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x21 || code === 0x7f || "~^:?*[\\".includes(ch)) return false;
  }
  return name
    .split("/")
    .every((part) => part !== "" && !part.startsWith(".") && !part.endsWith(".lock"));
}

/** Что Luna знает о HEAD пользователя. */
type Head = { commit: string } | { unborn: true };

/** Настройки из конфига пользователя, которые переносятся во временный репозиторий. */
interface RepoSettings {
  objectFormat: "sha1" | "sha256";
  core: Record<string, string>;
}

/** Булевы `core.*`, влияющие на сравнение рабочего дерева с индексом. */
const CORE_BOOLS = new Set([
  "filemode",
  "ignorecase",
  "precomposeunicode",
  "symlinks",
  "trustctime",
]);

/** Булево git (`true`/`yes`/`on`/`1` …); иное — `undefined`. */
function gitBool(value: string | null): boolean | undefined {
  if (value === null) return true; // `key` без `=`
  const v = value.toLowerCase();
  if (["true", "yes", "on", "1"].includes(v)) return true;
  if (["false", "no", "off", "0", ""].includes(v)) return false;
  return undefined;
}

/**
 * Несколько значений конфига пользователя, прочтённых как текст (git его не читает): формат
 * хеша и булевы `core.*`. `include`-ы не раскрываются. Хранилище refs, отличное от `files`
 * (reftable), или неизвестная версия формата — `Unreadable`.
 */
function parseSettings(raw: string): RepoSettings {
  const out: RepoSettings = { objectFormat: "sha1", core: {} };
  let section = "";
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
    if (trimmed.startsWith("[")) {
      const end = trimmed.indexOf("]");
      const header = (end < 0 ? trimmed.slice(1) : trimmed.slice(1, end)).trim();
      // `[core "x"]` / `[core.x]` — подраздел, не сам `core`
      section = /^[A-Za-z0-9-]+$/.test(header) ? header.toLowerCase() : "";
      continue;
    }
    if (section !== "core" && section !== "extensions") continue;
    const eq = trimmed.indexOf("=");
    const key = (eq < 0 ? trimmed : trimmed.slice(0, eq)).trim().toLowerCase();
    let value: string | null = eq < 0 ? null : trimmed.slice(eq + 1).trim();
    if (value !== null && value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    if (section === "core" && key === "repositoryformatversion") {
      if (value !== "0" && value !== "1") throw new Unreadable("unknown repository format");
    } else if (section === "core" && CORE_BOOLS.has(key)) {
      const b = gitBool(value);
      if (b !== undefined) out.core[key] = String(b);
    } else if (section === "core" && key === "checkstat") {
      if (value === "default" || value === "minimal") out.core.checkstat = value;
    } else if (section === "extensions" && key === "objectformat") {
      const format = (value ?? "").toLowerCase();
      if (format !== "sha1" && format !== "sha256") throw new Unreadable("unknown object format");
      out.objectFormat = format;
    } else if (section === "extensions" && key === "refstorage") {
      if ((value ?? "").toLowerCase() !== "files") throw new Unreadable("unsupported ref storage");
    }
  }
  return out;
}

/** HEAD пользователя: id коммита по `HEAD`, loose refs и `packed-refs` (как текст). */
async function readHead(dirs: RepoDirs, settings: RepoSettings): Promise<Head> {
  const hex = settings.objectFormat === "sha256" ? HEX64 : HEX40;
  let packed: Map<string, string> | undefined;
  const packedRefs = async (): Promise<Map<string, string>> => {
    if (packed !== undefined) return packed;
    packed = new Map();
    const raw = await readOptional(join(dirs.commonDir, "packed-refs"), PACKED_REFS_MAX);
    for (const line of raw === undefined ? [] : text(raw).split("\n")) {
      if (line.startsWith("#") || line.startsWith("^")) continue;
      const space = line.indexOf(" ");
      if (space < 0) continue;
      const id = line.slice(0, space);
      const name = line.slice(space + 1).replace(/\r$/, "");
      if (hex.test(id) && !packed.has(name)) packed.set(name, id);
    }
    return packed;
  };
  let content = text(await readRegular(join(dirs.gitDir, "HEAD"), SMALL_MAX)).trim();
  for (let depth = 0; depth <= MAX_SYMREF_DEPTH; depth++) {
    if (hex.test(content)) return { commit: content };
    if (!content.startsWith("ref:")) throw new Unreadable("HEAD is neither an id nor a ref");
    const name = content.slice("ref:".length).trim();
    if (!validRef(name)) throw new Unreadable(`unsafe ref name in HEAD: ${name}`);
    const base = PER_WORKTREE.some((p) => name.startsWith(p)) ? dirs.gitDir : dirs.commonDir;
    const path = join(base, ...name.split("/"));
    // каталог на месте ref — loose ref нет (git тогда смотрит в packed-refs)
    const loose = isDir(path) ? undefined : await readOptional(path, SMALL_MAX);
    if (loose !== undefined) {
      content = text(loose).trim();
      continue;
    }
    const id = (await packedRefs()).get(name);
    return id === undefined ? { unborn: true } : { commit: id };
  }
  throw new Unreadable("symbolic ref chain is too long");
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Конфиг временного репозитория целиком: только то, что Luna проверила. */
function statusConfig(settings: RepoSettings): string {
  const core: Record<string, string> = {
    repositoryformatversion: settings.objectFormat === "sha256" ? "1" : "0",
    bare: "false",
    filemode: String(!IS_WIN),
    symlinks: String(!IS_WIN),
    ignorecase: String(IS_WIN || IS_MAC),
    precomposeunicode: String(IS_MAC),
    ...settings.core,
  };
  const lines = ["[core]", ...Object.entries(core).map(([k, v]) => `\t${k} = ${v}`)];
  if (settings.objectFormat === "sha256") lines.push("[extensions]", "\tobjectformat = sha256");
  return `${lines.join("\n")}\n`;
}

function isWithin(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/** Временный репозиторий Luna, повторяющий HEAD и индекс пользователя (см. описание модуля). */
async function buildStatusRepo(root: string, tmp: string): Promise<void> {
  const dirs = await repoDirs(root);
  const config = await readOptional(join(dirs.commonDir, "config"), CONFIG_MAX);
  const settings = parseSettings(config === undefined ? "" : text(config));
  const head = await readHead(dirs, settings);
  const objects = resolve(dirs.commonDir, "objects");
  if (!isDir(objects)) throw new Unreadable("objects is not a directory");
  const alternate = IS_WIN ? objects.replaceAll("\\", "/") : objects;
  // строка alternates: перевод строки или кавычка в начале изменили бы её смысл
  if (/[\r\n]/.test(alternate) || alternate.startsWith('"')) {
    throw new Unreadable("objects path cannot be written to alternates");
  }
  const exclude = await readOptional(join(dirs.commonDir, "info", "exclude"), EXCLUDE_MAX);

  const gitDir = join(tmp, "git");
  await mkdir(join(gitDir, "objects", "info"), { recursive: true });
  await mkdir(join(gitDir, "refs", "heads"), { recursive: true });
  await mkdir(join(gitDir, "info"), { recursive: true });
  const put = (rel: string, data: string | Buffer) =>
    writeFile(join(gitDir, rel), data, { flag: "wx", mode: 0o600 });
  await put("config", statusConfig(settings));
  await put("HEAD", "commit" in head ? `${head.commit}\n` : "ref: refs/heads/luna-unborn\n");
  await put(join("objects", "info", "alternates"), `${alternate}\n`);
  await put(join("info", "attributes"), STATUS_ATTRIBUTES);
  // `info/exclude` пользователя — только шаблоны путей, его Python-git тоже учитывал
  await put(join("info", "exclude"), exclude ?? "");

  const budget = { left: INDEX_MAX };
  try {
    await copyRegular(join(dirs.gitDir, "index"), join(gitDir, "index"), budget);
  } catch (err) {
    if (missing(err)) return; // индекса ещё нет (ничего не добавлено)
    throw err;
  }
  // split index: общая часть ищется рядом с индексом — копируются все `sharedindex.*`
  for (const name of await readdir(dirs.gitDir)) {
    if (SHARED_INDEX.test(name)) {
      await copyRegular(join(dirs.gitDir, name), join(gitDir, name), budget);
    }
  }
}

/**
 * Python-разбор `git status --porcelain -z`: путь — с 4-го символа записи; у переименования
 * и копирования (`R`/`C`) за записью идёт старый путь, он пропускается.
 */
export function parsePorcelainZ(out: string): string[] {
  const parts = out ? out.split("\0") : [];
  const paths: string[] = [];
  let i = 0;
  while (i < parts.length) {
    const entry = parts[i] as string;
    i += 1;
    if (!entry) continue;
    paths.push(entry.slice(3));
    const first = entry[0];
    if (first === "R" || first === "C") i += 1;
  }
  return paths;
}

/**
 * Изменённые пути по `git status --porcelain -z` (см. описание модуля), `null` — «не знаю»:
 * не репозиторий, что-то прочесть безопасно не удалось или git не справился.
 */
export async function gitStatus(workdir: string, signal?: AbortSignal): Promise<string[] | null> {
  if (!isGitRepo(workdir)) return null;
  const root = realpathLoose(workdir);
  let tmp: string | undefined;
  try {
    tmp = await mkdtemp(join(tmpdir(), "luna-status-"));
    // временный репозиторий внутри проекта видела бы (и могла бы менять) модель
    if (isWithin(realpathLoose(tmp), root)) return null;
    await buildStatusRepo(root, tmp);
    const r = await runGit(
      ["status", "--porcelain", "-z", "--untracked-files=normal", "--ignore-submodules=all"],
      {
        cwd: root as AbsPath,
        gitDir: join(tmp, "git"),
        workTree: root,
        timeoutMs: GIT_TIMEOUT_MS,
        signal,
        stderr: "discard",
        maxOutput: STATUS_MAX_OUTPUT,
      },
    );
    if (r.exitCode !== 0 || r.truncated) return null;
    return parsePorcelainZ(r.output);
  } catch {
    return null;
  } finally {
    if (tmp !== undefined) await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

/** Python `dirty_paths`: изменённые пути, `[]` вне репозитория или при сбое. */
export async function dirtyPaths(workdir: string, signal?: AbortSignal): Promise<string[]> {
  return (await gitStatus(workdir, signal)) ?? [];
}
