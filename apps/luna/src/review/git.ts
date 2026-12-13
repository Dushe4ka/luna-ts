/** D4. Снимок рабочего дерева и публикация только по отдельному действию review. */
import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import {
  realpath as asyncRealpath,
  constants,
  copyFile,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AbsPath,
  gitEnv,
  gitHardening,
  isWithinReal,
  runArgv,
  userStateDir,
} from "@luna/core";
import type { Review, ReviewAction, ReviewQuery } from "@luna/protocol";

import { type Change, changes, diff, MAX_FILES, previews } from "./diff.ts";
import { historyReview } from "./history.ts";

type Env = Record<string, string | undefined>;
export interface TaskTree {
  workdir: string;
  projectRoot: string;
  branch: string;
  base: string;
  baseBranch: string;
}

// Только для временного индекса ревью. Git сам сохраняет отслеживаемые
// и подготовленные файлы, а явные правила проекта имеют приоритет.
const reviewExcludes = [
  // Finder, AppleDouble, служебные каталоги томов и архивов macOS.
  ".DS_Store",
  "._*",
  "!._*/",
  ".localized",
  ".LSOverride",
  ".apdisk",
  ".AppleDouble/",
  "__MACOSX/",
  ".Spotlight-V100/",
  ".fseventsd/",
  ".Trashes/",
  ".TemporaryItems/",
  ".DocumentRevisions-V100/",
  ".VolumeIcon.icns",
  // Папка может переехать с Windows на чувствительную к регистру ФС.
  ...["Thumbs.db", "ehthumbs.db", "ehthumbs_vista.db", "desktop.ini", "$RECYCLE.BIN/"].map((name) =>
    name.replace(/[a-z]/gi, (letter) => `[${letter.toLowerCase()}${letter.toUpperCase()}]`),
  ),
  // KDE, корзины, временные имена открытых файлов FUSE и NFS.
  ".directory",
  ".Trash/",
  ".Trash-[0-9]*/",
  ...[".fuse_hidden", ".nfs"].map((prefix) => `${prefix + "[0-9a-fA-F]".repeat(16)}*`),
  "",
].join("\n");

function runner(cwd: string, env: Env, extra: Env = {}) {
  const opts = {
    cwd: cwd as AbsPath,
    timeoutMs: 30000,
    stderr: "discard" as const,
    env: {
      ...gitEnv({ GIT_LITERAL_PATHSPECS: "1", GIT_NO_REPLACE_OBJECTS: "1" }, env),
      ...extra,
      LC_ALL: "C",
    },
  };
  const flags = [
    ...gitHardening(),
    "-c",
    "core.splitIndex=false",
    "-c",
    "core.untrackedCache=false",
    "-c",
    "core.sshCommand=ssh",
    "-c",
    "credential.helper=",
    "-c",
    "push.followTags=false",
    "-c",
    "push.gpgSign=false",
    "-c",
    "remote.origin.mirror=false",
  ];
  const run = (args: string[], maxOutput = 8000000, input?: string) =>
    runArgv(["git", ...flags, ...args], { ...opts, maxOutput, input });
  async function git(args: string[], input?: string) {
    const r = await run(args, 8000000, input);
    if (r.exitCode !== 0 || r.truncated) throw new Error("git_failed");
    return r.output;
  }
  const gh = (args: string[]) =>
    runArgv(["gh", ...args], {
      ...opts,
      env: {
        ...opts.env,
        GH_REPO: undefined,
        GH_HOST: "github.com",
        GH_PROMPT_DISABLED: "1",
        GH_NO_UPDATE_NOTIFIER: "1",
        GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
      },
    });
  return { run, git, gh };
}
export type Repo = ReturnType<typeof runner>;

// В Windows путь 8.3 и полное имя должны давать один ключ, как в toAbsPath.
async function realpath(path: string): Promise<string> {
  return process.platform === "win32" ? realpathSync.native(path) : asyncRealpath(path);
}

