/**
 * Изоляция пишущих субагентов (порт `luna_core.subagents`: `create_worktree`,
 * `finish_worktree`, `_prune_worktrees`, `WorktreeCommitError`, `_branch_tip`,
 * `_worktree_lock`).
 *
 * Отличия от Python (Решения задачи 4 фазы 6b):
 * - worktree живёт в собственном репозитории Luna на проект
 *   (`<state>/subagents/<sha256(realpath(root))[:16]>/repo.git`), а не в `.git` пользователя:
 *   git Luna никогда не читает репозиторий пользователя (см. `platform/git.ts`). Снимок рабочего
 *   дерева пишется туда через временный индекс (как теневой репозиторий `/undo`), базовый
 *   коммит — без родителя; worktree — `<root>/.luna/worktrees/<subId>` на ветке
 *   `luna/sub/<subId>`. Изоляция работает и в проекте без git, и в подпапке репозитория;
 * - команды внутри worktree идут с явными `GIT_DIR` (админ-каталог
 *   `repo.git/worktrees/<subId>`) и `GIT_WORK_TREE`; `.git`-файл в worktree (его может
 *   переписать модель) для поиска репозитория не используется;
 * - уборка: ветки `luna/sub/*` и patch-файлы `.luna/worktrees/*.patch` старше 14 дней, кроме
 *   активных и зарегистрированных как worktree, затем `git gc --auto` над репозиторием Luna.
 */
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { LunaError } from "../errors.ts";
import { withFileLockAsync } from "../platform/filelock.ts";
import { runGit } from "../platform/git.ts";
import { type AbsPath, realpathLoose, userStateDir } from "../platform/paths.ts";
import type { RunResult } from "../platform/process.ts";
import { isControlFile } from "../policy/policy.ts";
import { strip } from "../policy/pystr.ts";
import {
  SHADOW_ATTRIBUTES,
  SHADOW_EXCLUDE,
  SNAPSHOT_EXCLUDES,
  secureStatePath,
  type UndoJournal,
} from "../undo.ts";
import { isFile, isWithinReal } from "../util/fsx.ts";

/** Ветки и patch-файлы субагентов старше этого убираются. */
export const CLEANUP_MAX_AGE_DAYS = 14;

const DAY_MS = 86_400_000;
/** Таймаут одной команды git (как `_git` в Python). */
const GIT_TIMEOUT_MS = 60_000;
/** `git gc --auto` может паковать объекты дольше обычной команды. */
const GC_TIMEOUT_MS = 120_000;
const GIT_MAX_OUTPUT = 8 * 1024 * 1024;
const DIFF_MAX_OUTPUT = 64 * 1024 * 1024;
const BRANCH_PREFIX = "luna/sub/";
/** `subId` — сгенерированный id: в имени ветки и пути (имя профиля туда не попадает). */
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const BRANCH_RE = /^luna\/sub\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const COMMIT_RE = /^[0-9a-f]{7,64}$/;
/** Аргумент `diff`: коммит или ветка, но не опция. */
const REV_RE = /^[A-Za-z0-9][A-Za-z0-9/_.-]{0,255}$/;
const IS_WIN = process.platform === "win32";
const IS_MAC = process.platform === "darwin";

/**
 * Lock держится всё время git-операций (снимок большого дерева — до минуты и больше):
 * живой владелец не считается брошенным раньше 10 минут (умерший распознаётся по pid).
 */
const WORKTREE_LOCK = {
  timeoutMs: 600_000,
  staleMs: 600_000,
  onTimeout: (path: string) =>
    new LunaError(`subagent worktrees are locked by another process: ${path}`),
};

/** Конфиг репозитория Luna целиком; пишет только Luna. */
const REPO_CONFIG = [
  "[core]",
  "\trepositoryformatversion = 0",
  `\tfilemode = ${!IS_WIN}`,
  "\tbare = true",
  "\tlogallrefupdates = false",
  `\tsymlinks = ${!IS_WIN}`,
  `\tignorecase = ${IS_WIN || IS_MAC}`,
  `\tprecomposeunicode = ${IS_MAC}`,
  "",
].join("\n");
/** Файлы репозитория, которые меняют, откуда git берёт объекты и конфиг. */
const REPO_FOREIGN = [
  ["objects", "info", "alternates"],
  ["objects", "info", "http-alternates"],
  ["info", "grafts"],
  ["commondir"],
  ["config.worktree"],
  ["shallow"],
];

