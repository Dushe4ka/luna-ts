/** Пофайловые снимки на каждый ход для /undo и /redo (теневые деревья git или журнал файлов). */

import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { LunaError } from "./errors.ts";
import { tryFileLock, withFileLockAsync } from "./platform/filelock.ts";
import { runGit } from "./platform/git.ts";
import { type AbsPath, realpathLoose, userStateDir } from "./platform/paths.ts";
import { comparePy, splitlines } from "./policy/pystr.ts";
import { isDir, isFile, isWithin, isWithinReal } from "./util/fsx.ts";

/**
 * Состояние Luna, которое никогда не входит в снимок: worktree субагентов и журналы /undo
 * прежних версий (`.luna/undo`).
 */
export const SNAPSHOT_EXCLUDES: readonly string[] = Object.freeze([
  ":(exclude).luna/undo",
  ":(exclude).luna/worktrees",
]);
/** То же в `info/exclude` теневого репозитория. */
export const SHADOW_EXCLUDE = "/.luna/undo/\n/.luna/worktrees/\n";
/**
 * `info/attributes` теневого репозитория — у него приоритет над `.gitattributes` дерева:
 * снимок и восстановление байт-в-байт (без EOL, `ident`, фильтров и перекодировки).
 * `diff` и `merge` — «не заданы», а не `-diff`: иначе diff показал бы текст как бинарный.
 */
export const SHADOW_ATTRIBUTES =
  "* -text !eol -ident !filter !diff !merge -working-tree-encoding\n";
const IS_WIN = process.platform === "win32";
const IS_MAC = process.platform === "darwin";
/** Конфиг теневого репозитория целиком; пишет только Luna. */
const SHADOW_CONFIG = [
  "[core]",
  "\trepositoryformatversion = 0",
  `\tfilemode = ${!IS_WIN}`,
  "\tbare = false",
  "\tlogallrefupdates = false",
  `\tsymlinks = ${!IS_WIN}`,
  `\tignorecase = ${IS_WIN || IS_MAC}`,
  `\tprecomposeunicode = ${IS_MAC}`,
  "[gc]",
  "\tauto = 0",
  "",
].join("\n");
/** Файлы теневого репозитория, которые меняют, откуда git берёт объекты и конфиг. */
const SHADOW_FOREIGN = [
  ["objects", "info", "alternates"],
  ["objects", "info", "http-alternates"],
  ["info", "grafts"],
  ["commondir"],
  ["config.worktree"],
  ["shallow"],
];

/**
 * Приводит служебные файлы теневого репозитория ровно к содержимому Luna: то, что команда
 * в локальном режиме могла туда подложить, не доживёт до следующего снимка.
 */
function resetShadow(gitDir: string): void {
  // атомарно: параллельный git другой сессии не должен прочитать полуписаный конфиг
  const writeAtomic = (path: string, text: string) => {
    const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
    writeFileSync(tmp, text, "utf8");
    renameSync(tmp, path);
  };
  // через ссылку на сам репозиторий сброс писал и удалял бы в её цели
  if (isSymlink(gitDir)) throw new UndoDisabled(`undo is off: ${gitDir} is a symlink`);
  writeAtomic(join(gitDir, "config"), SHADOW_CONFIG);
  // `info`, `objects`, `objects/info` — только настоящие каталоги: через подложенную
  // ссылку запись и удаление ушли бы в её цель (саму цель Luna никогда не трогает)
  realDir(join(gitDir, "info"));
  if (realDir(join(gitDir, "objects"))) mkdirSync(join(gitDir, "objects", "pack"));
  realDir(join(gitDir, "objects", "info"));
  writeAtomic(join(gitDir, "info", "exclude"), SHADOW_EXCLUDE);
  writeAtomic(join(gitDir, "info", "attributes"), SHADOW_ATTRIBUTES);
  rmSync(join(gitDir, "hooks"), { recursive: true, force: true });
  mkdirSync(join(gitDir, "hooks"), { recursive: true });
  for (const parts of SHADOW_FOREIGN) rmSync(join(gitDir, ...parts), { force: true });
  rmSync(join(gitDir, "worktrees"), { recursive: true, force: true });
}

/** Undo выключен: каталог состояния Luna лежит внутри проекта (его могла бы менять модель). */
export class UndoDisabled extends LunaError {
  override name = "UndoDisabled";
}

/**
 * Делает `path` настоящим каталогом: ссылку или файл на его месте удаляет (только саму
 * запись, не цель ссылки) и создаёт каталог. `true` — каталог создан заново.
 */
function realDir(path: string): boolean {
  let st: ReturnType<typeof lstatSync> | undefined;
  try {
    st = lstatSync(path);
  } catch {
    st = undefined;
  }
  if (st?.isDirectory()) return false;
  if (st) unlinkSync(path);
  mkdirSync(path);
  return true;
}

/**
 * Проверяет каждый компонент пути от `stateDir` (не включая) до `target`: только настоящий
 * каталог (не ссылка) и не внутри проекта. `create` — недостающие создаются по одному,
 * иначе проверка останавливается на первом отсутствующем. Нарушение — ошибка `fail`
 * (по умолчанию `UndoDisabled`).
 */