async function repository(root: string, env: Env) {
  const cwd = await realpath(root).catch(() => {
    throw new Error("not_git");
  });
  const repo = runner(cwd, env);
  const top = await repo.run(["rev-parse", "--show-toplevel"]);
  if (top.exitCode !== 0 || (await realpath(top.output.trimEnd())) !== cwd)
    throw new Error("not_git");
  // gitHardening выключает хуки и fsmonitor, но локальные filter.* могут запускать
  // команды даже при add и checkout. Не используем такие репозитории.
  const unsafe = await repo.run([
    "config",
    "--name-only",
    "--get-regexp",
    "^(filter\\..*\\.(clean|smudge|process)|core\\.(worktree|gitproxy)|remote\\.origin\\.(receivepack|proxy|vcs)|url\\..*\\.(insteadof|pushinsteadof))$",
  ]);
  if (unsafe.exitCode !== 1) throw new Error("git_failed");
  return { cwd, ...repo };
}

async function current(repo: Repo) {
  const head = await repo.run(["rev-parse", "--verify", "HEAD"]);
  const branch = (
    await repo.git(["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "HEAD")
  ).trim();
  return { head: head.exitCode === 0 ? head.output.trim() : "", branch };
}

export interface ReviewBase {
  branch: string;
  head: string;
  initialDirty: boolean;
}

const fullOid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

// Не сохраняем содержимое пользовательских файлов в истории сессии или Git.
// Сбой диагностики не должен мешать созданию обычного чата.
export async function captureReviewBase(
  workdir: string,
  env: Env,
): Promise<ReviewBase | undefined> {
  if (!(await stat(join(workdir, ".git")).catch(() => null))) return undefined;
  const repo = await repository(workdir, env);
  const { head, branch } = await current(repo);
  if (
    !head &&
    (branch === "HEAD" ||
      (await repo.run(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])).exitCode !== 1)
  )
    return undefined;
  const dir = await mkdtemp(join(tmpdir(), "luna-base-"));
  try {
    const excludes = join(dir, "review-excludes");
    await writeFile(excludes, reviewExcludes);
    const status = await repo.run(
      [
        "--no-optional-locks",
        "-c",
        `core.excludesFile=${excludes}`,
        "status",
        "--porcelain=v1",
        "-z",
        "--ignore-submodules=all",
        "--untracked-files=normal",
      ],
      8192,
    );
    return {
      head,
      branch,
      initialDirty: status.exitCode !== 0 || status.truncated || status.output.length > 0,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function createTaskTree(root: string, env: Env): Promise<TaskTree> {
  const repo = await repository(root, env);
  const { head: base, branch: baseBranch } = await current(repo);
  const id = randomUUID();
  const branch = `luna/task-${id}`;
  const dir = join(userStateDir(env), "worktrees");
  if (!base || isWithinReal(dir, repo.cwd)) throw new Error("worktree_failed");
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const workdir = join(await realpath(dir), id);
    await repo.git(["worktree", "add", "-b", branch, workdir, base]);
    return { workdir, projectRoot: repo.cwd, branch, base, baseBranch };
  } catch {
    throw new Error("worktree_failed");
  }
}

async function identity(cwd: string, env: Env, repo: Repo) {
  const global = runner(cwd, env, { GIT_CONFIG_GLOBAL: undefined });
  const overrides: Env = {};
  for (const field of ["name", "email"]) {
    const local = await repo.run(["config", "--get", `user.${field}`]);
    const result =
      local.exitCode === 1
        ? await global.run(["config", "--global", "--no-includes", "--get", `user.${field}`])
        : local;
    if (result.exitCode === 0 && !result.truncated && result.output.trim()) {
      for (const role of ["AUTHOR", "COMMITTER"])
        overrides[`GIT_${role}_${field.toUpperCase()}`] = result.output.trim();
    }
  }
  return runner(cwd, env, overrides);
}

async function checkIndex(repo: Repo) {
  const gitDir = (await repo.git(["rev-parse", "--absolute-git-dir"])).trimEnd();
  for (const marker of [
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "rebase-merge",
    "rebase-apply",
    "sequencer",
  ]) {
    if (await stat(join(gitDir, marker)).catch(() => null)) throw new Error("git_failed");
  }
  if (await repo.git(["ls-files", "--unmerged", "-z"])) throw new Error("git_failed");
}

async function indexBytes(path: string) {
  try {
    return await readFile(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error("git_failed");
  }
}

function fingerprint(data: Buffer | null) {
  return data === null ? "absent" : createHash("sha256").update(data).digest("hex");
}

// Формируем дерево коммита из HEAD и точных записей снимка. В копию настоящего
// индекса переносим те же записи под index.lock, сохраняя чужие staged-изменения.
async function commit(
  repo: Repo,
  build: Repo,
  locked: Repo,
  index: string,
  head: string,
  branch: string,
  staged: string,
  originalIndex: string,
  selected: Change[],
  message: string,
) {
  if (!selected.length) throw new Error("no_changes");
  const entries = selected.map((c) => c.entry).join("");
  await build.git(["read-tree", ...(head ? [head] : ["--empty"])]);
  await build.git(["update-index", "-z", "--index-info"], entries);
  const args = [...diff, "--raw", "--no-abbrev", "-z", ...(head ? [head] : []), "--"];
  const approved = new Set(selected.map((c) => c.path));
  // Замена каталога файлом не должна захватить невыбранные удаления.
  const actual = changes((await build.git(args)).split("\0"));
  if (actual.length !== approved.size || actual.some((c) => !approved.has(c.path)))
    throw new Error("review_changed");
  const tree = (await build.git(["write-tree"])).trim();
  const lock = `${index}.lock`;
  // Сначала захватываем lock, затем читаем индекс: copyFile с EXCL может
  // открыть старый inode до того, как другой процесс закончит rename.
  const handle = await open(lock, "wx", 0o600).catch(() => {
    throw new Error("git_failed");
  });
  try {
    const bytes = await indexBytes(index);
    if (fingerprint(bytes) !== originalIndex) throw new Error("review_changed");
    await handle.writeFile(
      bytes ?? (await readFile((await build.git(["rev-parse", "--git-path", "index"])).trimEnd())),
    );
    await handle.close();
    await checkIndex(repo);
    if (bytes && (await locked.git(args)) !== staged) throw new Error("review_changed");
    await locked.git(["update-index", "-z", "--index-info"], entries);
    const rest = (raw: string) =>
      changes(raw.split("\0"))
        .filter((c) => !approved.has(c.path))
        .map((c) => c.entry)
        .join("");
    if (rest(await locked.git(args)) !== rest(staged)) throw new Error("review_changed");
    const oid = (
      await repo.git(
        ["commit-tree", tree, ...(head ? ["-p", head] : []), "-F", "-"],
        `${message.trim()}\n`,
      )
    ).trim();
    if ((await current(repo)).branch !== branch) throw new Error("unsafe_branch");
    await repo.git([
      "update-ref",
      "-m",
      "Luna review",
      "HEAD",
      oid,
      head || "0".repeat(oid.length),
    ]);
    await rename(lock, index);
  } catch (error) {
    await handle.close();
    await rm(lock, { force: true });
    throw error;
  }
}

// Одного имени ветки недостаточно: .git в рабочей папке может указывать
// на другой репозиторий. Сверяем общий каталог и обратную ссылку worktree.
async function linkedToProject(repo: Repo, tree: TaskTree, env: Env) {
  try {
    const source = await repository(tree.projectRoot, env);
    const common = async (r: Repo) =>
      realpath(
        (await r.git(["rev-parse", "--path-format=absolute", "--git-common-dir"])).trimEnd(),
      );
    const admin = await realpath((await repo.git(["rev-parse", "--absolute-git-dir"])).trimEnd());
    const main = await common(source);
    if ((await common(repo)) !== main || !isWithinReal(admin, join(main, "worktrees")))
      return false;
    const backlink = (await readFile(join(admin, "gitdir"), "utf8")).trimEnd();
    return (await realpath(backlink)) === (await realpath(join(tree.workdir, ".git")));
  } catch {
    return false;
  }
}

async function origin(repo: Repo) {
  const remote = await repo.run(["remote", "get-url", "--push", "--all", "origin"]);
  if (remote.exitCode !== 0 || remote.truncated) return "";
  const url = remote.output.trim();
  return /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)[\w.-]+\/[\w.-]+$/.test(
    url,
  )
    ? url
    : "";
}

async function review(
  workdir: string,
  env: Env,
  tree?: TaskTree,
  input?: ReviewAction,
  query?: ReviewQuery,
  start?: ReviewBase,
): Promise<Review> {
  const repo = await repository(workdir, env);
  const { head, branch } = await current(repo);
  const index = (
    await repo.git(["rev-parse", "--path-format=absolute", "--git-path", "index"])
  ).trimEnd();
  const dir = await mkdtemp(join(tmpdir(), "luna-review-"));
  const temp = join(dir, "index");
  const objects = join(dir, "objects");
  const snapshot = runner(repo.cwd, env, { GIT_INDEX_FILE: temp, GIT_OBJECT_DIRECTORY: objects });
  try {
    const store = (
      await repo.git(["rev-parse", "--path-format=absolute", "--git-path", "objects"])
    ).trimEnd();
    if (/[\r\n]/.test(store)) throw new Error("git_failed");
    await mkdir(join(objects, "info"), { recursive: true });
    await writeFile(join(objects, "info", "alternates"), `${store}\n`);

    if (query && query.view !== "task")
      return await historyReview(snapshot, head, branch, Boolean(tree), query);
    await checkIndex(repo);
    const args = [...diff, "--raw", "--no-abbrev", "-z", ...(head ? [head] : []), "--"];
    const originalIndex = input?.action === "commit" ? fingerprint(await indexBytes(index)) : "";
    const staged = await repo.git(args);
    const indexed = changes(staged.split("\0"));
    // Копирование index меняет его mtime: Git может пропустить быструю
    // перезапись того же размера. Собираем индекс без кеша stat.
    await snapshot.git(["read-tree", ...(head ? [head] : ["--empty"])]);
    if (indexed.length)
      await snapshot.git(
        ["update-index", "-z", "--index-info"],
        indexed.map((c) => c.entry).join(""),
      );
    const excludes = join(dir, "review-excludes");
    await writeFile(excludes, reviewExcludes);
    await snapshot.git(["-c", `core.excludesFile=${excludes}`, "add", "-A", "--", "."]);
    if (query?.view === "task") {
      const base =
        start ?? (tree ? { head: tree.base, branch: tree.branch, initialDirty: false } : undefined);
      if (!base || typeof base.head !== "string" || (base.head !== "" && !fullOid.test(base.head)))
        throw new Error("review_base_missing");
      if (
        branch !== base.branch ||
        (base.head &&
          (!head ||
            (await repo.run(["merge-base", "--is-ancestor", base.head, head])).exitCode !== 0)) ||
        (tree && !(await linkedToProject(repo, tree, env)))
      )
        throw new Error("review_diverged");
      // Для задачи без первого коммита сравниваем с пустым деревом даже после первого коммита.
      const from =
        base.head ||
        (await snapshot.git(["hash-object", "-w", "-t", "tree", "--stdin"], "")).trim();
      const net = await snapshot.git([...diff, "--raw", "--no-abbrev", "-z", from, "--"]);
      return {
        branch,
        isolated: Boolean(tree),
        canPr: false,
        base: base.head,
        initialDirty: base.initialDirty,
        commits: head
          ? Number(
              await repo.git(["rev-list", "--count", base.head ? `${base.head}..${head}` : head]),
            )
          : 0,
        revision: createHash("sha256")
          .update(JSON.stringify(["task", branch, from, head, net]))
          .digest("hex"),
        ...(await previews(snapshot, from, changes(net.split("\0")))),
      };
    }
    const raw = await snapshot.git(args);
    const list = changes(raw.split("\0"));
    // Если рабочая копия совпадает с HEAD, изменение может быть только в индексе.
    const working = new Set(list.map((c) => c.path));
    const onlyStaged = indexed.filter((c) => !working.has(c.path));
    if (onlyStaged.length) {
      await snapshot.git(
        ["update-index", "-z", "--index-info"],
        onlyStaged.map((c) => c.entry).join(""),
      );
      list.push(...onlyStaged);
    }
    const safe =
      tree &&
      (await realpath(tree.workdir).catch(() => null)) === repo.cwd &&
      tree.branch === branch &&
      /^luna\/task-[a-f0-9-]+$/.test(branch) &&
      /^[a-f0-9]{40,64}$/.test(tree.base) &&
      (await linkedToProject(repo, tree, env)) &&
      (await repo.run(["merge-base", "--is-ancestor", tree.base, "HEAD"])).exitCode === 0;
    const commits = safe
      ? Number(await repo.git(["rev-list", "--count", `${tree.base}..HEAD`]))
      : 0;
    if (input && tree && !safe) throw new Error("unsafe_branch");
    const remote =
      safe && tree.baseBranch !== "HEAD" && !tree.baseBranch.startsWith("-")
        ? await origin(repo)
        : "";
    const prTarget = remote
      .replace(/^(?:https:\/\/|(?:ssh:\/\/)?git@)github\.com[/:]/, "")
      .replace(/\.git$/, "");
    const revision = createHash("sha256")
      .update(JSON.stringify([branch, head, raw, staged, remote, tree?.baseBranch]))
      .digest("hex");
    if (input && input.revision !== revision) throw new Error("review_changed");
    if (input?.action === "commit") {
      const paths = new Set(input.paths);
      const selected = list.slice(0, MAX_FILES).filter((c) => paths.has(c.path));
      if (!list.length) throw new Error("no_changes");
      if (selected.length !== paths.size) throw new Error("review_changed");
      const stagedEntries = new Map(indexed.map((c) => [c.path, c.entry]));
      if (selected.some((c) => stagedEntries.has(c.path) && stagedEntries.get(c.path) !== c.entry))
        throw new Error("staged_conflict");
      // Из временного хранилища забираем только одобренные объекты.
      for (const { oid } of selected) {
        const prefix = oid.slice(0, 2);
        const source = join(objects, prefix, oid.slice(2));
        if (!(await stat(source).catch(() => null))) continue;
        await mkdir(join(store, prefix), { recursive: true });
        await copyFile(source, join(store, prefix, oid.slice(2)), constants.COPYFILE_EXCL).catch(
          (e) => {
            if (e.code !== "EEXIST") throw new Error("git_failed");
          },
        );
      }
      await commit(
        await identity(repo.cwd, env, repo),
        runner(repo.cwd, env, { GIT_INDEX_FILE: temp }),
        runner(repo.cwd, env, { GIT_INDEX_FILE: `${index}.lock` }),
        index,
        head,
        branch,
        staged,
        originalIndex,
        selected,
        input.message,
      );
      return readReview(workdir, env, tree);
    }
    const canPr = Boolean(remote && commits && (await repo.gh(["--version"])).exitCode === 0);
    let prUrl: string | undefined;
    if (input?.action === "pr") {
      if (!tree || !safe) throw new Error("unsafe_branch");
      if (!commits) throw new Error("no_changes");
      if (!canPr) throw new Error("gh_unavailable");

      await repo.git([
        "-c",
        "protocol.ssh.allow=always",
        "-c",
        "protocol.https.allow=always",
        "-c",
        "credential.https://github.com.helper=!gh auth git-credential",
        "-c",
        "http.followRedirects=false",
        "push",
        "--no-follow-tags",
        "--recurse-submodules=no",
        "origin",
        `${head}:refs/heads/${branch}`,
      ]);
      const result = await repo.gh([
        "pr",
        "create",
        "--draft",
        "--repo",
        prTarget,
        "--base",
        tree.baseBranch,
        "--head",
        branch,
        "--title",
        input.title,
        "--body",
        input.body,
      ]);
      prUrl = result.output.trim();
      if (
        result.exitCode !== 0 ||
        result.truncated ||
        !prUrl.toLowerCase().startsWith(`https://github.com/${prTarget.toLowerCase()}/pull/`) ||
        !/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/.test(prUrl)
      )
        throw new Error("pr_failed_after_push");
    }
    return {
      branch,
      isolated: Boolean(tree),
      revision,
      commits,
      canPr,
      ...(prTarget && tree ? { prTarget, baseBranch: tree.baseBranch } : {}),
      ...(prUrl ? { prUrl } : {}),
      ...(await previews(snapshot, head, list)),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function readReview(
  workdir: string,
  env: Env,
  tree?: TaskTree,
  query?: ReviewQuery,
  start?: ReviewBase,
): Promise<Review> {
  return review(workdir, env, tree, undefined, query, start);
}
export function performReview(
  workdir: string,
  env: Env,
  input: ReviewAction,
  tree?: TaskTree,
): Promise<Review> {
  return review(workdir, env, tree, input);
}
