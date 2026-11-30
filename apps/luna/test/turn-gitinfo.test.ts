import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { runArgv, toAbsPath } from "@luna/core";
import {
  dirtyPaths,
  gitStatus,
  gitStatusResult,
  globalExcludesFile,
  isGitRepo,
  parsePorcelainZ,
} from "../src/turn/gitinfo.ts";

const HAS_GIT = Bun.which("git") !== null;
/** Настоящий git на любой ОС: только git и файлы, без sh-скриптов, FIFO и ссылок. */
const gitTest = test.skipIf(!HAS_GIT);
/** Только POSIX: вредные sh-хуки и маркеры, mkfifo, символические ссылки. */
const posixGitTest = test.skipIf(process.platform === "win32" || !HAS_GIT);

let home: string;
let gitEnvBase: Record<string, string | undefined>;
const ISOLATED = ["HOME", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL"] as const;
const savedEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "luna-gitinfo-home-"));
  writeFileSync(join(home, "gitconfig"), "");
  // gitinfo читает глобальный ignore пользователя — только из временного HOME
  for (const k of ISOLATED) savedEnv[k] = process.env[k];
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = home;
  process.env.GIT_CONFIG_GLOBAL = join(home, "gitconfig");
  // git самих тестов не читает настоящий ~/.gitconfig
  gitEnvBase = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t",
    // никакого фонового gc/maintenance: он пересоздаёт файлы в .git, пока тест их подменяет
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "gc.auto",
    GIT_CONFIG_VALUE_0: "0",
    GIT_CONFIG_KEY_1: "maintenance.auto",
    GIT_CONFIG_VALUE_1: "false",
  };
});
afterAll(() => {
  for (const k of ISOLATED) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  rmSync(home, { recursive: true, force: true });
});

