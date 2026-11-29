import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type AbsPath,
  gcUndo,
  gitEnv,
  gitHardening,
  runArgv,
  runGit,
  toAbsPath,
  UndoDisabled,
  UndoJournal,
  undoStateDir,
} from "@luna/core";

// Репозиторий с «вредной» конфигурацией: всё, что git мог бы выполнить, пишет своё
// окружение в файл-маркер. Git самой Luna не должен запускать ничего из этого и не должен
// читать или писать что-либо вне проекта.
const HAS_GIT = Bun.which("git") !== null;
/** Настоящий git на любой ОС: только git и файлы, без sh-скриптов и ссылок. */
const gitTest = test.skipIf(!HAS_GIT);
/** Только POSIX: вредные sh-скрипты и хуки-маркеры, `/bin/sh`, символические ссылки. */
const posixGitTest = test.skipIf(process.platform === "win32" || !HAS_GIT);

const SECRET = "sk-git-leak";
const ENV: Record<string, string> = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
  OPENAI_API_KEY: SECRET,
};
let home: string;
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "luna-git-home-"));
  writeFileSync(join(home, "gitconfig"), "");
  const env = {
    ...ENV,
    GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
    XDG_CONFIG_HOME: home,
    XDG_STATE_HOME: join(home, "state"),
  };
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(home, { recursive: true, force: true });
});

let tmp: AbsPath;
let marks: string;
/** Каталоги вне проекта: скрипты атакующего, «хостовые» файлы, чужие репозитории. */
let outside: string;
let state: string;
beforeEach(() => {
  tmp = toAbsPath(mkdtempSync(join(tmpdir(), "luna-git-hard-")));
  marks = mkdtempSync(join(tmpdir(), "luna-git-marks-"));
  outside = mkdtempSync(join(tmpdir(), "luna-git-outside-"));
  state = mkdtempSync(join(tmpdir(), "luna-git-state-"));
});
afterEach(() => {
  for (const d of [tmp, marks, outside, state]) rmSync(d, { recursive: true, force: true });
});

/** Команда, оставляющая маркер `name` со своим окружением. */
const leak = (name: string) => `env > '${join(marks, name)}'`;
const leaked = () => readdirSync(marks);
/** Исполняемый скрипт вне проекта: маркер `name`, затем `cat` (как фильтр). */
function script(name: string): string {
  const path = join(outside, `evil-${name}.sh`);
  writeFileSync(path, `#!/bin/sh\n${leak(name)}\ncat "$@" 2>/dev/null\n`);
  chmodSync(path, 0o755);
  return path;
}