export function secureStatePath(
  stateDir: string,
  target: string,
  root: string,
  create: boolean,
  fail: (message: string) => Error = (message) => new UndoDisabled(`undo is off: ${message}`),
): void {
  const rel = relative(stateDir, target);
  if (rel === "" || !isWithin(target, stateDir)) {
    throw fail(`${target} is outside Luna's state directory`);
  }
  let current = stateDir;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    let st: ReturnType<typeof lstatSync> | undefined;
    try {
      st = lstatSync(current);
    } catch {
      st = undefined;
    }
    if (!st) {
      if (!create) return;
      try {
        mkdirSync(current);
      } catch (err) {
        // другой процесс создал тот же каталог одновременно — проверка ниже та же
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
      st = lstatSync(current);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw fail(`Luna's state path ${current} is a symlink or not a directory; remove it`);
    }
    if (isWithinReal(current, root)) {
      throw fail(
        `Luna's state directory ${current} is inside the project; set XDG_STATE_HOME outside it`,
      );
    }
  }
}

const GIT_TIMEOUT_MS = 30_000;
const GIT_ADD_TIMEOUT_MS = 60_000;
const GIT_MAX_OUTPUT = 64 * 1024 * 1024;
const RESTORE_CHUNK = 100;

/**
 * Lock журнала держится всё время git-снимков (до минуты на `git add -A` и больше), поэтому
 * живой владелец не должен считаться брошенным через 30 с (умерший распознаётся по pid).
 * Python ждёт flock без срока; здесь — долгий, но конечный срок.
 */
const JOURNAL_LOCK = {
  timeoutMs: 600_000,
  staleMs: 600_000,
  onTimeout: (path: string) => new LunaError(`undo journal is locked by another process: ${path}`),
};

/** Что сделал undo или redo. */
export interface UndoResult {
  turnId: string;
  note: string;
}

/** Пре/пост-образ пути: `bytes` (base64), `absent` или `dir`. */
interface Image {
  kind?: string;
  data?: string;
}

/** Запись хода (формат `journal.json` общий с Python-версией). */
interface TurnRecord {
  turn_id: string;
  ts?: number;
  /** Пути, тронутые файловыми инструментами (git-режим). */
  paths?: string[] | null;
  /** Шёл ли в ходе shell-команда (git-режим). */
  commands?: boolean;
  pre_tree?: string | null;
  end_tree?: string;
  /** Пре-образы (журнальный режим). */
  files?: Record<string, Image>;
  /** Отпечатки того, что оставил ход (журнальный режим). */
  end?: Record<string, string>;
}

/** Запись стека redo. */
interface RedoRecord {
  turn_id: string;
  pre_tree?: string | null;
  post_tree?: string | null;
  scope?: string[] | null;
  paths?: string[] | null;
  commands?: boolean;
  files?: Record<string, Image>;
  post?: Record<string, Image>;
  skipped?: string[];
}

interface JournalData {
  turns: TurnRecord[];
  redo: RedoRecord[];
}

type Applied = [done: string[], skipped: string[], failed: string[]];

const sortedPy = (items: Iterable<string>) => [...items].sort(comparePy);

/**
 * Теневой репозиторий проекта: `GIT_DIR` Luna вне рабочего дерева и само дерево. Git никогда
 * не читает `.git` пользователя (его конфиг, хуки и подмодули может подменить модель).
 */
interface Shadow {
  root: AbsPath;
  gitDir: string;
}

async function git(
  shadow: Shadow,
  args: readonly string[],
  opts: { env?: Record<string, string>; raw?: boolean } = {},
): Promise<string | null> {
  try {
    // перед каждым вызовом: подложенное в теневой репозиторий не доживает до команды
    resetShadow(shadow.gitDir);
    const r = await runGit(args, {
      cwd: shadow.root,
      gitDir: shadow.gitDir,
      workTree: shadow.root,
      timeoutMs: GIT_TIMEOUT_MS,
      ...(opts.env ? { env: opts.env } : {}),
      stderr: "discard",
      maxOutput: GIT_MAX_OUTPUT,
    });
    // Обрезанный вывод (середина вырезана) сдвинул бы пары `-z` — считаем сбоем git.
    if (r.exitCode !== 0 || r.truncated) return null;
    return opts.raw ? r.output : r.output.trim();
  } catch {
    return null;
  }
}

/**
 * `{путь: статус}` путей, различающихся между деревьями `a` и `b`.
 * `A` — только в `b`, `D` — только в `a`, остальное — в обоих.
 */
async function changed(shadow: Shadow, a: string, b: string): Promise<Map<string, string> | null> {
  const out = await git(
    shadow,
    ["diff", "--name-status", "--no-renames", "-z", a, b, "--", ".", ...SNAPSHOT_EXCLUDES],
    { raw: true },
  );
  if (out === null) return null;
  const parts = out.split("\0");
  const result = new Map<string, string>();
  for (let i = 0; i < parts.length - 1; i += 2) {
    const status = parts[i] ?? "";
    if (status) result.set(parts[i + 1] ?? "", status.slice(0, 1));
  }
  return result;
}

/** Лежит ли `path` в `scope` или под одним из его путей (удалённая папка). */
function inScope(path: string, scope: readonly string[]): boolean {
  return scope.some((s) => path === s || path.startsWith(`${s.replace(/\/+$/, "")}/`));
}

/** Компактная идентичность пре/пост-образа (хеш содержимого для файлов). */
function fingerprint(image: Image): string {
  if (image.kind === "bytes") {
    const hash = createHash("sha256").update(Buffer.from(image.data ?? "", "base64"));
    return `sha256:${hash.digest("hex")}`;
  }
  return image.kind === undefined ? "None" : String(image.kind);
}