/** Проекты, для которых уборка уже шла в этом процессе (ключ — `gitDir`). */
const CLEANED = new Set<string>();

export interface Worktree {
  readonly path: AbsPath;
  readonly branch: string;
  readonly base: string;
  readonly subId: string;
}

export interface FinishResult {
  diffstat: string;
  diff: string;
}

/** Активные запуски, которые уборка не трогает: их `subId` и id дочерних сессий. */
export interface ActiveSubagents {
  subIds: ReadonlySet<string>;
  sessions: ReadonlySet<string>;
}

export interface CleanupOptions {
  now?: number;
  maxAgeDays?: number;
  active: ActiveSubagents;
  force?: boolean;
}

export interface CleanupResult {
  branches: string[];
  patches: string[];
}

/** Изменения субагента не закоммитились; его worktree и ветка остаются на месте. */
export class WorktreeCommitError extends LunaError {
  override name = "WorktreeCommitError";
  readonly path: string;
  readonly branch: string;

  constructor(path: string, branch: string, detail: string) {
    super(
      `could not commit the subagent's changes (${strip(detail) || "git failed"}); ` +
        `they are kept in the worktree ${path} (branch ${branch})`,
    );
    this.path = path;
    this.branch = branch;
  }
}

/** Каталог Luna для субагентов проекта: `<state>/subagents/<sha256(realpath(root))[:16]>`. */
export function subagentStateDir(root: string, stateDir: string = userStateDir()): string {
  const hash = createHash("sha256").update(realpathLoose(root)).digest("hex").slice(0, 16);
  return join(stateDir, "subagents", hash);
}

const off = (message: string) => new LunaError(`subagent isolation is off: ${message}`);

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path) ?? null;
  } catch {
    return null;
  }
}

/** Настоящий каталог (не ссылка). */
const isRealDir = (path: string): boolean => {
  const st = lstatOrNull(path);
  return st?.isDirectory() === true && !st.isSymbolicLink();
};

/** `path` — настоящий каталог: ссылку или файл на его месте удаляет (не цель ссылки). */
function realDir(path: string): void {
  const st = lstatOrNull(path);
  if (st?.isDirectory()) return;
  if (st) unlinkSync(path);
  mkdirSync(path);
}

