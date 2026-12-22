/**
 * Изоляция пишущих субагентов: worktree в собственном репозитории Luna (задача 4 фазы 6b).
 * Сценарии — по `test_subagents.py` Python-версии; репозиторий пользователя не используется.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import {
  type AbsPath,
  CLEANUP_MAX_AGE_DAYS,
  LunaError,
  renderResult,
  runArgv,
  runGit,
  SNAPSHOT_EXCLUDES,
  SubagentRepo,
  subagentResult,
  subagentStateDir,
  toAbsPath,
  tryFileLock,
  UndoJournal,
  WorktreeCommitError,
} from "@luna/core";

const HAS_GIT = Bun.which("git") !== null;
const gitTest = test.skipIf(!HAS_GIT);
// git на Windows-раннерах CI медленный: сценарии с несколькими worktree не укладываются в 5 с
setDefaultTimeout(30_000);
const IS_WIN = process.platform === "win32";
const DAY = 86_400_000;

let home: string;
const saved: Record<string, string | undefined> = {};
const setEnv = (env: Record<string, string>) => {
  for (const [k, v] of Object.entries(env)) {
    if (!(k in saved)) saved[k] = process.env[k];
    process.env[k] = v;
  }
};
beforeAll(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), "luna-wt-home-")));
  writeFileSync(join(home, "gitconfig"), "");
  setEnv({
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_STATE_HOME: join(home, "state"),
  });
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

let base: string;
let stateDir: string;
beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "luna-wt-")));
  stateDir = join(base, "state");
});
// Windows: процессы git могут ещё держать файлы (EBUSY) — повторы с паузой
afterEach(
  () => rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }),
  15_000,
);

/** git самого теста (над его временными каталогами), без глобального конфига пользователя. */
async function runTestGit(cwd: string, args: string[], input?: string) {
  return runArgv(
    // без фонового обслуживания: его `maintenance.lock` в `.git` ломал побайтную сверку дерева
    [
      "git",
      "-c",
      "user.email=t@t",
      "-c",
      "user.name=t",
      "-c",
      "commit.gpgSign=false",
      "-c",
      "maintenance.auto=false",
      "-c",
      "gc.auto=0",
      ...args,
    ],
    {
      cwd: cwd as AbsPath,
      timeoutMs: 60_000,
      env: { ...process.env },
      stderr: "separate",
      ...(input === undefined ? {} : { input }),
    },
  );
}

async function mustGit(cwd: string, args: string[]): Promise<string> {
  const r = await runTestGit(cwd, args);
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.output}${r.stderrText}`);
  return r.output;
}

/** Проект-git: `a.txt` закоммичен, `b.txt` изменён, `c.txt` новый, `node_modules/` игнорируется. */
async function makeGitProject(root: string): Promise<AbsPath> {
  mkdirSync(root, { recursive: true });
  await mustGit(root, ["init", "-q"]);
  writeFileSync(join(root, "a.txt"), "alpha\n");
  writeFileSync(join(root, "b.txt"), "bravo\n");
  writeFileSync(join(root, ".gitignore"), "node_modules/\n");
  await mustGit(root, ["add", "-A"]);
  await mustGit(root, ["commit", "-qm", "init"]);
  writeFileSync(join(root, "b.txt"), "edited\n");
  writeFileSync(join(root, "c.txt"), "charlie\n");
  mkdirSync(join(root, "node_modules"));
  writeFileSync(join(root, "node_modules", "x.js"), "ignored\n");
  return toAbsPath(root);
}

/** Map<относительный путь, sha256> всего дерева, включая `.git`. */
function treeState(root: string, opts: { skip?: string } = {}): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const rel = relative(root, path).split(sep).join("/");
      if (opts.skip && (rel === opts.skip || rel.startsWith(`${opts.skip}/`))) continue;
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(path);
      } catch (err) {
        // временный lock-файл git может исчезнуть между readdir и lstat
        if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw err;
      }
      if (st.isDirectory()) {
        // каталоги-предки пропускаемого пути (`.luna/`) создаёт сама Luna
        if (!opts.skip?.startsWith(`${rel}/`)) out.set(`${rel}/`, "dir");
        walk(path);
      } else {
        out.set(rel, createHash("sha256").update(readFileSync(path)).digest("hex"));
      }
    }
  };
  walk(root);
  return out;
}

function withoutWorktrees(state: Map<string, string>): Map<string, string> {
  return new Map(
    [...state].filter(([k]) => !k.startsWith(".luna/worktrees/") && k !== ".luna/worktrees/"),
  );
}

/** Копия проекта без состояния Luna. */
function copyProject(root: string): string {
  const copy = join(base, "copy");
  cpSync(root, copy, {
    recursive: true,
    filter: (src) => !relative(root, src).split(sep).join("/").startsWith(".luna"),
  });
  return copy;
}

/** Ветки `luna/sub/*` в репозитории Luna. */
async function lunaBranches(repo: SubagentRepo): Promise<string[]> {
  const r = await runGit(["for-each-ref", "--format=%(refname:short)", "refs/heads/luna/sub/"], {
    cwd: repo.root,
    gitDir: repo.gitDir,
    timeoutMs: 60_000,
    stderr: "discard",
  });
  return r.output.split("\n").filter(Boolean);
}