let tmp: string;
let marks: string;
beforeEach(() => {
  tmp = toAbsPath(mkdtempSync(join(tmpdir(), "luna-gitinfo-")));
  marks = mkdtempSync(join(tmpdir(), "luna-gitinfo-marks-"));
});
afterEach(() => {
  for (const d of [tmp, marks]) rmSync(d, { recursive: true, force: true });
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const r = await runArgv(["git", ...args], {
    cwd: toAbsPath(cwd),
    timeoutMs: 30_000,
    env: gitEnvBase,
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.output}`);
  return r.output;
}
const write = (rel: string, data: string) => writeFileSync(join(tmp, rel), data);
const sorted = (xs: string[]) => [...xs].sort();

/** Команда, оставляющая маркер `name`. */
const leak = (name: string) => `touch '${join(marks, name)}'`;
const leaked = () => readdirSync(marks);

describe("isGitRepo / dirtyPaths (PY tests/test_gitinfo.py)", () => {
  // test_not_a_repo
  test("not a repo", async () => {
    expect(isGitRepo(tmp)).toBe(false);
    expect(await dirtyPaths(tmp)).toEqual([]);
    expect(await gitStatus(tmp)).toBeNull();
  });

  // test_dirty_detection
  gitTest("dirty detection", async () => {
    await git(tmp, "init", "-q");
    write("a.txt", "x");
    expect(isGitRepo(tmp)).toBe(true);
    expect((await dirtyPaths(tmp)).join(" ")).toContain("a.txt");
  });

  // test_dirty_paths_handles_a_rename_without_a_stray_arrow
  gitTest("a rename yields the new path without a stray arrow", async () => {
    await git(tmp, "init", "-q");
    write("old.txt", "content\n");
    await git(tmp, "add", "-A");
    await git(tmp, "commit", "-q", "-m", "init");
    renameSync(join(tmp, "old.txt"), join(tmp, "new.txt"));
    await git(tmp, "add", "-A");
    const paths = await dirtyPaths(tmp);
    expect(paths).toContain("new.txt");
    expect(paths.some((p) => p.includes(" -> "))).toBe(false);
    expect(paths).toEqual(["new.txt"]); // старый путь записи `-z` пропущен
  });

  // test_dirty_paths_handles_a_modified_tracked_file_as_the_first_entry
  gitTest("a modified tracked file as the first entry keeps its leading status space", async () => {
    await git(tmp, "init", "-q");
    write("a.txt", "v0\n");
    await git(tmp, "add", "-A");
    await git(tmp, "commit", "-q", "-m", "init");
    write("a.txt", "v1\n");
    expect(await dirtyPaths(tmp)).toEqual(["a.txt"]);
  });

  // test_dirty_paths_never_executes_shell_metacharacters_in_a_filename
  gitTest("shell metacharacters in a filename are never executed", async () => {
    await git(tmp, "init", "-q");
    const evil = "x$(touch PWNED).py";
    write(evil, "x\n");
    expect(await dirtyPaths(tmp)).toContain(evil);
    expect(readdirSync(tmp)).not.toContain("PWNED");
  });

  test("only the workdir itself counts as a repo root, not a parent (Python)", () => {
    mkdirSync(join(tmp, ".git"));
    mkdirSync(join(tmp, "sub"));
    expect(isGitRepo(tmp)).toBe(true);
    expect(isGitRepo(join(tmp, "sub"))).toBe(false);
  });
});

test("parsePorcelainZ: renames and copies skip their source path", () => {
  const out = " M a.txt\0R  new name.txt\0old name.txt\0C  c2\0c1\0?? dir/\0 D gone\0";
  expect(parsePorcelainZ(out)).toEqual(["a.txt", "new name.txt", "c2", "dir/", "gone"]);
  expect(parsePorcelainZ("")).toEqual([]);
});

/** Репозиторий со всеми видами изменений; вредный конфиг ставится после подготовки. */
async function mixedRepo(): Promise<string[]> {
  await git(tmp, "init", "-q");
  for (const name of ["a.txt", "old name.txt", "gone.txt", "ünï cödé.txt", "keep.txt"]) {
    write(name, `${name}\n`);
  }
  await git(tmp, "add", "-A");
  await git(tmp, "commit", "-q", "-m", "init");
  write("a.txt", "changed\n"); // " M"
  await git(tmp, "mv", "old name.txt", "new name.txt"); // "R "
  unlinkSync(join(tmp, "gone.txt")); // " D"
  write("staged new.txt", "s\n");
  await git(tmp, "add", "staged new.txt"); // "A "
  write("ünï cödé.txt", "édité\n"); // " M"
  write("un tracked ✓.txt", "u\n"); // "??"
  mkdirSync(join(tmp, "newdir"));
  write("newdir/inner.txt", "i\n"); // "?? newdir/" (untracked=normal, как Python)
  return [
    "a.txt",
    "gone.txt",
    "new name.txt",
    "newdir/",
    "staged new.txt",
    "un tracked ✓.txt",
    "ünï cödé.txt",
  ];
}

/** Всё, что git пользователя выполнил бы из `.git/config`, оставляет маркер. */
async function plantHostileConfig(): Promise<void> {
  const hooks = join(tmp, "myhooks");
  mkdirSync(hooks);
  for (const dir of [hooks, join(tmp, ".git", "hooks")]) {
    for (const name of ["post-index-change", "reference-transaction", "post-checkout"]) {
      const path = join(dir, name);
      writeFileSync(path, `#!/bin/sh\n${leak(`hook-${name}`)}\n`);
      chmodSync(path, 0o755);
    }
  }
  writeFileSync(join(tmp, ".git", "info", "attributes"), "* filter=x diff=y\n");
  write(".gitattributes", "* filter=x diff=y\n");
  const set = (key: string, value: string) => git(tmp, "config", key, value);
  await set("core.fsmonitor", `${leak("fsmonitor")}; true #`);
  await set("core.hooksPath", hooks);
  await set("filter.x.clean", `${leak("clean")}; cat`);
  await set("filter.x.smudge", `${leak("smudge")}; cat`);
  await set("filter.x.process", `sh -c "${leak("process")}"`);
  await set("filter.x.required", "true");
  await set("diff.y.textconv", `${leak("textconv")}; cat`);
  await set("diff.external", `${leak("external")}; true`);
  await set("core.untrackedCache", "true");
  await set("status.showUntrackedFiles", "no");
}