function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
  writeFileSync(tmp, text, "utf8");
  try {
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

const isEnoent = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === "ENOENT";

/**
 * Приводит служебные файлы репозитория Luna ровно к её содержимому (как `resetShadow` у
 * `/undo`, но админ-каталоги worktree сохраняются): `.git`-файл worktree лежит в проекте,
 * и git, запущенный моделью в worktree, мог бы через него переписать конфиг, хуки или
 * `commondir` (направив Luna в чужой репозиторий).
 */
function resetRepo(gitDir: string): void {
  if (lstatOrNull(gitDir)?.isSymbolicLink()) throw off(`${gitDir} is a symlink`);
  writeAtomic(join(gitDir, "config"), REPO_CONFIG);
  realDir(join(gitDir, "info"));
  realDir(join(gitDir, "objects"));
  realDir(join(gitDir, "objects", "info"));
  writeAtomic(join(gitDir, "info", "exclude"), SHADOW_EXCLUDE);
  writeAtomic(join(gitDir, "info", "attributes"), SHADOW_ATTRIBUTES);
  rmSync(join(gitDir, "hooks"), { recursive: true, force: true });
  mkdirSync(join(gitDir, "hooks"), { recursive: true });
  for (const parts of REPO_FOREIGN) rmSync(join(gitDir, ...parts), { force: true });
  const admin = join(gitDir, "worktrees");
  if (!isRealDir(admin)) {
    rmSync(admin, { force: true });
    return;
  }
  for (const name of readdirSync(admin)) {
    const dir = join(admin, name);
    try {
      if (!isRealDir(dir)) {
        rmSync(dir, { force: true });
        continue;
      }
      rmSync(join(dir, "config.worktree"), { force: true });
      rmSync(join(dir, "hooks"), { recursive: true, force: true });
      writeAtomic(join(dir, "commondir"), "../..\n");
    } catch (err) {
      // админ-каталог удалили посреди обхода (`git worktree remove`/`prune`) — его больше нет
      if (!isEnoent(err)) throw err;
    }
  }
}

const sameDir = (a: string, b: string): boolean => {
  const x = realpathLoose(a);
  const y = realpathLoose(b);
  return IS_WIN ? x.toLowerCase() === y.toLowerCase() : x === y;
};

function detail(r: RunResult): string {
  return strip(r.stderrText ?? "") || strip(r.output);
}

export interface ApplyAssignmentInput {
  branch: string;
  base: string;
  tip: string;
  undo: UndoJournal;
  turnId: string;
  signal: AbortSignal;
  allowPath: (path: string, op: "write_file" | "delete") => boolean;
}

const FULL_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

interface AssignmentChange {
  path: string;
  status: "A" | "D" | "M";
}

function unsafePart(part: string): boolean {
  return (
    !part ||
    part.trim() !== part ||
    part.endsWith(".") ||
    /[\\:\p{Cc}\p{Cf}\uFFFD]/u.test(part) ||
    isControlFile(part) ||
    /^(?:\.git|git~\d+|\.gitignore|\.gitattributes|\.gitmodules|agents\.md)$/i.test(part)
  );
}

/** diff --raw -z, без переименований: удаление и создание требуют разных прав. */
function assignmentChanges(raw: string): AssignmentChange[] {
  const fields = raw.split("\0");
  const changes: AssignmentChange[] = [];
  const seen = new Set<string>();
  const unsupported = new LunaError("unsupported assignment path or file type");
  if (fields.pop() !== "" || !fields.length || fields.length % 2) throw unsupported;
  for (let i = 0; i < fields.length; i += 2) {
    const [before, after, , , status] = (fields[i] ?? "").split(" ");
    const path = fields[i + 1] ?? "";
    const key = path.normalize("NFC").toLowerCase();
    if (
      (status !== "A" && status !== "M" && status !== "D") ||
      before !== (status === "A" ? ":000000" : ":100644") ||
      after !== (status === "D" ? "000000" : "100644") ||
      path.split("/").some(unsafePart) ||
      seen.has(key)
    )
      throw unsupported;
    seen.add(key);
    changes.push({ path, status });
  }
  return changes;
}

/** Не разыменовываем даже ссылку на другой файл внутри проекта. */
function checkAssignmentPaths(root: AbsPath, changes: AssignmentChange[]): void {
  const conflict = new LunaError("assignment conflict: project paths changed or are unsafe");
  if (!isRealDir(root) || realpathLoose(root) !== root) throw conflict;
  for (const { path, status } of changes) {
    let current: string = root;
    const parts = path.split("/");
    for (const [i, part] of parts.entries()) {
      current = join(current, part);
      let stat: Stats;
      try {
        stat = lstatSync(current);
      } catch (err) {
        if (status === "A" && isEnoent(err)) break;
        throw conflict;
      }
      if (i < parts.length - 1) {
        if (!stat.isDirectory() || lstatOrNull(join(current, ".git"))) throw conflict;
      } else if (status === "A" || !stat.isFile() || stat.nlink !== 1) {
        throw conflict;
      }
    }
  }
}

/** Репозиторий Luna для worktree пишущих субагентов одного проекта. */
export class SubagentRepo {
  readonly root: AbsPath;
  readonly gitDir: string;
  private readonly stateDir: string;
  private readonly base: string;
  private readonly run: typeof runGit;
  private ready: Promise<void> | null = null;

  private constructor(root: AbsPath, stateDir: string, base: string, run: typeof runGit) {
    this.root = root;
    this.stateDir = stateDir;
    this.base = base;
    this.gitDir = join(base, "repo.git");
    this.run = run;
  }

  /**
   * Репозиторий Luna для проекта `root`: каталог в состоянии Luna (проверяется, как у
   * `/undo`), сам репозиторий создаётся при первой операции. Нет git — ошибку даёт `create`.
   */
  static async open(
    root: AbsPath,
    opts: { stateDir?: string; run?: typeof runGit } = {},
  ): Promise<SubagentRepo> {
    const resolved = realpathLoose(root) as AbsPath;
    const stateDir = opts.stateDir ?? userStateDir();
    if (isWithinReal(stateDir, resolved)) {
      throw off(
        `Luna's state directory ${stateDir} is inside the project; set XDG_STATE_HOME outside it`,
      );
    }
    const base = subagentStateDir(resolved, stateDir);
    mkdirSync(stateDir, { recursive: true });
    secureStatePath(stateDir, base, resolved, true, off);
    secureStatePath(stateDir, join(base, "repo.git"), resolved, false, off);
    return new SubagentRepo(resolved, stateDir, base, opts.run ?? runGit);
  }

  /** `<root>/.luna/worktrees`. */
  private get holder(): string {
    return join(this.root, ".luna", "worktrees");
  }

  // -- git -------------------------------------------------------------------

  private async git(
    args: readonly string[],
    opts: {
      gitDir?: string;
      workTree?: string;
      env?: Record<string, string>;
      input?: string;
      signal?: AbortSignal;
      maxOutput?: number;
      timeoutMs?: number;
    } = {},
  ): Promise<RunResult> {
    resetRepo(this.gitDir);
    const r = await this.run(args, {
      cwd: this.root,
      ...(opts.input !== undefined && { input: opts.input }),
      ...(opts.signal && { signal: opts.signal }),
      gitDir: opts.gitDir ?? this.gitDir,
      ...(opts.workTree === undefined ? {} : { workTree: opts.workTree }),
      ...(opts.env === undefined ? {} : { env: opts.env }),
      timeoutMs: opts.timeoutMs ?? GIT_TIMEOUT_MS,
      stderr: "separate",
      maxOutput: opts.maxOutput ?? GIT_MAX_OUTPUT,
    });
    if (r.startFailed) throw new LunaError(`git is not available: ${detail(r)}`);
    return r;
  }

  /** Создаёт репозиторий Luna (идемпотентно); его конфиг пишет только Luna. */
  private ensure(): Promise<void> {
    if (this.ready === null) {
      this.ready = this.init().catch((err: unknown) => {
        this.ready = null;
        throw err;
      });
    }
    return this.ready;
  }

  private async init(): Promise<void> {
    secureStatePath(this.stateDir, this.base, this.root, true, off);
    // два процесса не создают репозиторий одновременно (`git init` не атомарен)
    await withFileLockAsync(join(this.base, "init.lock"), () => this.initLocked(), WORKTREE_LOCK);
  }

  private async initLocked(): Promise<void> {
    if (!isFile(join(this.gitDir, "HEAD"))) {
      const r = await this.run(["init", "-q", "--bare"], {
        cwd: this.root,
        gitDir: this.gitDir,
        timeoutMs: GIT_TIMEOUT_MS,
        stderr: "separate",
      });
      if (r.startFailed) throw new LunaError(`git is not available: ${detail(r)}`);
      if (r.exitCode !== 0 || !isFile(join(this.gitDir, "HEAD"))) {
        throw new LunaError(`could not create Luna's subagent repository: ${detail(r)}`);
      }
    }
    secureStatePath(this.stateDir, this.gitDir, this.root, false, off);
    // init.lock защищает только создание. Сброс hooks и конфига выполняет git()
    // под общей блокировкой worktree, иначе можно задеть уже работающий процесс.
  }

  /**
   * Под блокировкой: внутри процесса вызовы на один `gitDir` ждут друг друга (очередь
   * `withFileLockAsync`), между процессами (REPL и сервер) — lock-файл в репозитории Luna.
   */
  private async locked<T>(fn: () => Promise<T>): Promise<T> {
    await this.ensure();
    return withFileLockAsync(join(this.gitDir, "luna-worktrees.lock"), fn, WORKTREE_LOCK);
  }

  // -- worktree --------------------------------------------------------------

  /**
   * Worktree на новой ветке `luna/sub/<subId>` из текущего рабочего дерева (с
   * незакоммиченными и неотслеживаемыми файлами; без игнорируемых, `.luna/undo` и
   * `.luna/worktrees`). С существующей `branch` и `base` (продолжение субагента) — worktree
   * этой ветки, `base` прежний: diff покрывает всю его работу.
   *
   * Первый вызов в процессе для репозитория перед созданием убирает старые ветки и
   * patch-файлы (`active` — идущие запуски; продолжаемая ветка не убирается никогда).
   */
  async create(
    subId: string,
    opts: { branch?: string | null; base?: string | null; active?: ActiveSubagents } = {},
  ): Promise<Worktree> {
    if (!ID_RE.test(subId)) throw new LunaError(`invalid subagent id: ${JSON.stringify(subId)}`);
    const branch = opts.branch ?? null;
    const base = opts.base ?? null;
    if (branch !== null && !BRANCH_RE.test(branch)) {
      throw new LunaError(`not a subagent branch: ${JSON.stringify(branch)}`);
    }
    if (base !== null && !COMMIT_RE.test(base)) {
      throw new LunaError(`not a commit id: ${JSON.stringify(base)}`);
    }
    return this.locked(async () => {
      await this.pruneLocked();
      if (!CLEANED.has(this.gitDir)) {
        const keep = new Set(branch === null ? [] : [`refs/heads/${branch}`]);
        const active = opts.active ?? { subIds: new Set(), sessions: new Set() };
        await this.cleanupLocked({ active }, keep);
      }
      this.ensureHolder();
      const path = join(this.holder, subId) as AbsPath;
      if (branch !== null && base !== null && (await this.tip(branch)) !== null) {
        const added = await this.git(["worktree", "add", "-q", path, branch]);
        if (added.exitCode !== 0) {
          throw new LunaError(`git worktree add failed: ${detail(added)}`);
        }
        return { path, branch, base, subId };
      }
      const tree = await this.snapshot();
      if (tree === null)
        throw new LunaError("could not snapshot the working tree for the subagent");
      const commit = await this.git(["commit-tree", tree, "-m", "luna: subagent base"]);
      const head = strip(commit.output);
      if (commit.exitCode !== 0 || !COMMIT_RE.test(head)) {
        throw new LunaError(`git commit-tree failed: ${detail(commit)}`);
      }
      const fresh = `${BRANCH_PREFIX}${subId}`;
      const added = await this.git(["worktree", "add", "-q", "-b", fresh, path, head]);
      if (added.exitCode !== 0) {
        throw new LunaError(`git worktree add failed: ${detail(added)}`);
      }
      return { path, branch: fresh, base: head, subId };
    });
  }

  /**
   * Коммитит изменения субагента на его ветке, удаляет worktree и возвращает diffstat и
   * полный `diff --binary base branch`. Ни изменений, ни новых коммитов — ветка удаляется,
   * результат пустой. Сбой коммита — `WorktreeCommitError` (worktree и ветка остаются).
   */
  async finish(wt: Worktree, message: string): Promise<FinishResult> {
    // значения из записи раннера никогда не становятся опциями git
    if (!BRANCH_RE.test(wt.branch)) {
      throw new LunaError(`not a subagent branch: ${JSON.stringify(wt.branch)}`);
    }
    if (!COMMIT_RE.test(wt.base))
      throw new LunaError(`not a commit id: ${JSON.stringify(wt.base)}`);
    return this.locked(async () => {
      const admin = this.adminDir(wt);
      if (admin === null) {
        throw new WorktreeCommitError(
          wt.path,
          wt.branch,
          "the worktree is not registered in Luna's subagent repository",
        );
      }
      const inTree = { gitDir: admin, workTree: wt.path };
      const added = await this.git(["add", "-A"], inTree);
      if (added.exitCode !== 0) throw new WorktreeCommitError(wt.path, wt.branch, detail(added));
      const staged = await this.git(["diff", "--cached", "--quiet"], inTree);
      if (staged.exitCode !== 0 && staged.exitCode !== 1) {
        throw new WorktreeCommitError(wt.path, wt.branch, detail(staged));
      }
      if (staged.exitCode === 1) {
        // служебный коммит Luna: хуки и подпись выключены `gitHardening`, `--no-verify` — тоже
        const committed = await this.git(["commit", "--no-verify", "-qm", message], inTree);
        if (committed.exitCode !== 0) {
          throw new WorktreeCommitError(wt.path, wt.branch, detail(committed));
        }
      }
      const stat = await this.git(["diff", "--stat", wt.base, wt.branch]);
      const diff = await this.git(["diff", "--binary", wt.base, wt.branch], {
        maxOutput: DIFF_MAX_OUTPUT,
      });
      if (stat.exitCode !== 0 || diff.exitCode !== 0) {
        throw new WorktreeCommitError(wt.path, wt.branch, detail(stat) || detail(diff));
      }
      await this.removeWorktree(wt.path);
      const diffstat = strip(stat.output);
      if (!diffstat && (await this.tip(wt.branch)) === wt.base) {
        // нечего передать: пустая ветка luna/sub/* не остаётся
        await this.git(["update-ref", "-d", `refs/heads/${wt.branch}`]);
        return { diffstat: "", diff: "" };
      }
      if (diff.truncated) {
        throw new LunaError(
          `the subagent's diff is larger than 64 MiB; its changes are kept on branch ` +
            `${wt.branch} in Luna's subagent repository`,
        );
      }
      return { diffstat, diff: diff.output };
    });
  }

  /** `git diff --binary from to` в репозитории Luna (patch новых изменений после resume). */
  async diff(from: string, to: string): Promise<string> {
    for (const rev of [from, to]) {
      if (!REV_RE.test(rev)) throw new LunaError(`not a revision: ${JSON.stringify(rev)}`);
    }
    // под блокировкой: `resetRepo` переписывает админ-каталоги, которые `finish` удаляет
    return this.locked(async () => {
      const r = await this.git(["diff", "--binary", from, to], { maxOutput: DIFF_MAX_OUTPUT });
      if (r.exitCode !== 0) throw new LunaError(`git diff failed: ${detail(r)}`);
      if (r.truncated) throw new LunaError("the subagent's diff is larger than 64 MiB");
      return r.output;
    });
  }

  /**
   * Применяет одноразовую правку из репозитория Luna. Публичный patch не читается.
   * Как и у файловых инструментов, beginTurn/endTurn остаются обязанностью хоста.
   */
  async applyAssignment(input: ApplyAssignmentInput): Promise<void> {
    const { branch, base, tip, undo, turnId, signal, allowPath } = input;
    signal.throwIfAborted();
    if (!BRANCH_RE.test(branch) || !FULL_OID.test(base) || !FULL_OID.test(tip) || base === tip) {
      throw new LunaError("invalid assignment revisions");
    }
    if (!undo || undo.root !== this.root || !turnId) throw new LunaError("missing project undo");
    await this.locked(async () => {
      signal.throwIfAborted();
      if ((await undo.topTurn()) !== turnId) throw new LunaError("missing active undo turn");
      const tmp = mkdtempSync(join(this.base, "apply-"));
      try {
        const opts = {
          workTree: this.root,
          env: { GIT_INDEX_FILE: join(tmp, "index"), GIT_NO_REPLACE_OBJECTS: "1" },
        };
        const git = async (args: string[], input?: string, expected = 0) => {
          signal.throwIfAborted();
          const result = await this.git(args, {
            ...opts,
            signal,
            ...(input !== undefined && { input }),
            maxOutput: DIFF_MAX_OUTPUT,
          });
          signal.throwIfAborted();
          if (
            result.exitCode !== expected ||
            result.truncated ||
            result.output.includes("\uFFFD")
          ) {
            throw new LunaError("assignment conflict or unsupported Git change");
          }
          return result.output;
        };
        const checkBranch = async () => {
          const ref = `refs/heads/${branch}`;
          const head = await git([
            "for-each-ref",
            "--format=%(refname) %(objectname) %(objecttype) %(symref)",
            ref,
          ]);
          if (head.trim() !== `${ref} ${tip} commit`)
            throw new LunaError("assignment branch has changed");
        };
        await checkBranch();
        // У разового исполнителя ровно один коммит от исходного снимка.
        if ((await git(["rev-list", "--parents", "-1", tip, "--"])).trim() !== `${tip} ${base}`) {
          throw new LunaError("assignment base does not match the branch");
        }
        const revisions = ["--no-renames", base, tip, "--"];
        const changes = assignmentChanges(
          await git(["diff", "--raw", "--no-abbrev", "-z", ...revisions]),
        );
        const paths = changes.map(({ path }) => path);
        const authorize = async () => {
          checkAssignmentPaths(this.root, changes);
          // Игнорируемый путь не попадёт в снимок /undo.
          await git(["check-ignore", "--no-index", "--stdin", "-z"], `${paths.join("\0")}\0`, 1);
          for (const { path, status } of changes) {
            if (allowPath(path, status === "D" ? "delete" : "write_file") !== true) {
              throw new LunaError("assignment path not allowed");
            }
          }
          checkAssignmentPaths(this.root, changes);
        };
        await authorize();
        const patch = await git(["diff", "--binary", "--full-index", ...revisions]);
        const apply = ["apply", "--index", "--whitespace=nowarn"];
        await git(["read-tree", base]);
        // Доказываем полноту diff до обращения к рабочим файлам: применяем его
        // только к индексу и требуем совпадения всего дерева с ожидаемым tip.
        await git(["apply", "--cached", "--whitespace=nowarn"], patch);
        await git(["diff", "--cached", "--quiet", tip, "--"]);
        await git(["read-tree", base]);
        checkAssignmentPaths(this.root, changes);
        const existing = changes.filter((c) => c.status !== "A").map((c) => c.path);
        if (existing.length) {
          // Сверяем файл целиком, а не только контекст изменённого фрагмента.
          await git(
            ["--literal-pathspecs", "add", "-f", "--pathspec-from-file=-", "--pathspec-file-nul"],
            `${existing.join("\0")}\0`,
          );
          await git(["diff", "--cached", "--quiet", base, "--"]);
        }
        await git([...apply, "--check"], patch);
        await undo.withRecordedWrites(turnId, paths, {
          record: async () => {
            for (const change of changes) {
              signal.throwIfAborted();
              checkAssignmentPaths(this.root, [change]);
              await undo.beforeWrite(turnId, change.path);
            }
          },
          check: async () => {
            await checkBranch();
            await authorize();
            await git([...apply, "--check"], patch);
          },
          write: async () => {
            signal.throwIfAborted();
            // После начала записи не прерываем Git на половине набора файлов.
            const result = await this.git(apply, { ...opts, input: patch });
            if (result.exitCode !== 0) throw new LunaError("assignment conflict: git apply failed");
          },
        });
      } finally {
        rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
      }
    });
  }

  /** Коммит, на который указывает ветка, или `null`, если её нет. */
  async branchTip(branch: string): Promise<string | null> {
    if (!BRANCH_RE.test(branch)) return null;
    return this.locked(() => this.tip(branch));
  }

  private async tip(branch: string): Promise<string | null> {
    const r = await this.git(["rev-parse", "--verify", "-q", `refs/heads/${branch}^{commit}`]);
    const sha = strip(r.output);
    return r.exitCode === 0 && COMMIT_RE.test(sha) ? sha : null;
  }

  /** Забывает исчезнувшие worktree и удаляет незарегистрированные каталоги в `.luna/worktrees`. */
  async prune(): Promise<void> {
    await this.locked(() => this.pruneLocked());
  }

  private async pruneLocked(): Promise<void> {
    await this.git(["worktree", "prune"]);
    if (!isRealDir(this.holder) || !isRealDir(join(this.root, ".luna"))) return;
    const registered = await this.registered();
    // список не прочитан — живые worktree других процессов не трогаются
    if (registered === null) return;
    for (const name of readdirSync(this.holder)) {
      const path = join(this.holder, name);
      if (!isRealDir(path)) continue; // ссылки и patch-файлы не трогаются
      if (registered.paths.some((p) => sameDir(p, path))) continue;
      // сравнение путей могло не сработать (регистр, 8.3-имена): каталог, чья ветка
      // `luna/sub/<имя>` занята worktree, не удаляется никогда
      if (registered.branches.has(`refs/heads/${BRANCH_PREFIX}${name}`)) continue;
      rmSync(path, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  /** Зарегистрированные worktree репозитория Luna: пути и ветки (`refs/heads/...`). */
  private async registered(): Promise<{ paths: string[]; branches: Set<string> } | null> {
    const r = await this.git(["worktree", "list", "--porcelain"]);
    if (r.exitCode !== 0) return null;
    const paths: string[] = [];
    const branches = new Set<string>();
    for (const line of r.output.split("\n")) {
      if (line.startsWith("worktree ")) paths.push(line.slice("worktree ".length));
      else if (line.startsWith("branch ")) branches.add(line.slice("branch ".length));
    }
    return { paths, branches };
  }

  /** Админ-каталог worktree в репозитории Luna (его `gitdir` указывает на `<path>/.git`). */
  private adminDir(wt: Worktree): string | null {
    const admin = join(this.gitDir, "worktrees");
    if (!isRealDir(admin)) return null;
    const names = readdirSync(admin);
    const first = basename(wt.path);
    const ordered = names.includes(first) ? [first, ...names.filter((n) => n !== first)] : names;
    for (const name of ordered) {
      const dir = join(admin, name);
      if (!isRealDir(dir)) continue;
      let gitdir: string;
      try {
        gitdir = strip(readFileSync(join(dir, "gitdir"), "utf8"));
      } catch {
        continue;
      }
      if (gitdir && sameDir(gitdir, join(wt.path, ".git"))) return dir;
    }
    return null;
  }

  private async removeWorktree(path: string): Promise<void> {
    const removed = await this.git(["worktree", "remove", "--force", path]);
    if (removed.exitCode === 0 && lstatOrNull(path) === null) return;
    // например, файл держит другой процесс на Windows: удалить что можно и забыть worktree
    rmSync(path, { recursive: true, force: true, maxRetries: 3 });
    await this.git(["worktree", "prune"]);
  }

  /**
   * `.luna/worktrees` — настоящие каталоги проекта: через ссылку worktree ушёл бы наружу.
   * В нём `.gitignore` с `*`: ни patch-файлы, ни живые worktree не попадают в `git status`
   * пользователя. Пишется только если его нет, и никогда через ссылку (`wx` = `O_EXCL`).
   */
  private ensureHolder(): void {
    for (const dir of [join(this.root, ".luna"), this.holder]) {
      const st = lstatOrNull(dir);
      if (st === null) {
        mkdirSync(dir);
        continue;
      }
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new LunaError(`${dir} is a symlink or not a directory; remove it`);
      }
    }
    try {
      writeFileSync(join(this.holder, ".gitignore"), "*\n", { flag: "wx", mode: 0o644 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }

  /** Записывает рабочее дерево проекта в объект tree, не трогая индекс пользователя. */
  private async snapshot(): Promise<string | null> {
    const tmp = mkdtempSync(join(tmpdir(), "luna-sub-index-"));
    try {
      const opts = { workTree: this.root, env: { GIT_INDEX_FILE: join(tmp, "index") } };
      // код 1 — предупреждение «ignored paths» (`.luna` в .gitignore) при верном индексе
      const added = await this.git(
        ["-c", "add.ignoreErrors=false", "add", "-A", "--", ".", ...SNAPSHOT_EXCLUDES],
        opts,
      );
      if (added.exitCode !== 0 && added.exitCode !== 1) return null;
      const tree = await this.git(["write-tree"], opts);
      const sha = strip(tree.output);
      return tree.exitCode === 0 && COMMIT_RE.test(sha) ? sha : null;
    } finally {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  // -- уборка ------------------------------------------------------------------

  /**
   * Не чаще раза на процесс для репозитория (`force` — всё равно): ветки `luna/sub/*` и
   * patch-файлы старше `maxAgeDays` (14), кроме активных и зарегистрированных как worktree;
   * затем `git gc --auto` над репозиторием Luna. Возвращает удалённые имена. Сбой —
   * `console.warn`, а не исключение.
   */
  async cleanup(opts: CleanupOptions): Promise<CleanupResult> {
    return this.locked(() => this.cleanupLocked(opts, new Set()));
  }

  private async cleanupLocked(
    opts: CleanupOptions,
    keep: ReadonlySet<string>,
  ): Promise<CleanupResult> {
    const done: CleanupResult = { branches: [], patches: [] };
    if (!opts.force && CLEANED.has(this.gitDir)) return done;
    CLEANED.add(this.gitDir);
    const now = opts.now ?? Date.now();
    const cutoff = now - (opts.maxAgeDays ?? CLEANUP_MAX_AGE_DAYS) * DAY_MS;
    try {
      const refs = await this.git([
        "for-each-ref",
        "--format=%(refname) %(committerdate:unix)",
        `refs/heads/${BRANCH_PREFIX}`,
      ]);
      if (refs.exitCode !== 0) throw new LunaError(detail(refs));
      const registered = await this.registered();
      if (registered === null) throw new LunaError("git worktree list failed");
      const kept = new Set([
        ...keep,
        ...registered.branches,
        ...[...opts.active.subIds].map((id) => `refs/heads/${BRANCH_PREFIX}${id}`),
      ]);
      for (const line of refs.output.split("\n")) {
        const space = line.lastIndexOf(" ");
        if (space <= 0) continue;
        const ref = line.slice(0, space);
        const at = Number(line.slice(space + 1)) * 1000;
        if (kept.has(ref) || !Number.isFinite(at) || at >= cutoff) continue;
        const removed = await this.git(["update-ref", "-d", ref]);
        if (removed.exitCode === 0) done.branches.push(ref.slice("refs/heads/".length));
      }
      if (isRealDir(join(this.root, ".luna")) && isRealDir(this.holder)) {
        for (const name of readdirSync(this.holder)) {
          if (!name.endsWith(".patch")) continue;
          const session = name.endsWith(".new.patch")
            ? name.slice(0, -".new.patch".length)
            : name.slice(0, -".patch".length);
          if (opts.active.sessions.has(session)) continue;
          const path = join(this.holder, name);
          const st = lstatOrNull(path);
          if (st === null || !st.isFile() || st.mtimeMs >= cutoff) continue;
          unlinkSync(path);
          done.patches.push(name);
        }
      }
      await this.git(
        ["-c", "gc.auto=6700", "-c", "gc.autoDetach=false", "gc", "--auto", "--quiet"],
        { timeoutMs: GC_TIMEOUT_MS },
      );
    } catch (err) {
      console.warn(
        `luna: subagent cleanup failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return done;
  }
}