async function sh(command: string, cwd: string = tmp): Promise<string> {
  const r = await runArgv(["/bin/sh", "-c", command], {
    cwd: toAbsPath(cwd),
    timeoutMs: 30_000,
    env: process.env,
  });
  if (r.exitCode !== 0) throw new Error(`${command}: ${r.output}`);
  return r.output;
}
/** git напрямую, без оболочки (работает и на Windows). */
async function gitIn(cwd: string, ...args: string[]): Promise<string> {
  const r = await runArgv(["git", ...args], {
    cwd: toAbsPath(cwd),
    timeoutMs: 30_000,
    env: process.env,
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.output}`);
  return r.output;
}
const git = (...args: string[]) => gitIn(tmp, ...args);

async function repo(): Promise<void> {
  await git("init", "-q");
  writeFileSync(join(tmp, "a.txt"), "one\n");
  await git("add", ".");
  await git("commit", "-qm", "init");
}

/** Подмодуль `sm` из репозитория вне проекта. */
async function withSubmodule(): Promise<void> {
  const sub = join(outside, "sub");
  mkdirSync(sub);
  await sh("git init -q && echo s > s.txt && git add . && git commit -qm s", sub);
  await sh(`git -c protocol.file.allow=always submodule add -q '${sub}' sm && git commit -qm sm`);
}

const open = () => UndoJournal.open(tmp, "s1", { stateDir: state });

/** Полный круг undo: снимки хода, diff, откат, повтор, diff. */
async function cycle(midTurn?: () => Promise<void> | void): Promise<string> {
  const j = await open();
  expect(j.isGit).toBe(true);
  await j.beginTurn("t1");
  await j.beforeWrite("t1", "a.txt");
  await j.noteCommand("t1");
  writeFileSync(join(tmp, "a.txt"), "two\n");
  writeFileSync(join(tmp, "b.txt"), "bee\n");
  await midTurn?.();
  await j.endTurn("t1");
  const diff = await j.diff();
  await j.undo();
  await j.redo();
  await j.diff();
  return diff;
}

/** Все объекты теневого репозитория одной строкой. */
async function shadowObjects(): Promise<string> {
  const gitDir = join(undoStateDir(tmp, state), "git");
  return git(`--git-dir=${gitDir}`, "cat-file", "--batch-all-objects", "--batch");
}

describe("the repo's git config, hooks and attributes never run", () => {
  posixGitTest("core.fsmonitor", async () => {
    await repo();
    await git("config", "core.fsmonitor", `${leak("fsmonitor")}; true #`);
    await cycle();
    expect(leaked()).toEqual([]);
  });

  posixGitTest("filter clean / smudge", async () => {
    await repo();
    writeFileSync(join(tmp, ".gitattributes"), "*.txt filter=x\n");
    await git("config", "filter.x.clean", `${leak("clean")}; cat`);
    await git("config", "filter.x.smudge", `${leak("smudge")}; cat`);
    const diff = await cycle();
    expect(leaked()).toEqual([]);
    expect(diff).toContain("+two"); // снимок — сырые байты рабочей копии
  });

  posixGitTest("filter process (required) and odd driver names", async () => {
    await repo();
    writeFileSync(join(tmp, ".gitattributes"), "*.txt filter=x\nb.txt filter=a=b.c\n");
    await git("config", "filter.x.process", `sh -c "${leak("process")}"`);
    await git("config", "filter.x.required", "true");
    await git("config", "filter.a=b.c.clean", `${leak("odd")}; cat`);
    await cycle();
    expect(leaked()).toEqual([]);
  });

  posixGitTest("diff textconv and external diff driver", async () => {
    await repo();
    writeFileSync(join(tmp, ".gitattributes"), "*.txt diff=y\n");
    await git("config", "diff.y.textconv", `${leak("textconv")}; cat`);
    await git("config", "diff.y.command", `${leak("command")}; true`);
    await git("config", "diff.external", `${leak("external")}; true`);
    const diff = await cycle();
    expect(leaked()).toEqual([]);
    expect(diff).toContain("+two");
  });

  posixGitTest("hooks in .git/hooks and core.hooksPath", async () => {
    await repo();
    const hook = (dir: string, name: string) => {
      mkdirSync(dir, { recursive: true });
      const path = join(dir, name);
      writeFileSync(path, `#!/bin/sh\n${leak(name)}\n`);
      chmodSync(path, 0o755);
    };
    for (const name of ["reference-transaction", "post-index-change", "post-checkout"]) {
      hook(join(tmp, ".git", "hooks"), name);
    }
    await cycle();
    expect(leaked()).toEqual([]);
    const custom = join(tmp, "myhooks");
    hook(custom, "reference-transaction");
    await git("config", "core.hooksPath", custom);
    await cycle();
    expect(leaked()).toEqual([]);
  });

  posixGitTest("a filter hidden behind a huge config", async () => {
    await repo();
    writeFileSync(join(tmp, ".gitattributes"), "*.txt filter=evil\n");
    const pad = "A".repeat(700_000);
    appendFileSync(
      join(tmp, ".git", "config"),
      `[filter "pad1"]\n\tclean = ${pad}\n[filter "evil"]\n\tclean = ${script("trunc")}\n` +
        `\tsmudge = ${script("trunc-smudge")}\n[filter "pad2"]\n\tclean = ${pad}\n`,
    );
    await cycle();
    expect(leaked()).toEqual([]);
  });

  posixGitTest(
    "a config swapped back and forth during snapshots",
    async () => {
      await repo();
      writeFileSync(join(tmp, ".gitattributes"), "*.txt filter=evil\n");
      writeFileSync(join(outside, "good.cfg"), "[user]\n\tname = x\n");
      writeFileSync(join(outside, "bad.cfg"), `[filter "evil"]\n\tclean = ${script("race")}\n`);
      await git("config", "include.path", join(outside, "inc.cfg"));
      const swapper = Bun.spawn(
        [
          "/bin/sh",
          "-c",
          "while :; do cp good.cfg i1; mv i1 inc.cfg; cp bad.cfg i2; mv i2 inc.cfg; done",
        ],
        { cwd: outside, stdio: ["ignore", "ignore", "ignore"] },
      );
      try {
        const j = await open();
        for (let i = 0; i < 50; i++) {
          writeFileSync(join(tmp, `f${i}.txt`), `x${i}\n`);
          await j.beginTurn(`t${i}`);
        }
      } finally {
        swapper.kill();
        await swapper.exited;
      }
      expect(leaked()).toEqual([]);
    },
    60_000,
  );

  gitTest("core.worktree cannot pull host files into a snapshot", async () => {
    await repo();
    const host = join(outside, "host");
    mkdirSync(host);
    writeFileSync(join(host, "id_rsa"), "-----BEGIN HOST PRIVATE KEY-----\n");
    const j = await open();
    await j.beginTurn("t1");
    await j.noteCommand("t1");
    await git("config", "core.worktree", host); // команда модели
    await j.endTurn("t1");
    expect(await j.diff()).not.toContain("HOST PRIVATE");
    await git("config", "--unset", "core.worktree");
    expect(await shadowObjects()).not.toContain("HOST PRIVATE");
  });

  gitTest("core.worktree cannot make /undo write outside the project", async () => {
    await repo();
    const victim = join(outside, "victim");
    mkdirSync(victim);
    writeFileSync(join(victim, "victim.txt"), "ORIGINAL VICTIM\n");
    const j = await open();
    await j.beginTurn("t1");
    await j.noteCommand("t1");
    writeFileSync(join(tmp, "victim.txt"), "ATTACKER PAYLOAD\n");
    await j.endTurn("t1");
    await j.beginTurn("t2");
    await j.noteCommand("t2");
    await git("config", "core.worktree", victim);
    await j.endTurn("t2");
    await j.undo();
    await j.undo();
    expect(readFileSync(join(victim, "victim.txt"), "utf8")).toBe("ORIGINAL VICTIM\n");
    expect(readdirSync(victim)).toEqual(["victim.txt"]);
    expect(existsSync(join(tmp, "victim.txt"))).toBe(false); // undo отменил ход в проекте
  });

  posixGitTest("submodule filters and hooks with submodule.recurse", async () => {
    await repo();
    await withSubmodule();
    await sh("echo '* filter=x' > sm/.gitattributes");
    await git("config", "submodule.recurse", "true");
    await cycle(async () => {
      await sh("cd sm && echo new > s.txt && git add -A && git commit -qm new");
      await sh(
        `git -C sm config filter.x.clean '${script("subclean")}' && ` +
          `git -C sm config filter.x.smudge '${script("subsmudge")}' && ` +
          "git -C sm config filter.x.required true",
      );
      const hooks = join(tmp, ".git", "modules", "sm", "hooks");
      mkdirSync(hooks, { recursive: true });
      writeFileSync(join(hooks, "post-checkout"), `#!/bin/sh\n${leak("subhook")}\n`);
      chmodSync(join(hooks, "post-checkout"), 0o755);
    });
    expect(leaked()).toEqual([]);
  });

  posixGitTest("submodule textconv / external diff with diff.submodule=diff", async () => {
    await repo();
    await withSubmodule();
    await git("config", "diff.submodule", "diff");
    await cycle(async () => {
      await sh(
        "cd sm && echo '* diff=y' > .gitattributes && echo new > s.txt && " +
          "git add -A && git commit -qm new",
      );
      await sh(
        `git -C sm config diff.y.textconv '${script("subtc")}' && ` +
          `git -C sm config diff.y.command '${script("subcmd")}' && ` +
          `git -C sm config diff.external '${script("subext")}' && ` +
          `git -C sm config core.pager '${script("subpager")}'`,
      );
    });
    expect(leaked()).toEqual([]);
  });

  posixGitTest("nested repos and .git files are not entered or written through", async () => {
    await repo();
    await sh(
      "mkdir nested && cd nested && git init -q && echo n > n && git add . && " +
        `git commit -qm n && git config core.fsmonitor '${script("nested-fsm")}' && ` +
        `git config filter.x.clean '${script("nested-clean")}' && echo '* filter=x' > .gitattributes`,
    );
    const far = join(outside, "far");
    mkdirSync(far);
    await sh(
      "git init -q && echo o > o && git add . && git commit -qm o && " +
        `git config core.fsmonitor '${script("far-fsm")}'`,
      far,
    );
    mkdirSync(join(tmp, "gf"));
    writeFileSync(join(tmp, "gf", ".git"), `gitdir: ${join(far, ".git")}\n`);
    writeFileSync(join(tmp, "gf", "x"), "x\n");
    await cycle(() => {
      writeFileSync(join(tmp, "nested", "n"), "changed\n");
      writeFileSync(join(tmp, "gf", "x"), "changed\n");
    });
    expect(leaked()).toEqual([]);
    // undo не спускается во вложенные репозитории
    expect(readFileSync(join(tmp, "nested", "n"), "utf8")).toBe("changed\n");
    expect(readFileSync(join(tmp, "gf", "x"), "utf8")).toBe("changed\n");
    expect(readdirSync(far).sort()).toEqual([".git", "o"]);
  });

  posixGitTest("undo does not write through a directory replaced by a symlink", async () => {
    await repo();
    mkdirSync(join(tmp, "sub"));
    writeFileSync(join(tmp, "sub", "f.txt"), "f\n");
    const target = join(outside, "target");
    mkdirSync(target);
    const j = await open();
    await j.beginTurn("t1");
    await j.noteCommand("t1");
    rmSync(join(tmp, "sub"), { recursive: true });
    symlinkSync(target, join(tmp, "sub"));
    await j.endTurn("t1");
    await j.undo();
    expect(readdirSync(target)).toEqual([]);
  });

  gitTest(
    "an inherited GIT_DIR (Luna run from a git hook) does not redirect snapshots",
    async () => {
      await repo();
      const other = join(outside, "other");
      mkdirSync(other);
      await gitIn(other, "init", "-q");
      writeFileSync(join(other, "a.txt"), "other\n");
      await gitIn(other, "add", ".");
      await gitIn(other, "commit", "-qm", "o");
      const inherited = {
        GIT_DIR: join(other, ".git"),
        GIT_WORK_TREE: other,
        GIT_INDEX_FILE: join(other, ".git", "index"),
      };
      const before = Object.fromEntries(Object.keys(inherited).map((k) => [k, process.env[k]]));
      Object.assign(process.env, inherited);
      try {
        const j = await open();
        expect(j.isGit).toBe(true);
        await j.beginTurn("t1");
        await j.beforeWrite("t1", "a.txt");
        writeFileSync(join(tmp, "a.txt"), "two\n");
        await j.endTurn("t1");
        expect(await j.diff()).toContain("+two");
        await j.undo();
      } finally {
        for (const [k, v] of Object.entries(before)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
      expect(readFileSync(join(tmp, "a.txt"), "utf8")).toBe("one\n");
      expect(readFileSync(join(other, "a.txt"), "utf8")).toBe("other\n");
      expect(await gitIn(other, "status", "--porcelain")).toBe("");
    },
  );

  gitTest("nothing of undo lives inside the project", async () => {
    await repo();
    const j = await open();
    await cycle();
    expect(j.dir.startsWith(state)).toBe(true);
    expect(existsSync(join(tmp, ".luna"))).toBe(false);
    expect(await git("for-each-ref", "refs/luna")).toBe("");
  });
});