describe("dirtyPaths never runs git against the user's repository config", () => {
  posixGitTest("hostile .git/config: no marker, correct paths", async () => {
    const expected = await mixedRepo();
    await plantHostileConfig();
    const paths = await dirtyPaths(tmp);
    expect(leaked()).toEqual([]);
    expect(sorted(paths)).toEqual(sorted([...expected, ".gitattributes", "myhooks/"]));
  });

  posixGitTest("control: the user's own git status does run the planted config", async () => {
    await mixedRepo();
    await plantHostileConfig();
    await git(tmp, "status", "--porcelain").catch(() => "");
    expect(leaked().length).toBeGreaterThan(0);
  });

  posixGitTest("a submodule with a hostile config is not entered", async () => {
    const outside = mkdtempSync(join(tmpdir(), "luna-gitinfo-sub-"));
    try {
      await git(outside, "init", "-q");
      writeFileSync(join(outside, "s.txt"), "s\n");
      await git(outside, "add", ".");
      await git(outside, "commit", "-qm", "s");
      await git(tmp, "init", "-q");
      await git(tmp, "-c", "protocol.file.allow=always", "submodule", "add", "-q", outside, "sm");
      await git(tmp, "commit", "-qm", "sm");
      await git(join(tmp, "sm"), "config", "core.fsmonitor", `${leak("sub-fsmonitor")}; true #`);
      writeFileSync(join(tmp, "sm", "s.txt"), "changed\n");
      write("top.txt", "t\n");
      expect(await dirtyPaths(tmp)).toEqual(["top.txt"]);
      // сам подмодуль как workdir: `.git`-файл ведёт в `<предок>/.git/modules/sm`
      expect(await dirtyPaths(join(tmp, "sm"))).toEqual(["s.txt"]);
      expect(leaked()).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  posixGitTest("a linked worktree (.git file + commondir) with a hostile main config", async () => {
    await git(tmp, "init", "-q");
    write("a.txt", "a\n");
    await git(tmp, "add", ".");
    await git(tmp, "commit", "-qm", "a");
    const wt = join(mkdtempSync(join(tmpdir(), "luna-gitinfo-wt-")), "wt");
    try {
      await git(tmp, "worktree", "add", "-q", "-b", "side", wt);
      await git(tmp, "config", "core.fsmonitor", `${leak("wt-fsmonitor")}; true #`);
      writeFileSync(join(wt, "a.txt"), "changed\n");
      writeFileSync(join(wt, "b.txt"), "b\n");
      expect(isGitRepo(wt)).toBe(true);
      expect(sorted(await dirtyPaths(wt))).toEqual(["a.txt", "b.txt"]);
      expect(leaked()).toEqual([]);
    } finally {
      rmSync(join(wt, ".."), { recursive: true, force: true });
    }
  });

  gitTest("HEAD through packed-refs, a split index and a detached HEAD", async () => {
    await git(tmp, "init", "-q");
    write("a.txt", "a\n");
    write("b.txt", "b\n");
    await git(tmp, "add", ".");
    await git(tmp, "commit", "-qm", "a");
    await git(tmp, "pack-refs", "--all");
    await git(tmp, "update-index", "--split-index");
    write("a.txt", "changed\n");
    expect(await dirtyPaths(tmp)).toEqual(["a.txt"]);
    await git(tmp, "checkout", "-q", "--detach");
    expect(await dirtyPaths(tmp)).toEqual(["a.txt"]);
  });

  gitTest("a sha256 repository", async () => {
    await git(tmp, "init", "-q", "--object-format=sha256");
    write("a.txt", "a\n");
    await git(tmp, "add", ".");
    await git(tmp, "commit", "-qm", "a");
    write("a.txt", "changed\n");
    write("n.txt", "n\n");
    expect(await dirtyPaths(tmp)).toEqual(["a.txt", "n.txt"]);
  });

  gitTest("an unborn branch: staged files are added, nothing hangs", async () => {
    await git(tmp, "init", "-q");
    write("a.txt", "a\n");
    await git(tmp, "add", ".");
    write("b.txt", "b\n");
    expect(await dirtyPaths(tmp)).toEqual(["a.txt", "b.txt"]);
  });

  describe("what cannot be read safely is 'can't tell' (null), never a hang", () => {
    posixGitTest("HEAD replaced by a FIFO", async () => {
      await git(tmp, "init", "-q");
      write("a.txt", "a\n");
      unlinkSync(join(tmp, ".git", "HEAD"));
      await runArgv(["mkfifo", join(tmp, ".git", "HEAD")], {
        cwd: toAbsPath(tmp),
        timeoutMs: 5_000,
        env: process.env,
      });
      const started = Date.now();
      expect(await gitStatus(tmp)).toBeNull();
      expect(await dirtyPaths(tmp)).toEqual([]);
      expect(Date.now() - started).toBeLessThan(4_000);
    });

    posixGitTest("the index replaced by a FIFO", async () => {
      await git(tmp, "init", "-q");
      write("a.txt", "a\n");
      await git(tmp, "add", ".");
      unlinkSync(join(tmp, ".git", "index"));
      await runArgv(["mkfifo", join(tmp, ".git", "index")], {
        cwd: toAbsPath(tmp),
        timeoutMs: 5_000,
        env: process.env,
      });
      expect(await gitStatus(tmp)).toBeNull();
    });

    test("a .git file pointing nowhere", async () => {
      write(".git", "gitdir: /nonexistent/luna/gitdir\n");
      expect(isGitRepo(tmp)).toBe(true);
      expect(await gitStatus(tmp)).toBeNull();
    });

    gitTest("reftable / an unsafe ref name in HEAD", async () => {
      await git(tmp, "init", "-q");
      writeFileSync(join(tmp, ".git", "HEAD"), "ref: refs/heads/../../../../etc/passwd\n");
      expect(await gitStatus(tmp)).toBeNull();
      writeFileSync(join(tmp, ".git", "HEAD"), "ref: refs/heads/.invalid\n");
      expect(await gitStatus(tmp)).toBeNull();
    });

    gitTest("an unknown object format", async () => {
      await git(tmp, "init", "-q");
      await git(tmp, "config", "extensions.objectformat", "md5");
      expect(await gitStatus(tmp)).toBeNull();
    });
  });

  // git читает alternates пользователя: FIFO там держит git до таймаута — детерминированно,
  // в отличие от `timeoutMs: 1`, который быстрый git на Linux успевал обогнать
  posixGitTest("a status that times out is reported as a timeout, not as unreadable", async () => {
    await git(tmp, "init", "-q");
    write("a.txt", "a\n");
    await git(tmp, "add", ".");
    await git(tmp, "commit", "-qm", "a"); // status читает объекты HEAD — а с ними и alternates
    write("a.txt", "b\n");
    mkdirSync(join(tmp, ".git", "objects", "info"), { recursive: true });
    await runArgv(["mkfifo", join(tmp, ".git", "objects", "info", "alternates")], {
      cwd: toAbsPath(tmp),
      timeoutMs: 5_000,
      env: process.env,
    });
    expect(await gitStatusResult(tmp, { timeoutMs: 300 })).toBe("timeout");
  });

  gitTest("a status that does not time out reads the state; a bad HEAD is unreadable", async () => {
    await git(tmp, "init", "-q");
    write("a.txt", "a\n");
    expect(await gitStatusResult(tmp)).toEqual(["a.txt"]);
    writeFileSync(join(tmp, ".git", "HEAD"), "ref: refs/heads/../../evil\n");
    expect(await gitStatusResult(tmp)).toBe("unreadable");
    expect(await gitStatusResult(marks)).toBe("unreadable"); // не репозиторий
  });

  gitTest("the temporary repository is removed afterwards", async () => {
    await git(tmp, "init", "-q");
    write("a.txt", "a\n");
    const ours = () => readdirSync(tmpdir()).filter((n) => n.startsWith("luna-status-"));
    const before = ours();
    await dirtyPaths(tmp);
    expect(ours()).toEqual(before);
  });
});

describe("a planted .git never points status at another repository", () => {
  let other: string;
  beforeEach(async () => {
    other = mkdtempSync(join(tmpdir(), "luna-gitinfo-other-"));
    await git(other, "init", "-q");
    writeFileSync(join(other, "secret-name.txt"), "s\n");
    await git(other, "add", ".");
    await git(other, "commit", "-qm", "s");
  });
  afterEach(() => rmSync(other, { recursive: true, force: true }));

  gitTest("a .git file naming another repo's .git", async () => {
    write(".git", `gitdir: ${join(other, ".git")}\n`);
    expect(isGitRepo(tmp)).toBe(true);
    expect(await gitStatus(tmp)).toBeNull();
  });

  gitTest("a .git file naming another worktree's gitdir (no back-link to us)", async () => {
    const wt = join(other, "..", `${basename(other)}-wt`);
    try {
      await git(other, "worktree", "add", "-q", "-b", "w", wt);
      write(".git", `gitdir: ${join(other, ".git", "worktrees", basename(wt))}\n`);
      expect(await gitStatus(tmp)).toBeNull();
      expect(await gitStatus(wt)).toEqual([]); // настоящий worktree — со ссылкой назад
    } finally {
      rmSync(wt, { recursive: true, force: true });
    }
  });

  posixGitTest("a .git symlink to another repo", async () => {
    symlinkSync(join(other, ".git"), join(tmp, ".git"));
    expect(isGitRepo(tmp)).toBe(true); // Python `exists()` идёт по ссылке
    expect(await gitStatus(tmp)).toBeNull();
  });

  /** Свой репозиторий, у которого `.git/<name>` заменён ссылкой на то же в `other`. */
  async function linkInto(name: string): Promise<void> {
    await git(tmp, "init", "-q");
    write("mine.txt", "m\n");
    await git(tmp, "add", ".");
    await git(tmp, "commit", "-qm", "m");
    // переименование освобождает имя атомарно (rmSync каталога objects на macOS CI не всегда успевал)
    const own = join(tmp, ".git", name);
    if (existsSync(own)) renameSync(own, join(tmp, `${name}.moved`));
    symlinkSync(join(other, ".git", name), own);
  }
  const otherHead = async () => (await git(other, "rev-parse", "HEAD")).trim();

  posixGitTest("a symlinked objects dir with HEAD set to the other repo's commit", async () => {
    await linkInto("objects");
    writeFileSync(join(tmp, ".git", "HEAD"), `${await otherHead()}\n`);
    expect(await gitStatus(tmp)).toBeNull();
  });

  posixGitTest("symlinked objects + refs (HEAD stays a symbolic ref)", async () => {
    await linkInto("objects");
    rmSync(join(tmp, ".git", "refs"), { recursive: true, force: true });
    symlinkSync(join(other, ".git", "refs"), join(tmp, ".git", "refs"));
    expect(await gitStatus(tmp)).toBeNull();
  });

  posixGitTest("a symlinked refs dir alone", async () => {
    await linkInto("refs");
    expect(await gitStatus(tmp)).toBeNull();
  });

  posixGitTest("symlinked HEAD, index and packed-refs", async () => {
    await git(other, "pack-refs", "--all");
    for (const name of ["HEAD", "index", "packed-refs"]) {
      rmSync(tmp, { recursive: true, force: true });
      mkdirSync(tmp);
      await linkInto(name);
      // packed-refs читается, только когда loose ref нет
      if (name === "packed-refs") rmSync(join(tmp, ".git", "refs", "heads"), { recursive: true });
      expect(await gitStatus(tmp)).toBeNull();
    }
  });

  gitTest("commondir in a .git directory leading outside it is ignored", async () => {
    await git(tmp, "init", "-q");
    write("mine.txt", "m\n");
    writeFileSync(join(tmp, ".git", "commondir"), `${join(other, ".git")}\n`);
    expect(await dirtyPaths(tmp)).toEqual(["mine.txt"]);
  });
});

describe("the user's global ignore file (read as data, never git's config)", () => {
  afterEach(() => {
    rmSync(join(home, "git"), { recursive: true, force: true });
    writeFileSync(join(home, "gitconfig"), "");
  });

  gitTest("$XDG_CONFIG_HOME/git/ignore is honoured", async () => {
    await git(tmp, "init", "-q");
    write("a.log", "l\n");
    write("a.txt", "t\n");
    mkdirSync(join(home, "git"));
    writeFileSync(join(home, "git", "ignore"), "*.log\n");
    expect(await dirtyPaths(tmp)).toEqual(["a.txt"]);
  });

  gitTest("core.excludesFile from the global config, with ~ expanded", async () => {
    await git(tmp, "init", "-q");
    write("a.log", "l\n");
    write("a.tmp", "t\n");
    writeFileSync(join(home, "my-ignore"), "*.tmp\n");
    writeFileSync(
      join(home, "gitconfig"),
      `[core]\n\texcludesFile = ~/my-ignore\n\tfsmonitor = "${leak("global")}; true #"\n`,
    );
    expect(await dirtyPaths(tmp)).toEqual(["a.log"]);
    expect(leaked()).toEqual([]);
  });

  posixGitTest(
    "an in-project ignore file is refused even for a root given through a link",
    async () => {
      const link = join(home, "root-link");
      symlinkSync(tmp, link);
      try {
        const cfgDir = join(realpathSync(tmp), "cfg");
        mkdirSync(join(cfgDir, "git"), { recursive: true });
        writeFileSync(join(cfgDir, "git", "ignore"), "*\n");
        const env = { HOME: home, XDG_CONFIG_HOME: cfgDir };
        expect(await globalExcludesFile(link, env)).toBeUndefined();
        expect(await globalExcludesFile(tmp, { HOME: home, XDG_CONFIG_HOME: home })).toBe(
          join(home, "git", "ignore"),
        );
      } finally {
        unlinkSync(link);
      }
    },
  );

  posixGitTest("a FIFO or an in-project ignore file is not used, nothing hangs", async () => {
    await git(tmp, "init", "-q");
    write("a.log", "l\n");
    mkdirSync(join(home, "git"));
    await runArgv(["mkfifo", join(home, "git", "ignore")], {
      cwd: toAbsPath(home),
      timeoutMs: 5_000,
      env: process.env,
    });
    expect(await dirtyPaths(tmp)).toEqual(["a.log"]);
    write("proj-ignore", "*.log\n");
    writeFileSync(
      join(home, "gitconfig"),
      `[core]\n\texcludesFile = ${join(tmp, "proj-ignore")}\n`,
    );
    expect(sorted(await dirtyPaths(tmp))).toEqual(["a.log", "proj-ignore"]);
  });
});