/** Сводка undo/redo; называет каждый путь, который не тронут или не восстановлен. */
function note(
  verb: string,
  applied: number,
  skipped: string[],
  failed: string[],
  since: string,
): string {
  if (!skipped.length && !failed.length) return `files ${verb}`;
  const parts = [`${verb} ${applied} files`];
  if (skipped.length) {
    parts.push(`skipped ${sortedPy(skipped).join(", ")}: changed since the ${since}`);
  }
  if (failed.length) parts.push(`could not restore: ${sortedPy(failed).join(", ")}`);
  return parts.join("; ");
}

/** Текстовый вид `"bytes"`-образа для `diff()` (невалидный UTF-8 заменяется). */
function decode(image: Image): string {
  if (image.kind !== "bytes") return "";
  return new TextDecoder().decode(Buffer.from(image.data ?? "", "base64"));
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** `shutil.rmtree(path, ignore_errors=True)`: ссылку на каталог rmtree не удаляет. */
function rmtree(path: string): void {
  if (isSymlink(path)) return;
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // ignore_errors
  }
}

function isErrno(err: unknown): boolean {
  return err instanceof Error && typeof (err as NodeJS.ErrnoException).code === "string";
}

/**
 * Запись по имени файла как собственного ключа: `obj[rel] = …` для `__proto__` сменило бы
 * прототип вместо записи (JSON.parse такие ключи создаёт собственными).
 */
function put<V>(record: Record<string, V>, key: string, value: V): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** Значение собственного ключа (не унаследованного: `constructor`, `toString`, …). */
function own<V>(record: Record<string, V>, key: string): V | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

type Opcode = [
  tag: "equal" | "replace" | "delete" | "insert",
  i1: number,
  i2: number,
  j1: number,
  j2: number,
];

/** Больше этого числа клеток LCS не считается: средняя часть уходит одним `replace`. */
const LCS_LIMIT = 4_000_000;

/** Опкоды в духе `SequenceMatcher.get_opcodes()` по LCS строк. */
function opcodes(a: readonly string[], b: readonly string[]): Opcode[] {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (
    suf < a.length - pre &&
    suf < b.length - pre &&
    a[a.length - 1 - suf] === b[b.length - 1 - suf]
  ) {
    suf++;
  }
  const n = a.length - pre - suf;
  const m = b.length - pre - suf;
  const steps: ("e" | "d" | "i")[] = [];
  if (n * m > LCS_LIMIT) {
    for (let k = 0; k < n; k++) steps.push("d");
    for (let k = 0; k < m; k++) steps.push("i");
  } else {
    // L[i][j] — длина LCS суффиксов a[pre+i:], b[pre+j:].
    const width = m + 1;
    const table = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        table[i * width + j] =
          a[pre + i] === b[pre + j]
            ? (table[(i + 1) * width + j + 1] ?? 0) + 1
            : Math.max(table[(i + 1) * width + j] ?? 0, table[i * width + j + 1] ?? 0);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a[pre + i] === b[pre + j]) {
        steps.push("e");
        i++;
        j++;
      } else if (
        j >= m ||
        (i < n && (table[(i + 1) * width + j] ?? 0) >= (table[i * width + j + 1] ?? 0))
      ) {
        steps.push("d");
        i++;
      } else {
        steps.push("i");
        j++;
      }
    }
  }
  const codes: Opcode[] = [];
  if (pre) codes.push(["equal", 0, pre, 0, pre]);
  let i = pre;
  let j = pre;
  let k = 0;
  while (k < steps.length) {
    if (steps[k] === "e") {
      const i1 = i;
      const j1 = j;
      while (steps[k] === "e") {
        i++;
        j++;
        k++;
      }
      codes.push(["equal", i1, i, j1, j]);
      continue;
    }
    const i1 = i;
    const j1 = j;
    while (k < steps.length && steps[k] !== "e") {
      if (steps[k] === "d") i++;
      else j++;
      k++;
    }
    const tag = i > i1 && j > j1 ? "replace" : i > i1 ? "delete" : "insert";
    codes.push([tag, i1, i, j1, j]);
  }
  if (suf) codes.push(["equal", i, i + suf, j, j + suf]);
  return codes;
}

/** `SequenceMatcher.get_grouped_opcodes(n)`. */
function groupedOpcodes(codes: Opcode[], context: number): Opcode[][] {
  const list: Opcode[] = codes.length
    ? codes.map((c) => [...c] as Opcode)
    : [["equal", 0, 1, 0, 1]];
  const head = list[0] as Opcode;
  if (head[0] === "equal") {
    head[1] = Math.max(head[1], head[2] - context);
    head[3] = Math.max(head[3], head[4] - context);
  }
  const last = list[list.length - 1] as Opcode;
  if (last[0] === "equal") {
    last[2] = Math.min(last[2], last[1] + context);
    last[4] = Math.min(last[4], last[3] + context);
  }
  const groups: Opcode[][] = [];
  let group: Opcode[] = [];
  for (const [tag, i1Start, i2, j1Start, j2] of list) {
    let i1 = i1Start;
    let j1 = j1Start;
    if (tag === "equal" && i2 - i1 > 2 * context) {
      group.push([tag, i1, Math.min(i2, i1 + context), j1, Math.min(j2, j1 + context)]);
      groups.push(group);
      group = [];
      i1 = Math.max(i1, i2 - context);
      j1 = Math.max(j1, j2 - context);
    }
    group.push([tag, i1, i2, j1, j2]);
  }
  if (group.length && !(group.length === 1 && group[0]?.[0] === "equal")) groups.push(group);
  return groups;
}

function formatRange(start: number, stop: number): string {
  let beginning = start + 1;
  const length = stop - start;
  if (length === 1) return String(beginning);
  if (!length) beginning -= 1;
  return `${beginning},${length}`;
}