describe("SubagentRepo", () => {
  gitTest("a worktree child's files never reach the main tree or the user's .git", async () => {
    const root = await makeGitProject(join(base, "проект с пробелом"));
    const before = treeState(root);
    const repo = await SubagentRepo.open(root, { stateDir });
    const wt = await repo.create("abc12345");
    expect(wt.path).toBe(join(root, ".luna", "worktrees", "abc12345") as AbsPath);
    expect(wt.branch).toBe("luna/sub/abc12345");
    expect(readFileSync(join(wt.path, "b.txt"), "utf8")).toBe("edited\n");
    expect(readFileSync(join(wt.path, "a.txt"), "utf8")).toBe("alpha\n");
    expect(existsSync(join(wt.path, "c.txt"))).toBe(true);
    // файлы из .gitignore проекта в снимок не попадают
    expect(existsSync(join(wt.path, "node_modules"))).toBe(false);
    writeFileSync(join(wt.path, "new.txt"), "child\n");
    writeFileSync(join(wt.path, "a.txt"), "changed by child\n");
    expect(treeState(root, { skip: ".luna/worktrees" })).toEqual(withoutWorktrees(before));
    const { diffstat, diff } = await repo.finish(wt, "luna subagent x: t");
    expect(diffstat).toContain("new.txt");
    expect(diffstat).toContain("a.txt");
    expect(existsSync(wt.path)).toBe(false);
    expect(treeState(root, { skip: ".luna/worktrees" })).toEqual(withoutWorktrees(before));
    // репозиторий Luna — в каталоге состояния, не в проекте
    expect(repo.gitDir.startsWith(subagentStateDir(root, stateDir))).toBe(true);
    // patch применяется к копии проекта той командой, что подскажет результат
    const copy = copyProject(root);
    writeFileSync(join(copy, "x.patch"), diff);
    expect((await runTestGit(copy, ["apply", "--binary", "x.patch"])).exitCode).toBe(0);
    expect(readFileSync(join(copy, "new.txt"), "utf8")).toBe("child\n");
    expect(readFileSync(join(copy, "a.txt"), "utf8")).toBe("changed by child\n");
  });

  gitTest("a child without changes leaves no branch", async () => {
    const root = await makeGitProject(join(base, "p"));
    const repo = await SubagentRepo.open(root, { stateDir });
    const wt = await repo.create("empty1");
    expect(await repo.finish(wt, "m")).toEqual({ diffstat: "", diff: "" });
    expect(existsSync(wt.path)).toBe(false);
    expect(await repo.branchTip(wt.branch)).toBeNull();
    expect(await lunaBranches(repo)).toEqual([]);
  });

  gitTest("orphan worktree dirs are removed on the next create", async () => {
    const root = await makeGitProject(join(base, "p"));
    const orphan = join(root, ".luna", "worktrees", "stale");
    mkdirSync(orphan, { recursive: true });
    writeFileSync(join(orphan, "junk.txt"), "left over\n");
    const outside = join(base, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "keep\n");
    if (!IS_WIN) symlinkSync(outside, join(root, ".luna", "worktrees", "link"));
    writeFileSync(join(root, ".luna", "worktrees", "s1.patch"), "patch\n");
    const repo = await SubagentRepo.open(root, { stateDir });
    const wt = await repo.create("fresh");
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(wt.path)).toBe(true);
    // ссылки и patch-файлы не трогаются, цель ссылки — тем более
    if (!IS_WIN) expect(lstatSync(join(root, ".luna", "worktrees", "link")).isSymbolicLink());
    expect(existsSync(join(outside, "keep.txt"))).toBe(true);
    expect(existsSync(join(root, ".luna", "worktrees", "s1.patch"))).toBe(true);
    await repo.finish(wt, "m");
    expect(await lunaBranches(repo)).toEqual([]);
  });

  gitTest(
    "finish commits despite a failing hook and gpgsign in the user's global config",
    async () => {
      const root = await makeGitProject(join(base, "p"));
      const fakeHome = join(base, "home");
      const hooks = join(fakeHome, "hooks");
      mkdirSync(hooks, { recursive: true });
      writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      writeFileSync(join(hooks, "commit-msg"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      const gitconfig = join(fakeHome, ".gitconfig");
      writeFileSync(
        gitconfig,
        `[commit]\n\tgpgSign = true\n[gpg]\n\tprogram = false\n[core]\n\thooksPath = ${hooks.replaceAll("\\", "/")}\n`,
      );
      const prev = { HOME: process.env.HOME, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL };
      process.env.HOME = fakeHome;
      process.env.GIT_CONFIG_GLOBAL = gitconfig;
      try {
        const repo = await SubagentRepo.open(root, { stateDir });
        const wt = await repo.create("w1");
        writeFileSync(join(wt.path, "work.txt"), "precious\n");
        const { diffstat, diff } = await repo.finish(wt, "m");
        expect(diffstat).toContain("work.txt");
        expect(diff).toContain("precious");
        const shown = await runGit(["show", `${wt.branch}:work.txt`], {
          cwd: root,
          gitDir: repo.gitDir,
          timeoutMs: 60_000,
          stderr: "discard",
        });
        expect(shown.output).toBe("precious\n");
      } finally {
        for (const [k, v] of Object.entries(prev)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    },
  );

  gitTest("finish keeps the worktree and the branch when the commit fails", async () => {
    const root = await makeGitProject(join(base, "p"));
    const repo = await SubagentRepo.open(root, { stateDir });
    const wt = await repo.create("w2");
    writeFileSync(join(wt.path, "work.txt"), "precious\n");
    // сломанный объектный каталог: на месте каталога-веера для нового блоба — файл
    const blob = (
      await runArgv(["git", "hash-object", "--stdin"], {
        cwd: base as AbsPath,
        timeoutMs: 60_000,
        env: { ...process.env },
        stderr: "discard",
        input: "precious\n",
      })
    ).output.trim();
    const fan = join(repo.gitDir, "objects", blob.slice(0, 2));
    rmSync(fan, { recursive: true, force: true });
    writeFileSync(fan, "not a directory\n");
    let error: unknown;
    try {
      await repo.finish(wt, "m");
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(WorktreeCommitError);
    const e = error as WorktreeCommitError;
    expect(e).toBeInstanceOf(LunaError);
    expect(e.message).toStartWith("could not commit the subagent's changes (");
    expect(e.message).toEndWith(`; they are kept in the worktree ${wt.path} (branch ${wt.branch})`);
    expect(e.path).toBe(wt.path);
    expect(e.branch).toBe(wt.branch);
    expect(readFileSync(join(wt.path, "work.txt"), "utf8")).toBe("precious\n");
    expect(await lunaBranches(repo)).toContain(wt.branch);
  });

  gitTest(
    "two processes create and finish worktrees in one repo",
    async () => {
      const root = await makeGitProject(join(base, "p"));
      const worker = join(import.meta.dir, "fixtures", "worktree-locker.ts");
      const procs = ["a", "b"].map((name) =>
        runArgv([process.execPath, worker, "cycle", root, stateDir, name, "5"], {
          cwd: root,
          timeoutMs: 180_000,
          env: { ...process.env },
        }),
      );
      const results = await Promise.all(procs);
      expect(results.map((r) => [r.exitCode, r.output.trim()])).toEqual([
        [0, "ok"],
        [0, "ok"],
      ]);
      const repo = await SubagentRepo.open(root, { stateDir });
      expect((await lunaBranches(repo)).length).toBe(10);
    },
    200_000,
  );

  gitTest(
    "worktree bookkeeping waits for another process's lock",
    async () => {
      const root = await makeGitProject(join(base, "repo"));
      const repo = await SubagentRepo.open(root, { stateDir });
      await repo.prune(); // репозиторий Luna создан
      const marker = join(base, "done");
      const sentinel = join(repo.gitDir, "hooks", "lock-owner");
      writeFileSync(sentinel, "held");
      const release = tryFileLock(join(repo.gitDir, "luna-worktrees.lock"), { staleMs: 600_000 });
      expect(release).not.toBeNull();
      const worker = join(import.meta.dir, "fixtures", "worktree-locker.ts");
      const proc = runArgv([process.execPath, worker, "one", root, stateDir, marker], {
        cwd: root,
        timeoutMs: 60_000,
        env: { ...process.env },
      });
      await Bun.sleep(1500);
      const waited = !existsSync(marker);
      const intact = existsSync(sentinel);
      release?.();
      const r = await proc;
      expect(waited).toBe(true);
      expect(intact).toBe(true);
      expect(existsSync(sentinel)).toBe(false);
      expect([r.exitCode, r.output.trim()]).toEqual([0, "ok"]);
      expect(existsSync(marker)).toBe(true);
    },
    70_000,
  );

  gitTest("binary subagent changes apply with the hinted command", async () => {
    const root = await makeGitProject(join(base, "p"));
    const repo = await SubagentRepo.open(root, { stateDir });
    const wt = await repo.create("bin");
    const bytes = Buffer.from(Array.from({ length: 1024 }, (_, i) => i % 256));
    writeFileSync(join(wt.path, "blob.bin"), bytes);
    const { diffstat, diff } = await repo.finish(wt, "m");
    expect(diff).toContain("GIT binary patch");
    const patch = join(".luna", "worktrees", "child1.patch");
    writeFileSync(join(root, patch), diff);
    const hint = renderResult(
      subagentResult("x", true, "t", "", {
        branch: wt.branch,
        base: wt.base,
        diffstat,
        patch,
        gitProject: true,
      }),
    );
    expect(hint).toContain(`git apply --3way --binary ${patch}`);
    const r = await runTestGit(root, ["apply", "--3way", "--binary", patch]);
    expect(r.exitCode).toBe(0);
    expect(readFileSync(join(root, "blob.bin")).equals(bytes)).toBe(true);
  });

  gitTest("resume in a worktree continues the branch", async () => {
    const root = await makeGitProject(join(base, "p"));
    const repo = await SubagentRepo.open(root, { stateDir });
    const one = await repo.create("s1");
    writeFileSync(join(one.path, "a1.txt"), "one\n");
    expect((await repo.finish(one, "m1")).diffstat).toContain("a1.txt");
    const prevTip = await repo.branchTip(one.branch);
    expect(prevTip).not.toBeNull();
    const two = await repo.create("s2", { branch: one.branch, base: one.base });
    expect(two.branch).toBe(one.branch);
    expect(two.base).toBe(one.base);
    expect(two.subId).toBe("s2");
    expect(readFileSync(join(two.path, "a1.txt"), "utf8")).toBe("one\n");
    writeFileSync(join(two.path, "b1.txt"), "two\n");
    const { diffstat } = await repo.finish(two, "m2");
    expect(diffstat).toContain("a1.txt");
    expect(diffstat).toContain("b1.txt");
    const fresh = await repo.diff(prevTip ?? "", two.branch);
    expect(fresh).toContain("b1.txt");
    expect(fresh).not.toContain("a1.txt");
    expect(existsSync(join(root, "a1.txt"))).toBe(false);
    // продолжение без новых правок — ветка с прежними изменениями остаётся
    const three = await repo.create("s3", { branch: one.branch, base: one.base });
    expect((await repo.finish(three, "m3")).diffstat).toContain("a1.txt");
    expect(await repo.branchTip(one.branch)).not.toBeNull();
  });

  gitTest("a project without git gets a worktree too", async () => {
    const root = toAbsPath(join(base, "plain dir"));
    mkdirSync(root);
    writeFileSync(join(root, "f.txt"), "plain\n");
    const repo = await SubagentRepo.open(root, { stateDir });
    const wt = await repo.create("plain1");
    expect(readFileSync(join(wt.path, "f.txt"), "utf8")).toBe("plain\n");
    writeFileSync(join(wt.path, "f.txt"), "child\n");
    const { diff } = await repo.finish(wt, "m");
    expect(readFileSync(join(root, "f.txt"), "utf8")).toBe("plain\n");
    expect(existsSync(join(root, ".git"))).toBe(false);
    const copy = copyProject(root);
    writeFileSync(join(copy, "x.patch"), diff);
    expect((await runTestGit(copy, ["apply", "--binary", "x.patch"])).exitCode).toBe(0);
    expect(readFileSync(join(copy, "f.txt"), "utf8")).toBe("child\n");
  });

  gitTest("a project in a subfolder of a repository snapshots only the subfolder", async () => {
    const top = join(base, "top");
    mkdirSync(join(top, "sub"), { recursive: true });
    await mustGit(top, ["init", "-q"]);
    writeFileSync(join(top, "top.txt"), "top\n");
    writeFileSync(join(top, "sub", "inner.txt"), "inner\n");
    await mustGit(top, ["add", "-A"]);
    await mustGit(top, ["commit", "-qm", "init"]);
    const root = toAbsPath(join(top, "sub"));
    const before = treeState(top, { skip: "sub/.luna/worktrees" });
    const repo = await SubagentRepo.open(root, { stateDir });
    const wt = await repo.create("subdir1");
    expect(readFileSync(join(wt.path, "inner.txt"), "utf8")).toBe("inner\n");
    expect(existsSync(join(wt.path, "top.txt"))).toBe(false);
    writeFileSync(join(wt.path, "inner.txt"), "child\n");
    const { diffstat } = await repo.finish(wt, "m");
    expect(diffstat).toContain("inner.txt");
    expect(treeState(top, { skip: "sub/.luna/worktrees" })).toEqual(before);
  });

  test("missing git is an error on create", async () => {
    const root = toAbsPath(join(base, "nogit"));
    mkdirSync(root);
    const run: typeof runGit = async () => ({
      exitCode: null,
      output: "spawn git ENOENT",
      timedOut: false,
      aborted: false,
      truncated: false,
      startFailed: true,
    });
    const repo = await SubagentRepo.open(root, { stateDir, run });
    let error: unknown;
    try {
      await repo.create("x1");
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(LunaError);
    expect((error as Error).message).toStartWith("git is not available: ");
  });

  test("ids and branches that are not Luna's are refused", async () => {
    const root = toAbsPath(join(base, "ids"));
    mkdirSync(root);
    const repo = await SubagentRepo.open(root, { stateDir });
    await expect(repo.create("../evil")).rejects.toThrow(LunaError);
    await expect(repo.create("a\nb")).rejects.toThrow(LunaError);
    await expect(repo.create("ok1", { branch: "main", base: "abc" })).rejects.toThrow(LunaError);
  });

  test("the state directory inside the project is refused", async () => {
    const root = toAbsPath(join(base, "proj"));
    mkdirSync(root);
    await expect(SubagentRepo.open(root, { stateDir: join(root, "state") })).rejects.toThrow(
      LunaError,
    );
  });

  test("subagentStateDir hashes the real project path", () => {
    const a = subagentStateDir(join(base, "x"), stateDir);
    expect(a.startsWith(join(stateDir, "subagents"))).toBe(true);
    expect(a.slice(join(stateDir, "subagents").length + 1)).toMatch(/^[0-9a-f]{16}$/);
    expect(CLEANUP_MAX_AGE_DAYS).toBe(14);
    expect(SNAPSHOT_EXCLUDES).toEqual([":(exclude).luna/undo", ":(exclude).luna/worktrees"]);
  });
});

describe("cleanup", () => {
  /** Коммит в репозитории Luna со временем коммиттера `days` дней назад. */
  async function oldCommit(repo: SubagentRepo, days: number): Promise<string> {
    const at = Math.floor((Date.now() - days * DAY) / 1000);
    const opts = { cwd: repo.root, gitDir: repo.gitDir, timeoutMs: 60_000, stderr: "discard" };
    const tree = (
      await runGit(["mktree"], { ...opts, stderr: "discard", input: "" })
    ).output.trim();
    const commit = await runGit(["commit-tree", tree, "-m", "old"], {
      ...opts,
      stderr: "discard",
      env: { GIT_COMMITTER_DATE: `${at} +0000`, GIT_AUTHOR_DATE: `${at} +0000` },
    });
    return commit.output.trim();
  }
  async function setBranch(repo: SubagentRepo, branch: string, commit: string): Promise<void> {
    const r = await runGit(["update-ref", `refs/heads/${branch}`, commit], {
      cwd: repo.root,
      gitDir: repo.gitDir,
      timeoutMs: 60_000,
      stderr: "discard",
    });
    expect(r.exitCode).toBe(0);
  }

  gitTest("removes only old, inactive branches and patches; gc runs on Luna's repo", async () => {
    const root = await makeGitProject(join(base, "проект с пробелом"));
    const calls: { args: readonly string[]; gitDir: string }[] = [];
    const run: typeof runGit = (args, opts) => {
      calls.push({ args, gitDir: opts.gitDir });
      return runGit(args, opts);
    };
    const repo = await SubagentRepo.open(root, { stateDir, run });
    const held = await repo.create("held1");
    const fresh = await repo.create("fresh1");
    writeFileSync(join(fresh.path, "f.txt"), "f\n");
    await repo.finish(fresh, "m");
    const old = await oldCommit(repo, 15);
    await setBranch(repo, "luna/sub/old1", old);
    await setBranch(repo, "luna/sub/active1", old);
    await setBranch(repo, held.branch, old);

    const holder = join(root, ".luna", "worktrees");
    const stamp = (Date.now() - 15 * DAY) / 1000;
    for (const name of ["old.patch", "old.new.patch", "live.patch", "new.patch"]) {
      writeFileSync(join(holder, name), "p\n");
      if (name !== "new.patch") utimesSync(join(holder, name), stamp, stamp);
    }
    calls.length = 0;
    const removed = await repo.cleanup({
      now: Date.now(),
      active: { subIds: new Set(["active1"]), sessions: new Set(["live"]) },
      force: true,
    });
    expect(removed.branches).toEqual(["luna/sub/old1"]);
    expect(removed.patches.sort()).toEqual(["old.new.patch", "old.patch"]);
    expect((await lunaBranches(repo)).sort()).toEqual([
      "luna/sub/active1",
      "luna/sub/fresh1",
      "luna/sub/held1",
    ]);
    expect(
      readdirSync(holder)
        .filter((n) => n.endsWith(".patch"))
        .sort(),
    ).toEqual(["live.patch", "new.patch"]);
    const gc = calls.filter((c) => c.args.includes("gc"));
    expect(gc.length).toBe(1);
    expect(gc[0]?.gitDir).toBe(repo.gitDir);
    expect(gc[0]?.args).toContain("--auto");
    // git над `.git` пользователя не запускается вовсе
    expect(calls.every((c) => !c.gitDir.startsWith(join(root, ".git")))).toBe(true);
    await repo.finish(held, "m");
  });

  gitTest("create cleans up at most once per process for a repository", async () => {
    const root = await makeGitProject(join(base, "p"));
    const calls: (readonly string[])[] = [];
    const run: typeof runGit = (args, opts) => {
      calls.push(args);
      return runGit(args, opts);
    };
    const repo = await SubagentRepo.open(root, { stateDir, run });
    await repo.prune();
    await setBranch(repo, "luna/sub/old2", await oldCommit(repo, 20));
    const one = await repo.create("c1");
    expect(await lunaBranches(repo)).toEqual(["luna/sub/c1"]);
    const sweeps = () => calls.filter((a) => a.includes("for-each-ref")).length;
    expect(sweeps()).toBe(1);
    await repo.finish(one, "m");
    await setBranch(repo, "luna/sub/old3", await oldCommit(repo, 20));
    const two = await repo.create("c2");
    expect(sweeps()).toBe(1);
    expect(await lunaBranches(repo)).toContain("luna/sub/old3");
    // без force повторная уборка тоже ничего не делает
    expect(await repo.cleanup({ active: { subIds: new Set(), sessions: new Set() } })).toEqual({
      branches: [],
      patches: [],
    });
    await repo.finish(two, "m");
  });

  gitTest("the branch being resumed is never cleaned up", async () => {
    const root = await makeGitProject(join(base, "p"));
    const repo = await SubagentRepo.open(root, { stateDir });
    await repo.prune();
    const old = await oldCommit(repo, 30);
    await setBranch(repo, "luna/sub/r1", old);
    // первый create процесса для этого репозитория — с уборкой; продолжаемую ветку она не трогает
    const again = await repo.create("r2", { branch: "luna/sub/r1", base: old });
    expect(again.branch).toBe("luna/sub/r1");
    expect(await repo.branchTip("luna/sub/r1")).toBe(old);
    await repo.finish(again, "m");
  });
});

describe("fix round 1", () => {
  gitTest("diff and branchTip run safely while another worktree is finished", async () => {
    const root = await makeGitProject(join(base, "p"));
    const repo = await SubagentRepo.open(root, { stateDir });
    const kept = await repo.create("keep1");
    writeFileSync(join(kept.path, "k.txt"), "k\n");
    const { diffstat } = await repo.finish(kept, "m");
    expect(diffstat).toContain("k.txt");
    const wts = await Promise.all(["g1", "g2", "g3"].map((id) => repo.create(id)));
    for (const wt of wts) writeFileSync(join(wt.path, `${wt.subId}.txt`), "x\n");
    const readers = Array.from({ length: 12 }, (_, i) =>
      i % 2 === 0 ? repo.branchTip(kept.branch) : repo.diff(kept.base, kept.branch),
    );
    const results = await Promise.all([...wts.map((wt) => repo.finish(wt, "m")), ...readers]);
    for (const [i, wt] of wts.entries()) {
      expect((results[i] as { diffstat: string }).diffstat).toContain(`${wt.subId}.txt`);
      expect(existsSync(wt.path)).toBe(false);
      expect(existsSync(join(repo.gitDir, "worktrees", wt.subId))).toBe(false);
    }
    for (const r of results.slice(wts.length)) expect(r).not.toBeNull();
    // без забытых временных файлов в админ-каталогах
    const admin = join(repo.gitDir, "worktrees");
    expect(existsSync(admin) ? readdirSync(admin) : []).toEqual([]);
  });

  gitTest("finish refuses a base or branch that would be a git option", async () => {
    const root = await makeGitProject(join(base, "p"));
    const repo = await SubagentRepo.open(root, { stateDir });
    const wt = await repo.create("opt1");
    writeFileSync(join(wt.path, "w.txt"), "w\n");
    await expect(repo.finish({ ...wt, base: "--output=x" }, "m")).rejects.toThrow(LunaError);
    await expect(repo.finish({ ...wt, branch: "--output=x" }, "m")).rejects.toThrow(LunaError);
    expect(existsSync(join(root, "x"))).toBe(false);
    expect(existsSync(wt.path)).toBe(true);
    expect((await repo.finish(wt, "m")).diffstat).toContain("w.txt");
  });

  gitTest("prune keeps a dir whose branch is checked out even if paths do not match", async () => {
    const root = await makeGitProject(join(base, "p"));
    // `worktree list` с путями, которые не совпадают с каталогами (как при другом регистре)
    const run: typeof runGit = async (args, opts) => {
      const r = await runGit(args, opts);
      if (!args.includes("list")) return r;
      return { ...r, output: r.output.replaceAll("worktree ", "worktree /elsewhere") };
    };
    const repo = await SubagentRepo.open(root, { stateDir, run });
    const wt = await repo.create("live1");
    writeFileSync(join(wt.path, "w.txt"), "w\n");
    await repo.prune();
    expect(readFileSync(join(wt.path, "w.txt"), "utf8")).toBe("w\n");
    expect((await repo.finish(wt, "m")).diffstat).toContain("w.txt");
  });
});

describe("SubagentRepo.applyAssignment", () => {
  async function proposal(root: AbsPath, edit: (dir: string) => void) {
    const repo = await SubagentRepo.open(root, { stateDir });
    const wt = await repo.create("author");
    edit(wt.path);
    await repo.finish(wt, "assignment");
    const tip = await repo.branchTip(wt.branch);
    if (!tip) throw new Error("missing proposal");
    const undo = await UndoJournal.open(root, "parent", { stateDir });
    const controller = new AbortController();
    const input = {
      branch: wt.branch,
      base: wt.base,
      tip,
      undo,
      turnId: "turn",
      signal: controller.signal,
      allowPath: () => true,
    };
    return { repo, controller, input };
  }

  gitTest(
    "применяет только base → tip, сохраняет чужие правки и позволяет реальный undo",
    async () => {
      const root = await makeGitProject(join(base, "мой проект"));
      const originalGit = treeState(join(root, ".git"));
      const { repo, input } = await proposal(root, (dir) => {
        writeFileSync(join(dir, "b.txt"), "author\n");
        rmSync(join(dir, "c.txt"));
        mkdirSync(join(dir, "src"));
        writeFileSync(join(dir, "src", "отчёт 1.txt"), "готово\n");
      });
      writeFileSync(join(root, ".luna", "worktrees", "author.patch"), "invalid");
      writeFileSync(join(root, "a.txt"), "user\n");
      const before = treeState(root);
      await input.undo.beginTurn(input.turnId);
      const checked = new Set<string>();
      await repo.applyAssignment({
        ...input,
        allowPath: (path, op) => {
          checked.add(`${op} ${path}`);
          return true;
        },
      });
      await input.undo.endTurn(input.turnId);
      expect(checked).toEqual(
        new Set(["write_file b.txt", "delete c.txt", "write_file src/отчёт 1.txt"]),
      );
      expect(readFileSync(join(root, "b.txt"), "utf8")).toBe("author\n");
      expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("user\n");
      expect(existsSync(join(root, "c.txt"))).toBe(false);
      expect(readFileSync(join(root, "src", "отчёт 1.txt"), "utf8")).toBe("готово\n");
      expect(treeState(join(root, ".git"))).toEqual(originalGit);
      expect((await input.undo.undo())?.note).toBe("files restored");
      expect(readFileSync(join(root, "b.txt"), "utf8")).toBe("edited\n");
      expect(readFileSync(join(root, "c.txt"), "utf8")).toBe("charlie\n");
      expect(existsSync(join(root, "src", "отчёт 1.txt"))).toBe(false);
      before.set("src/", "dir");
      expect(treeState(root)).toEqual(before);
    },
  );

  gitTest("конфликт вне изменённого фрагмента исключает весь набор правок", async () => {
    const root = await makeGitProject(join(base, "p"));
    const lines = "one\ntwo\nthree\nfour\nfive\nsix\n";
    writeFileSync(join(root, "b.txt"), lines);
    const { repo, input } = await proposal(root, (dir) => {
      writeFileSync(join(dir, "b.txt"), lines.replace("one", "new"));
      writeFileSync(join(dir, "added"), "new");
    });
    writeFileSync(join(root, "b.txt"), lines.replace("six", "user"));
    await input.undo.beginTurn(input.turnId);
    const before = treeState(root);
    await expect(repo.applyAssignment(input)).rejects.toThrow(/conflict/i);
    expect(treeState(root)).toEqual(before);
  });

  gitTest("проверяет ticket, разрешение удаления, сигнал и наличие pre до записи", async () => {
    const root = await makeGitProject(join(base, "p"));
    const { repo, input, controller } = await proposal(root, (dir) => {
      writeFileSync(join(dir, "a.txt"), "new");
      rmSync(join(dir, "c.txt"));
    });
    const before = treeState(root);
    await expect(repo.applyAssignment(input)).rejects.toThrow(/undo/i);
    await input.undo.beginTurn(input.turnId);
    for (const bad of [
      { branch: "main" },
      { branch: "luna/sub/unknown" },
      { tip: input.base },
      { base: input.tip },
    ]) {
      await expect(repo.applyAssignment({ ...input, ...bad })).rejects.toThrow(LunaError);
    }
    await expect(
      repo.applyAssignment({ ...input, allowPath: (_, op) => op !== "delete" }),
    ).rejects.toThrow(LunaError);
    const journal = join(input.undo.dir, "journal.json");
    const data = JSON.parse(readFileSync(journal, "utf8"));
    delete data.turns[0].pre_tree;
    writeFileSync(journal, JSON.stringify(data));
    await expect(repo.applyAssignment(input)).rejects.toThrow(/undo/i);
    await input.undo.beginTurn("next");
    controller.abort();
    await expect(repo.applyAssignment({ ...input, turnId: "next" })).rejects.toThrow();
    expect(treeState(root)).toEqual(before);
  });

  gitTest("по файловому журналу можно отменить применение в проекте без Git", async () => {
    const root = toAbsPath(join(base, "plain"));
    mkdirSync(root);
    writeFileSync(join(root, "existing"), "before");
    const { repo, input } = await proposal(root, (dir) => {
      writeFileSync(join(dir, "existing"), "after");
      writeFileSync(join(dir, "new"), "create");
    });
    expect(input.undo.isGit).toBe(false);
    await input.undo.beginTurn(input.turnId);
    await repo.applyAssignment(input);
    expect(readFileSync(join(root, "existing"), "utf8")).toBe("after");
    await input.undo.endTurn(input.turnId);
    await input.undo.undo();
    expect(readFileSync(join(root, "existing"), "utf8")).toBe("before");
    expect(existsSync(join(root, "new"))).toBe(false);
  });

  for (const name of [".luna.toml", ".LUNA", ".gitmodules"]) {
    gitTest(`не меняет файл управления ${name}`, async () => {
      const root = await makeGitProject(join(base, "p"));
      const { repo, input } = await proposal(root, (dir) =>
        writeFileSync(join(dir, name), "test\n"),
      );
      await input.undo.beginTurn(input.turnId);
      const before = treeState(root);
      await expect(repo.applyAssignment(input)).rejects.toThrow(LunaError);
      expect(treeState(root)).toEqual(before);
    });
  }

  test.skipIf(!HAS_GIT || IS_WIN)(
    "отказывает и для ссылки из ветки, и при подмене каталога в проекте",
    async () => {
      const root = await makeGitProject(join(base, "p"));
      const link = await proposal(root, (dir) => symlinkSync("a.txt", join(dir, "link")));
      await link.input.undo.beginTurn(link.input.turnId);
      await expect(link.repo.applyAssignment(link.input)).rejects.toThrow(LunaError);
      expect(existsSync(join(root, "link"))).toBe(false);
      const root2 = await makeGitProject(join(base, "other"));
      const { repo, input } = await proposal(root2, (dir) => {
        mkdirSync(join(dir, "src"));
        writeFileSync(join(dir, "src", "new"), "unsafe");
      });
      symlinkSync(base, join(root2, "src"));
      await input.undo.beginTurn(input.turnId);
      await expect(repo.applyAssignment(input)).rejects.toThrow(LunaError);
      expect(existsSync(join(base, "new"))).toBe(false);
    },
  );

  gitTest("отмена внутри beforeWrite оставляет все файлы без изменений", async () => {
    const root = await makeGitProject(join(base, "p"));
    const { repo, input, controller } = await proposal(root, (dir) =>
      writeFileSync(join(dir, "a.txt"), "changed"),
    );
    await input.undo.beginTurn(input.turnId);
    const record = input.undo.beforeWrite.bind(input.undo);
    input.undo.beforeWrite = async (turn, path) => {
      await record(turn, path);
      controller.abort();
    };
    await expect(repo.applyAssignment(input)).rejects.toThrow();
    expect(controller.signal.aborted).toBe(true);
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("alpha\n");
  });

  for (const change of ["branch", "ignore", "content", "permission", "missing record"]) {
    gitTest(`повторная проверка после beforeWrite: ${change}`, async () => {
      const root = await makeGitProject(join(base, "p"));
      const { repo, input } = await proposal(root, (dir) => {
        writeFileSync(join(dir, "b.txt"), "author\n");
        writeFileSync(join(dir, "new.txt"), "created\n");
      });
      await input.undo.beginTurn(input.turnId);
      const record = input.undo.beforeWrite.bind(input.undo);
      let allowed = true;
      input.undo.beforeWrite = async (turn, path) => {
        if (change === "missing record" && path === "b.txt") return;
        await record(turn, path);
        if (path !== "new.txt") return;
        if (change === "branch") {
          const moved = await runGit(["update-ref", `refs/heads/${input.branch}`, input.base], {
            cwd: root,
            gitDir: repo.gitDir,
            timeoutMs: 10000,
          });
          expect(moved.exitCode).toBe(0);
        }
        if (change === "ignore") writeFileSync(join(root, ".gitignore"), "new.txt\n");
        if (change === "content") writeFileSync(join(root, "b.txt"), "user\n");
        if (change === "permission") allowed = false;
      };
      await expect(repo.applyAssignment({ ...input, allowPath: () => allowed })).rejects.toThrow(
        LunaError,
      );
      expect(existsSync(join(root, "new.txt"))).toBe(false);
      // Отказавшая правка не должна сделать чужое изменение частью /undo.
      await input.undo.endTurn(input.turnId);
      await input.undo.undo();
      expect(readFileSync(join(root, "b.txt"), "utf8")).toBe(
        change === "content" ? "user\n" : "edited\n",
      );
    });
  }

  gitTest("не применяет неполный diff, даже если он корректен для git apply", async () => {
    const root = await makeGitProject(join(base, "p"));
    const { input } = await proposal(root, (dir) => {
      writeFileSync(join(dir, "a.txt"), "new a\n");
      writeFileSync(join(dir, "b.txt"), "new b\n");
    });
    await input.undo.beginTurn(input.turnId);
    const before = treeState(root);
    const broken = await SubagentRepo.open(root, {
      stateDir,
      run: async (args, opts) => {
        const result = await runGit(args, opts);
        if (args.includes("diff") && args.includes("--binary")) {
          result.output = result.output.slice(0, result.output.indexOf("diff --git a/b.txt"));
        }
        return result;
      },
    });
    await expect(broken.applyAssignment(input)).rejects.toThrow(LunaError);
    expect(treeState(root)).toEqual(before);
  });
});