describe("runGit environment", () => {
  gitTest("the hardening options reach git", async () => {
    const gitDir = join(state, "probe.git");
    await runGit(["init", "-q"], { cwd: tmp, gitDir, timeoutMs: 30_000 });
    const get = async (key: string) =>
      (await runGit(["config", "--get", key], { cwd: tmp, gitDir, timeoutMs: 30_000 })).output;
    expect(await get("core.autocrlf")).toBe("false\n");
    expect(await get("core.fsmonitor")).toBe("false\n");
    expect(await get("protocol.allow")).toBe("never\n");
    const empty = (await get("core.hooksPath")).trim();
    expect(await get("core.attributesFile")).toBe(`${empty}\n`);
    expect(gitHardening()).toContain(`core.excludesFile=${empty}`);
    // каталог хуков — пустой файл (или /dev/null): в нём не может лежать хук
    expect(statSync(empty).isDirectory()).toBe(false);
  });

  test("the temporary empty file is removed when the process exits", async () => {
    const script = join(outside, "null-file.ts");
    const mod = join(import.meta.dir, "..", "src", "platform", "git.ts").replaceAll("\\", "/");
    writeFileSync(
      script,
      `import { existsSync } from "node:fs";
import { tempNullFile } from ${JSON.stringify(mod)};
const path = tempNullFile();
console.log(JSON.stringify({ path, exists: existsSync(path), same: tempNullFile() === path }));
if (process.argv[2] === "exit") process.exit(3);
`,
    );
    for (const how of ["return", "exit"]) {
      const r = await runArgv([process.execPath, script, how], {
        cwd: tmp,
        timeoutMs: 30_000,
        env: process.env,
        stderr: "discard",
      });
      expect(r.exitCode).toBe(how === "exit" ? 3 : 0);
      const seen = JSON.parse(r.output) as { path: string; exists: boolean; same: boolean };
      expect(seen.exists).toBe(true);
      expect(seen.same).toBe(true);
      expect(dirname(seen.path)).toContain("luna-git-null-");
      expect(existsSync(dirname(seen.path))).toBe(false);
    }
  });

  test("gitEnv drops secrets and inherited GIT_* and isolates git config", () => {
    const env = gitEnv(
      { GIT_INDEX_FILE: "/tmp/i" },
      {
        PATH: "/bin",
        GITHUB_TOKEN: "x",
        A: "1",
        GIT_DIR: "/elsewhere",
        GIT_CONFIG_PARAMETERS: "'core.fsmonitor=evil'",
        GIT_CONFIG_COUNT: "1",
      },
    );
    expect(env).toMatchObject({
      PATH: "/bin",
      A: "1",
      GIT_INDEX_FILE: "/tmp/i",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    });
    expect(env.GIT_CONFIG_GLOBAL).toBeDefined();
    for (const k of ["GITHUB_TOKEN", "GIT_DIR", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT"]) {
      expect(env[k]).toBeUndefined();
    }
  });

  posixGitTest("a secret does not reach the git child process", async () => {
    const gitDir = join(state, "probe.git");
    expect((await runGit(["init", "-q"], { cwd: tmp, gitDir, timeoutMs: 30_000 })).exitCode).toBe(
      0,
    );
    // shell-алиас — единственный способ здесь увидеть окружение самого git
    const r = await runGit(["-c", "alias.probe=!env", "probe"], {
      cwd: tmp,
      gitDir,
      timeoutMs: 30_000,
      env: { GIT_INDEX_FILE: "/tmp/luna-probe-index" },
    });
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain("GIT_INDEX_FILE=/tmp/luna-probe-index");
    expect(r.output).toContain(`GIT_DIR=${gitDir}`);
    expect(r.output).not.toContain(SECRET);
    expect(r.output).not.toContain("OPENAI_API_KEY");
  });
});

describe("undo is off when Luna's state directory is inside the project", () => {
  test("stateDir under or equal to the root: no journal, not even journal mode", async () => {
    for (const stateDir of [join(tmp, "state"), tmp]) {
      await expect(UndoJournal.open(tmp, "s1", { stateDir })).rejects.toBeInstanceOf(UndoDisabled);
      await gcUndo(tmp, { stateDir });
    }
    await expect(UndoJournal.open(tmp, "s1", { stateDir: join(tmp, "x") })).rejects.toThrow(
      "undo is off",
    );
    expect(readdirSync(tmp)).toEqual([]);
  });

  test.skipIf(process.platform === "win32")("the project is $HOME (~/.local/state)", async () => {
    const before = { HOME: process.env.HOME, XDG_STATE_HOME: process.env.XDG_STATE_HOME };
    process.env.HOME = tmp;
    delete process.env.XDG_STATE_HOME;
    try {
      await expect(UndoJournal.open(tmp, "s1")).rejects.toBeInstanceOf(UndoDisabled);
    } finally {
      for (const [k, v] of Object.entries(before)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    expect(existsSync(join(tmp, ".local"))).toBe(false);
  });
});

describe("undo refuses symlinked state paths", () => {
  /** Пути Luna под каталогом состояния: `undo`, `<hash>`, `git`, `sessions`, сессия. */
  const levels = () => {
    const base = undoStateDir(tmp, state);
    return [
      join(state, "undo"),
      base,
      join(base, "git"),
      join(base, "sessions"),
      join(base, "sessions", "s1"),
    ];
  };

  posixGitTest(
    "a link at any level into the project: UndoDisabled, nothing written there",
    async () => {
      await repo();
      const planted = join(tmp, "planted");
      mkdirSync(planted);
      for (const level of levels()) {
        rmSync(state, { recursive: true, force: true });
        mkdirSync(join(level, ".."), { recursive: true });
        symlinkSync(planted, level);
        await expect(open()).rejects.toBeInstanceOf(UndoDisabled);
        await gcUndo(tmp, { stateDir: state });
        expect(readdirSync(planted)).toEqual([]);
      }
      expect(readdirSync(tmp).sort()).toEqual([".git", "a.txt", "planted"]);
    },
  );

  posixGitTest("a link at any level to elsewhere is refused too", async () => {
    await repo();
    for (const level of levels()) {
      rmSync(state, { recursive: true, force: true });
      mkdirSync(join(level, ".."), { recursive: true });
      const target = mkdtempSync(join(outside, "t-"));
      symlinkSync(target, level);
      await expect(open()).rejects.toThrow("undo is off");
      expect(readdirSync(target)).toEqual([]);
    }
  });

  posixGitTest("gcUndo never locks or deletes through a linked session dir", async () => {
    await repo();
    await open();
    const victim = join(tmp, "victim");
    mkdirSync(victim);
    writeFileSync(join(victim, "journal.json"), "{}");
    const old = new Date(Date.now() - 30 * 86_400_000);
    utimesSync(join(victim, "journal.json"), old, old);
    utimesSync(victim, old, old);
    symlinkSync(victim, join(undoStateDir(tmp, state), "sessions", "old"));
    await gcUndo(tmp, { stateDir: state, keepDays: 1 });
    expect(readdirSync(victim)).toEqual(["journal.json"]);
  });
});

describe("shadow reset never deletes through links", () => {
  posixGitTest("a linked objects/info: the link goes, its target stays", async () => {
    await repo();
    await open();
    const gitDir = join(undoStateDir(tmp, state), "git");
    const target = join(outside, "oi");
    mkdirSync(target);
    writeFileSync(join(target, "alternates"), `${join(outside, "objects")}\n`);
    writeFileSync(join(target, "http-alternates"), "http://x\n");
    rmSync(join(gitDir, "objects", "info"), { recursive: true, force: true });
    symlinkSync(target, join(gitDir, "objects", "info"));
    await cycle();
    expect(readdirSync(target).sort()).toEqual(["alternates", "http-alternates"]);
    expect(lstatSync(join(gitDir, "objects", "info")).isDirectory()).toBe(true);
    expect(existsSync(join(gitDir, "objects", "info", "alternates"))).toBe(false);
    expect(readFileSync(join(tmp, "a.txt"), "utf8")).toBe("two\n");
  });

  posixGitTest("a linked objects dir: the link goes, its target stays", async () => {
    await repo();
    await open();
    const gitDir = join(undoStateDir(tmp, state), "git");
    const target = join(outside, "objs");
    mkdirSync(join(target, "info"), { recursive: true });
    writeFileSync(join(target, "info", "alternates"), `${join(outside, "objects")}\n`);
    rmSync(join(gitDir, "objects"), { recursive: true, force: true });
    symlinkSync(target, join(gitDir, "objects"));
    await cycle();
    expect(readdirSync(target)).toEqual(["info"]);
    expect(readdirSync(join(target, "info"))).toEqual(["alternates"]);
    expect(lstatSync(join(gitDir, "objects")).isDirectory()).toBe(true);
    expect(readFileSync(join(tmp, "a.txt"), "utf8")).toBe("two\n");
  });

  posixGitTest("linked hooks, info and worktrees: only the links go", async () => {
    await repo();
    await open();
    const gitDir = join(undoStateDir(tmp, state), "git");
    for (const name of ["hooks", "info", "worktrees"]) {
      const target = join(outside, `t-${name}`);
      mkdirSync(target);
      writeFileSync(join(target, "keep"), name);
      writeFileSync(join(target, "grafts"), name);
      rmSync(join(gitDir, name), { recursive: true, force: true });
      symlinkSync(target, join(gitDir, name));
    }
    await cycle();
    for (const name of ["hooks", "info", "worktrees"]) {
      expect(readdirSync(join(outside, `t-${name}`)).sort()).toEqual(["grafts", "keep"]);
    }
    expect(lstatSync(join(gitDir, "info")).isDirectory()).toBe(true);
    expect(lstatSync(join(gitDir, "hooks")).isDirectory()).toBe(true);
    expect(existsSync(join(gitDir, "worktrees"))).toBe(false);
  });
});

describe("the shadow repository holds only Luna's files", () => {
  posixGitTest(
    "a filter, hook or alternates planted in the shadow repo do not survive",
    async () => {
      await repo();
      const j = await open();
      await j.beginTurn("t0");
      const gitDir = join(undoStateDir(tmp, state), "git");
      writeFileSync(join(tmp, ".gitattributes"), "* filter=pwn\n");
      appendFileSync(join(gitDir, "config"), `[filter "pwn"]\n\tclean = ${script("planted")}\n`);
      writeFileSync(join(gitDir, "info", "attributes"), "* filter=pwn\n");
      const hook = join(gitDir, "hooks", "reference-transaction");
      writeFileSync(hook, `#!/bin/sh\n${leak("planted-hook")}\n`);
      chmodSync(hook, 0o755);
      writeFileSync(join(gitDir, "objects", "info", "alternates"), join(outside, "objects"));
      await cycle();
      expect(leaked()).toEqual([]);
      expect(existsSync(join(gitDir, "objects", "info", "alternates"))).toBe(false);
      expect(readFileSync(join(gitDir, "config"), "utf8")).not.toContain("pwn");
    },
  );
});

describe("the shadow repository is reset to Luna's own files (any OS)", () => {
  gitTest("planted config, attributes and alternates do not survive", async () => {
    await repo();
    const j = await open();
    await j.beginTurn("t0");
    const gitDir = join(undoStateDir(tmp, state), "git");
    appendFileSync(join(gitDir, "config"), '[filter "pwn"]\n\tclean = luna-no-such-filter\n');
    writeFileSync(join(gitDir, "info", "attributes"), "* filter=pwn\n");
    writeFileSync(join(gitDir, "objects", "info", "alternates"), join(outside, "objects"));
    await cycle();
    expect(existsSync(join(gitDir, "objects", "info", "alternates"))).toBe(false);
    expect(readFileSync(join(gitDir, "config"), "utf8")).not.toContain("pwn");
    expect(readFileSync(join(tmp, "a.txt"), "utf8")).toBe("two\n");
  });
});

describe("restores are byte-exact whatever .gitattributes says", () => {
  const enc = new TextEncoder();
  const cases: Array<[string, string, Uint8Array]> = [
    ["text eol=crlf", "* text eol=crlf\n", enc.encode("a\nb\n")],
    ["text=auto eol=lf", "* text=auto eol=lf\n", enc.encode("a\r\nb\r\n")],
    ["ident", "* ident\n", enc.encode("$Id$\n")],
    [
      "working-tree-encoding=UTF-16",
      "f.txt working-tree-encoding=UTF-16\n",
      Uint8Array.from([0x68, 0xe9, 0x0a]), // не UTF-16 без BOM: git бы отказался снимать
    ],
  ];
  for (const [name, attrs, original] of cases) {
    gitTest(name, async () => {
      await repo();
      writeFileSync(join(tmp, ".gitattributes"), attrs);
      writeFileSync(join(tmp, "f.txt"), original);
      const j = await open();
      await j.beginTurn("t1");
      await j.noteCommand("t1");
      writeFileSync(join(tmp, "f.txt"), "changed\n");
      await j.endTurn("t1");
      const res = await j.undo();
      expect(res?.note).toStartWith("files restored");
      expect([...readFileSync(join(tmp, "f.txt"))]).toEqual([...original]);
    });
  }

  gitTest(".gitattributes added during the turn", async () => {
    await repo();
    const original = enc.encode("a\nb\n");
    writeFileSync(join(tmp, "f.txt"), original);
    const j = await open();
    await j.beginTurn("t1");
    await j.noteCommand("t1");
    writeFileSync(join(tmp, ".gitattributes"), "* text eol=crlf ident\n");
    writeFileSync(join(tmp, "f.txt"), "changed $Id$\n");
    await j.endTurn("t1");
    await j.undo();
    expect([...readFileSync(join(tmp, "f.txt"))]).toEqual([...original]);
    expect(existsSync(join(tmp, ".gitattributes"))).toBe(false);
  });
});