/** `difflib.unified_diff(a, b, fromfile, tofile, lineterm="")` (n=3) по LCS строк. */
export function unifiedDiff(a: string[], b: string[], fromfile: string, tofile: string): string[] {
  const out: string[] = [];
  for (const group of groupedOpcodes(opcodes(a, b), 3)) {
    if (!out.length) out.push(`--- ${fromfile}`, `+++ ${tofile}`);
    const first = group[0] as Opcode;
    const last = group[group.length - 1] as Opcode;
    out.push(`@@ -${formatRange(first[1], last[2])} +${formatRange(first[3], last[4])} @@`);
    for (const [tag, i1, i2, j1, j2] of group) {
      if (tag === "equal") {
        for (const line of a.slice(i1, i2)) out.push(` ${line}`);
        continue;
      }
      if (tag === "replace" || tag === "delete")
        for (const line of a.slice(i1, i2)) out.push(`-${line}`);
      if (tag === "replace" || tag === "insert")
        for (const line of b.slice(j1, j2)) out.push(`+${line}`);
    }
  }
  return out;
}

/**
 * Лежит ли `root` в git-репозитории: есть ли `.git` (каталог или файл) в нём или выше.
 * Проверка без запуска git — git в репозитории пользователя не запускается вовсе.
 */
function insideGitRepo(root: string): boolean {
  let dir = root;
  for (;;) {
    try {
      lstatSync(join(dir, ".git"));
      return true;
    } catch {
      // нет `.git` на этом уровне
    }
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/** Каталог состояния /undo проекта: `<state>/undo/<sha256(realpath(root))[:16]>`. */
export function undoStateDir(root: string, stateDir: string = userStateDir()): string {
  const hash = createHash("sha256").update(realpathLoose(root)).digest("hex").slice(0, 16);
  return join(stateDir, "undo", hash);
}

/**
 * Создаёт теневой репозиторий (идемпотентно). Его конфиг и `info/exclude` пишет только Luna.
 * `false` — git недоступен или репозиторий не создался (тогда журнальный режим).
 */
async function ensureShadow(base: string, root: AbsPath): Promise<boolean> {
  const gitDir = join(base, "git");
  try {
    if (isFile(join(gitDir, "HEAD"))) {
      resetShadow(gitDir);
      return true;
    }
    mkdirSync(base, { recursive: true });
    writeFileSync(join(base, "root"), `${root}\n`, "utf8");
    const init = await runGit(["init", "-q"], {
      cwd: base as AbsPath,
      gitDir,
      timeoutMs: GIT_TIMEOUT_MS,
      stderr: "discard",
    });
    if (init.exitCode !== 0) return false;
    // конфиг `git init` заменяется своим (рабочее дерево задаёт GIT_WORK_TREE)
    resetShadow(gitDir);
    return isFile(join(gitDir, "HEAD"));
  } catch {
    return false;
  }
}

export interface UndoOpenOptions {
  /** Каталог состояния Luna (по умолчанию `userStateDir()`). */
  stateDir?: string;
}

/** История файлов одной сессии, одна запись на ход. */
export class UndoJournal {
  readonly root: AbsPath;
  readonly sessionId: string;
  /** `<state>/undo/<hash>/sessions/<session>` — вне рабочего дерева. */
  readonly dir: string;
  readonly isGit: boolean;
  private readonly shadow: Shadow;

  private constructor(root: AbsPath, sessionId: string, base: string, isGit: boolean) {
    this.root = root;
    this.sessionId = sessionId || "default";
    this.dir = join(base, "sessions", this.sessionId);
    this.shadow = { root, gitDir: join(base, "git") };
    this.isGit = isGit;
  }

  /**
   * Git-режим — когда проект лежит в git-репозитории и теневой репозиторий создан; иначе
   * журнальный. Каталог состояния внутри проекта — `UndoDisabled` (никакого журнала).
   */
  static async open(
    root: AbsPath,
    sessionId: string,
    opts: UndoOpenOptions = {},
  ): Promise<UndoJournal> {
    const resolved = realpathLoose(root) as AbsPath;
    const stateDir = opts.stateDir ?? userStateDir();
    if (isWithinReal(stateDir, resolved)) {
      throw new UndoDisabled(
        `undo is off: Luna's state directory ${stateDir} is inside the project; ` +
          "set XDG_STATE_HOME outside it",
      );
    }
    const base = undoStateDir(resolved, stateDir);
    const gitDir = join(base, "git");
    const sessionDir = join(base, "sessions", sessionId || "default");
    // каталоги Luna создаются по одному и проверяются: ссылка на любом уровне (в том числе
    // в проект) — `UndoDisabled`, через неё ничего не пишется
    mkdirSync(stateDir, { recursive: true });
    secureStatePath(stateDir, sessionDir, resolved, true);
    secureStatePath(stateDir, gitDir, resolved, false);
    const isGit = insideGitRepo(resolved) && (await ensureShadow(base, resolved));
    if (isGit) secureStatePath(stateDir, gitDir, resolved, false);
    return new UndoJournal(resolved, sessionId, base, isGit);
  }

  // -- хранение ------------------------------------------------------------

  private get journalPath(): string {
    return join(this.dir, "journal.json");
  }

  private load(): JournalData {
    try {
      const data: unknown = JSON.parse(readFileSync(this.journalPath, "utf8"));
      if (data === null || typeof data !== "object" || Array.isArray(data)) {
        return { turns: [], redo: [] };
      }
      const record = data as Partial<JournalData>;
      return {
        ...record,
        turns: Array.isArray(record.turns) ? record.turns : [],
        redo: Array.isArray(record.redo) ? record.redo : [],
      };
    } catch {
      return { turns: [], redo: [] };
    }
  }

  private exists(): boolean {
    return isFile(this.journalPath);
  }

  private save(data: JournalData): void {
    mkdirSync(this.dir, { recursive: true });
    const suffix = Math.random().toString(36).slice(2, 10);
    const tmp = join(this.dir, `journal.json.${process.pid}.${suffix}.tmp`);
    writeFileSync(tmp, JSON.stringify(data), "utf8");
    renameSync(tmp, this.journalPath);
  }

  /**
   * Выполняет `fn` под lock'ом журнала. Не реентерабелен: вложенный `locked()` того же
   * журнала (в том числе через другой `UndoJournal` той же сессии) зависнет навсегда.
   */
  private locked<T>(fn: () => Promise<T>): Promise<T> {
    return withFileLockAsync(join(this.dir, "journal.lock"), fn, JOURNAL_LOCK);
  }

  private findTurn(data: JournalData, turnId: string): TurnRecord | undefined {
    for (let k = data.turns.length - 1; k >= 0; k--) {
      const turn = data.turns[k];
      if (turn?.turn_id === turnId) return turn;
    }
    return undefined;
  }

  /** Сколько ходов можно отменить. */
  async depth(): Promise<number> {
    return this.load().turns.length;
  }

  /** Сколько отменённых ходов можно вернуть. */
  async redoDepth(): Promise<number> {
    return this.load().redo.length;
  }

  /** Id хода самой новой отменяемой записи или `null`. */
  async topTurn(): Promise<string | null> {
    return this.load().turns.at(-1)?.turn_id ?? null;
  }

  /** Id хода самой новой возвращаемой записи или `null`. */
  async topRedo(): Promise<string | null> {
    return this.load().redo.at(-1)?.turn_id ?? null;
  }

  /**
   * Выбрасывает самую новую отменяемую запись, не трогая файлы. Для записи без видимого
   * хода разговора (`beginTurn` прошёл, но ход отменён раньше первого сообщения).
   */
  async discardTop(): Promise<void> {
    if (!this.exists()) return; // журнала нет: ни lock-файла, ни папки
    await this.locked(async () => {
      const data = this.load();
      if (data.turns.length) {
        data.turns.pop();
        this.save(data);
      }
    });
  }

  // -- запись --------------------------------------------------------------

  /** Запоминает состояние перед ходом; очищает стек redo. */
  async beginTurn(turnId: string): Promise<void> {
    await this.locked(async () => {
      const data = this.load();
      const record: TurnRecord = { turn_id: turnId, ts: Date.now() / 1000 };
      if (this.isGit) {
        // пути, тронутые файловыми инструментами; `commands` — шла shell-команда
        record.paths = [];
        record.commands = false;
        const tree = await this.snapshotTree();
        if (tree) {
          record.pre_tree = tree;
          const commit = await git(this.shadow, ["commit-tree", tree, "-m", `luna turn ${turnId}`]);
          if (commit) {
            await git(this.shadow, ["update-ref", `refs/luna/undo/${this.sessionId}`, commit]);
          }
        }
      } else {
        record.files = {};
      }
      data.turns.push(record);
      data.redo = [];
      this.save(data);
    });
  }

  /**
   * Запоминает, что оставил ход, чтобы undo отличал последующие правки пользователя.
   * Git-режим хранит конечное дерево, журнальный — отпечаток каждого журналированного файла.
   */
  async endTurn(turnId: string): Promise<void> {
    if (!this.exists()) return;
    await this.locked(async () => {
      const data = this.load();
      const turn = this.findTurn(data, turnId);
      if (turn === undefined) return;
      if (this.isGit) {
        const tree = await this.snapshotTree();
        if (!tree) return;
        turn.end_tree = tree;
      } else {
        const end: Record<string, string> = {};
        for (const rel of Object.keys(turn.files ?? {}))
          put(end, rel, fingerprint(this.readImage(rel)));
        turn.end = end;
      }
      this.save(data);
    });
  }

  /**
   * Файловый инструмент вот-вот изменит `rel` в этом ходе. Git-режим запоминает путь (undo
   * восстанавливает только такие), журнальный — пре-образ `rel`.
   */
  async beforeWrite(turnId: string, rel: string): Promise<void> {
    if (!this.exists()) return;
    await this.locked(async () => {
      const data = this.load();
      const turn = this.findTurn(data, turnId);
      if (turn === undefined) return;
      if (this.isGit) {
        turn.paths ??= [];
        if (turn.paths.includes(rel)) return;
        turn.paths.push(rel);
      } else {
        turn.files ??= {};
        if (Object.hasOwn(turn.files, rel)) return;
        put(turn.files, rel, this.readImage(rel));
      }
      this.save(data);
    });
  }

  /**
   * Групповая правка. До начала записи отказ снимает только новые регистрации:
   * иначе /undo мог бы отменить чужую правку, ставшую причиной конфликта.
   * check и write выполняются под блокировкой журнала и не должны брать её снова.
   */
  async withRecordedWrites(
    turnId: string,
    paths: readonly string[],
    batch: {
      record: () => Promise<void>;
      check: () => Promise<void>;
      write: () => Promise<void>;
    },
  ): Promise<void> {
    const unavailable = new UndoDisabled("undo is missing the active turn or its snapshot");
    const active = (data: JournalData) => {
      const turn = data.turns.at(-1);
      return turn?.turn_id === turnId && turn.end_tree === undefined && turn.end === undefined
        ? turn
        : undefined;
    };
    const initial = active(this.load());
    if (!initial || (this.isGit && !initial.pre_tree)) throw unavailable;
    const prior = new Set(this.isGit ? initial.paths : Object.keys(initial.files ?? {}));
    const added = new Set(paths.filter((path) => !prior.has(path)));
    let writing = false;
    try {
      // beforeWrite сам берёт блокировку журнала для каждого пути.
      await batch.record();
      await this.locked(async () => {
        const turn = active(this.load());
        if (!turn || turn.ts !== initial.ts) throw unavailable;
        if (this.isGit) {
          const pre = turn.pre_tree;
          if (
            !pre ||
            pre !== initial.pre_tree ||
            !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(pre) ||
            !paths.every((path) => turn.paths?.includes(path)) ||
            (await git(this.shadow, ["cat-file", "-t", pre], {
              env: { GIT_NO_REPLACE_OBJECTS: "1" },
            })) !== "tree"
          )
            throw unavailable;
        } else {
          for (const path of paths) {
            const image = own(turn.files ?? {}, path);
            if (
              !image ||
              !(
                image.kind === "absent" ||
                (image.kind === "bytes" && typeof image.data === "string")
              )
            )
              throw unavailable;
          }
        }
        await batch.check();
        writing = true;
        await batch.write();
      });
    } finally {
      if (!writing && added.size) {
        await this.locked(async () => {
          const data = this.load();
          const turn = active(data);
          if (!turn || turn.ts !== initial.ts) return;
          if (this.isGit && turn.paths) turn.paths = turn.paths.filter((p) => !added.has(p));
          if (!this.isGit && turn.files) for (const path of added) delete turn.files[path];
          this.save(data);
        });
      }
    }
  }

  /** В этом ходе шла shell-команда (она может тронуть любой файл). */
  async noteCommand(turnId: string): Promise<void> {
    if (!this.exists()) return;
    await this.locked(async () => {
      const data = this.load();
      const turn = this.findTurn(data, turnId);
      if (turn === undefined || turn.commands) return;
      turn.commands = true;
      this.save(data);
    });
  }

  /**
   * Текущее содержимое `rel` как сырые байты (base64 в журнале): CRLF и не-UTF-8 файлы
   * восстанавливаются байт-в-байт.
   */
  protected readImage(rel: string): Image {
    const target = join(this.root, rel);
    if (isDir(target)) return { kind: "dir" };
    if (!isFile(target)) return { kind: "absent" };
    try {
      return { kind: "bytes", data: readFileSync(target).toString("base64") };
    } catch {
      return { kind: "absent" };
    }
  }

  /** Записывает образ; `false` — образ каталога восстановить нельзя. Ошибки ФС — исключения. */
  protected writeImage(rel: string, image: Image): boolean {
    const target = join(this.root, rel);
    if (image.kind === "bytes") {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, Buffer.from(image.data ?? "", "base64"));
      return true;
    }
    if (image.kind === "absent") {
      if (isDir(target)) rmtree(target);
      else if (existsSync(target)) unlinkSync(target);
      return true;
    }
    return false; // образ каталога не восстановить (содержимое не снято)
  }

  /** Записывает дерево рабочей копии в объект tree, не трогая настоящий индекс. */
  protected async snapshotTree(): Promise<string | null> {
    try {
      resetShadow(this.shadow.gitDir);
    } catch {
      return null;
    }
    const tmp = mkdtempSync(join(tmpdir(), "luna-undo-index-"));
    try {
      const env = { GIT_INDEX_FILE: join(tmp, "index") };
      // `git add` выходит с 1 и предупреждением «ignored paths», когда `.luna` в
      // .gitignore, хотя временный индекс собран верно; 128 — настоящий сбой, и пустое
      // дерево из него недопустимо (undo удалил бы все файлы). `add.ignoreErrors`
      // выключен, чтобы код 1 не прятал настоящую ошибку индексации.
      let code: number | null;
      try {
        const r = await runGit(
          ["-c", "add.ignoreErrors=false", "add", "-A", "--", ".", ...SNAPSHOT_EXCLUDES],
          {
            cwd: this.root,
            gitDir: this.shadow.gitDir,
            workTree: this.root,
            timeoutMs: GIT_ADD_TIMEOUT_MS,
            env,
            stderr: "discard",
            maxOutput: GIT_MAX_OUTPUT,
          },
        );
        code = r.exitCode;
      } catch {
        return null;
      }
      if (code !== 0 && code !== 1) return null;
      return await git(this.shadow, ["write-tree"], { env });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // -- undo / redo ---------------------------------------------------------

  /**
   * Откатывает файлы самого нового хода. Трогаются только пути, изменённые самим ходом;
   * путь, изменённый после конца хода (правка пользователя), пропускается и называется в
   * заметке. Запись хода снимается (и кладётся запись redo), даже если файлы восстановить
   * не удалось; журнал сохраняется и при сбое посреди восстановления.
   */
  async undo(): Promise<UndoResult | null> {
    if (!this.exists()) return null;
    return this.locked(async () => {
      const data = this.load();
      const turn = data.turns.pop();
      if (turn === undefined) return null;
      let text: string;
      try {
        const [n, record] = this.isGit ? await this.undoGit(turn) : this.undoFiles(turn);
        text = n;
        data.redo.push(record);
      } finally {
        this.save(data);
      }
      return { turnId: turn.turn_id, note: text };
    });
  }

  /**
   * Undo в git-режиме. Восстанавливаются только пути файловых инструментов: конечное дерево —
   * снимок всего дерева, в нём и правки пользователя. Ход с shell-командами восстанавливает
   * весь свой diff и называет пути сверх файловых инструментов. Без записанного конца
   * (процесс умер посреди хода) вместо него — «сейчас», и тогда только пути инструментов.
   */
  private async undoGit(turn: TurnRecord): Promise<[string, RedoRecord]> {
    const pre = turn.pre_tree;
    const paths = turn.paths ?? null; // null: журнал времён до записи путей
    let end: string | null | undefined = turn.end_tree;
    const commands = Boolean(turn.commands) && end !== undefined && end !== null;
    if (end === undefined || end === null) end = await this.snapshotTree();
    const scope = commands || paths === null ? null : paths;
    const record: RedoRecord = {
      turn_id: turn.turn_id,
      pre_tree: pre ?? null,
      post_tree: end,
      scope,
      paths,
      commands: Boolean(turn.commands),
    };
    if (!pre || !end) return ["files could not be restored (no snapshot of the turn)", record];
    const result = await this.applyTree(end, pre, scope);
    if (result === null) return ["no file changes in this turn", record];
    const [done, skipped, failed] = result;
    let text = note("restored", done.length, skipped, failed, "turn");
    if (commands && paths !== null) {
      const extra = sortedPy(done.filter((p) => !inScope(p, paths)));
      if (extra.length) {
        text += `; also restored (changed by commands or outside Luna): ${extra.join(", ")}`;
      }
    }
    return [text, record];
  }

  private undoFiles(turn: TurnRecord): [string, RedoRecord] {
    const files = turn.files ?? {};
    const end = turn.end;
    const post: Record<string, Image> = {};
    const skipped: string[] = [];
    const failed: string[] = [];
    for (const [rel, image] of Object.entries(files)) {
      const now = this.readImage(rel);
      if (end !== undefined && fingerprint(now) !== own(end, rel)) {
        if (fingerprint(now) !== fingerprint(image)) skipped.push(rel);
        continue;
      }
      let ok: boolean;
      try {
        ok = this.writeImage(rel, image);
      } catch (err) {
        if (!isErrno(err)) throw err;
        ok = false;
      }
      if (ok) put(post, rel, now);
      else failed.push(rel);
    }
    const record: RedoRecord = {
      turn_id: turn.turn_id,
      files,
      post,
      skipped: [...skipped, ...failed],
    };
    if (!Object.keys(files).length) return ["no file changes in this turn", record];
    return [note("restored", Object.keys(post).length, skipped, failed, "turn"), record];
  }

  /**
   * Возвращает файлы последнего отменённого хода. Путь, содержимое которого уже не то, что
   * оставил undo (изменён после), пропускается и называется в заметке.
   */
  async redo(): Promise<UndoResult | null> {
    if (!this.exists()) return null;
    return this.locked(async () => {
      const data = this.load();
      const record = data.redo.pop();
      if (record === undefined) return null;
      let text = "files re-applied";
      try {
        if (this.isGit) {
          const pre = record.pre_tree;
          const end = record.post_tree;
          const result = pre && end ? await this.applyTree(pre, end, record.scope ?? null) : null;
          if (result !== null) {
            const [done, skipped, failed] = result;
            text = note("re-applied", done.length, skipped, failed, "undo");
          }
          const turn: TurnRecord = {
            turn_id: record.turn_id,
            pre_tree: pre ?? null,
            ts: Date.now() / 1000,
          };
          if (end) turn.end_tree = end;
          if (record.paths !== undefined && record.paths !== null) turn.paths = record.paths;
          turn.commands = record.commands ?? false;
          data.turns.push(turn);
        } else {
          const [n, turn] = this.redoFiles(record);
          text = n;
          data.turns.push(turn);
        }
      } finally {
        this.save(data);
      }
      return { turnId: record.turn_id, note: text };
    });
  }

  private redoFiles(record: RedoRecord): [string, TurnRecord] {
    const files = record.files ?? {};
    // Не возвращённые пути остаются в пре-образе: следующий undo их не тронет.
    const end: Record<string, string> = {};
    for (const [rel, image] of Object.entries(files)) put(end, rel, fingerprint(image));
    const skipped: string[] = [];
    const failed: string[] = [];
    let applied = 0;
    for (const [rel, image] of Object.entries(record.post ?? {})) {
      const now = this.readImage(rel);
      if (fingerprint(now) !== fingerprint(own(files, rel) ?? {})) {
        if (fingerprint(now) !== fingerprint(image)) skipped.push(rel);
        continue;
      }
      let ok: boolean;
      try {
        ok = this.writeImage(rel, image);
      } catch (err) {
        if (!isErrno(err)) throw err;
        ok = false;
      }
      if (ok) {
        applied += 1;
        put(end, rel, fingerprint(image));
      } else {
        failed.push(rel);
      }
    }
    const turn: TurnRecord = { turn_id: record.turn_id, files, end, ts: Date.now() / 1000 };
    return [note("re-applied", applied, skipped, failed, "undo"), turn];
  }

  /**
   * Переводит пути, различающиеся между `source` и `target`, в `target`. Учитываются только
   * пути в `scope` (`null` — все). Путь трогается, только пока в рабочей копии его `source`;
   * уже равный `target` остаётся, любой другой пропускается (изменён кем-то ещё). Возвращает
   * (восстановленные, пропущенные, несработавшие) или `null`, если в scope различий нет.
   */
  private async applyTree(
    source: string,
    target: string,
    scope: readonly string[] | null,
  ): Promise<Applied | null> {
    const unavailable: Applied = [[], [], ["(no snapshot of the worktree)"]];
    let paths = await changed(this.shadow, source, target);
    if (paths === null) return unavailable;
    if (scope !== null) {
      paths = new Map([...paths].filter(([p]) => inScope(p, scope)));
    }
    if (!paths.size) return null;
    const current = await this.snapshotTree();
    if (current === null) return unavailable;
    const moved = await changed(this.shadow, source, current);
    const pending = await changed(this.shadow, current, target);
    if (moved === null || pending === null) return unavailable;
    const all = [...paths.keys()];
    const skipped = all.filter((p) => moved.has(p) && pending.has(p));
    const todo = all.filter((p) => !moved.has(p));
    const restore = todo.filter((p) => paths.get(p) !== "D");
    const remove = todo.filter((p) => paths.get(p) === "D");
    const failed: string[] = [];
    for (let i = 0; i < restore.length; i += RESTORE_CHUNK) {
      const chunk = restore.slice(i, i + RESTORE_CHUNK);
      const args = ["--literal-pathspecs", "restore", "--source", target, "--worktree", "--"];
      if ((await git(this.shadow, [...args, ...chunk])) === null) failed.push(...chunk);
    }
    for (const rel of remove) {
      const path = join(this.root, rel);
      try {
        if (isFile(path) || isSymlink(path)) unlinkSync(path);
      } catch {
        failed.push(rel);
      }
    }
    return [todo.filter((p) => !failed.includes(p)), skipped, failed];
  }

  /** Unified diff всего, что изменила эта сессия. */
  async diff(): Promise<string> {
    const data = this.load();
    if (!data.turns.length) return "";
    if (this.isGit) {
      const first = data.turns.find((t) => t.pre_tree)?.pre_tree;
      const now = await this.snapshotTree();
      if (!first || !now) return "";
      return (await git(this.shadow, ["diff", first, now, "--", ".", ...SNAPSHOT_EXCLUDES])) ?? "";
    }
    const earliest = new Map<string, Image>();
    for (const turn of data.turns) {
      for (const [rel, image] of Object.entries(turn.files ?? {})) {
        if (!earliest.has(rel)) earliest.set(rel, image);
      }
    }
    const chunks: string[] = [];
    for (const [rel, image] of earliest) {
      if (image.kind !== "bytes" && image.kind !== "absent") {
        chunks.push(`# ${rel}: a directory — changed, no diff`);
        continue;
      }
      const now = this.readImage(rel);
      const text = unifiedDiff(
        splitlines(decode(image)),
        splitlines(decode(now)),
        `a/${rel}`,
        `b/${rel}`,
      ).join("\n");
      if (text) chunks.push(text);
    }
    return chunks.join("\n\n");
  }
}

/**
 * Удаляет старые журналы сессий проекта (и их ref в теневом репозитории). Журнал под
 * lock'ом не трогается.
 */
export async function gcUndo(
  root: AbsPath,
  opts: { keepDays?: number; keepMax?: number; keep?: string; stateDir?: string } = {},
): Promise<void> {
  const keepDays = opts.keepDays ?? 7;
  const keepMax = opts.keepMax ?? 20;
  const resolved = realpathLoose(root) as AbsPath;
  const stateDir = opts.stateDir ?? userStateDir();
  if (isWithinReal(stateDir, resolved)) return; // undo выключен (см. `UndoDisabled`)
  const state = undoStateDir(resolved, stateDir);
  try {
    secureStatePath(stateDir, join(state, "sessions"), resolved, false);
    secureStatePath(stateDir, join(state, "git"), resolved, false);
  } catch {
    return; // undo выключен (см. `UndoDisabled`)
  }
  const shadow: Shadow = { root: resolved, gitDir: join(state, "git") };
  const hasShadow = isFile(join(shadow.gitDir, "HEAD"));
  const base = join(state, "sessions");
  if (!isDir(base)) return;
  const cutoff = Date.now() / 1000 - keepDays * 86400;
  const mtime = (d: string): number => {
    try {
      return statSync(join(d, "journal.json")).mtimeMs / 1000;
    } catch {
      return statSync(d).mtimeMs / 1000;
    }
  };
  const dated = readdirSync(base)
    // ссылка вместо журнала сессии: через неё lock и удаление ушли бы в её цель
    .filter((name) => {
      const path = join(base, name);
      return name !== opts.keep && !isSymlink(path) && isDir(path) && !isWithinReal(path, resolved);
    })
    .map((name) => ({ name, path: join(base, name), mtime: mtime(join(base, name)) }))
    .sort((x, y) => x.mtime - y.mtime);
  const survivors = dated.filter((d) => d.mtime >= cutoff);
  const doomed = dated.filter((d) => d.mtime < cutoff);
  if (survivors.length > keepMax) doomed.push(...survivors.slice(0, survivors.length - keepMax));
  for (const d of doomed) {
    // Журнал в работе (его lock держит этот или другой процесс) сохраняется.
    let release: (() => void) | null;
    try {
      release = tryFileLock(join(realpathLoose(d.path), "journal.lock"), {
        staleMs: JOURNAL_LOCK.staleMs,
      });
    } catch {
      continue;
    }
    if (release === null) continue;
    try {
      rmtree(d.path);
      if (hasShadow) await git(shadow, ["update-ref", "-d", `refs/luna/undo/${d.name}`]);
    } finally {
      release();
    }
    rmtree(d.path);
  }
}
