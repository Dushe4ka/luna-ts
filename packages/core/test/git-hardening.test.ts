import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AbsPath, gitEnv, runArgv, runGit, toAbsPath, UndoJournal } from "@luna/core";

// Репозиторий с «вредной» конфигурацией: всё, что git мог бы выполнить, пишет своё
// окружение в файл-маркер. Хостовый git Luna не должен запускать ничего из этого.
const POSIX_GIT = process.platform !== "win32" && Bun.which("git") !== null;
const gitTest = test.skipIf(!POSIX_GIT);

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
  const env = { ...ENV, GIT_CONFIG_GLOBAL: join(home, "gitconfig"), XDG_CONFIG_HOME: home };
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
beforeEach(() => {
  tmp = toAbsPath(mkdtempSync(join(tmpdir(), "luna-git-hard-")));
  marks = mkdtempSync(join(tmpdir(), "luna-git-marks-"));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  rmSync(marks, { recursive: true, force: true });
});

/** Команда, оставляющая маркер `name` со своим окружением. */
const leak = (name: string) => `env > '${join(marks, name)}'`;
const leaked = () => readdirSync(marks);

async function git(...args: string[]): Promise<void> {
  const r = await runArgv(["git", ...args], { cwd: tmp, timeoutMs: 30_000 });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.output}`);
}

async function repo(): Promise<void> {
  await git("init", "-q");
  writeFileSync(join(tmp, "a.txt"), "one\n");
  await git("add", ".");
  await git("commit", "-qm", "init");
}

/** Полный круг undo: снимки хода, diff, откат. */
async function cycle(): Promise<string> {
  const j = await UndoJournal.open(tmp, "s1");
  await j.beginTurn("t1");
  await j.beforeWrite("t1", "a.txt");
  await j.noteCommand("t1");
  writeFileSync(join(tmp, "a.txt"), "two\n");
  writeFileSync(join(tmp, "b.txt"), "bee\n");
  await j.endTurn("t1");
  const diff = await j.diff();
  await j.undo();
  return diff;
}

describe("host git never runs repo-configured code", () => {
  gitTest("core.fsmonitor", async () => {
    await repo();
    await git("config", "core.fsmonitor", `${leak("fsmonitor")}; true #`);
    await cycle();
    expect(leaked()).toEqual([]);
  });

  gitTest("filter clean / smudge", async () => {
    await repo();
    writeFileSync(join(tmp, ".gitattributes"), "*.txt filter=x\n");
    await git("config", "filter.x.clean", `${leak("clean")}; cat`);
    await git("config", "filter.x.smudge", `${leak("smudge")}; cat`);
    const diff = await cycle();
    expect(leaked()).toEqual([]);
    expect(diff).toContain("+two"); // снимок — сырые байты рабочей копии
  });

  gitTest("filter process (required) and odd driver names", async () => {
    await repo();
    writeFileSync(join(tmp, ".gitattributes"), "*.txt filter=x\nb.txt filter=a=b.c\n");
    await git("config", "filter.x.process", `sh -c "${leak("process")}"`);
    await git("config", "filter.x.required", "true");
    await git("config", "filter.a=b.c.clean", `${leak("odd")}; cat`);
    await cycle();
    expect(leaked()).toEqual([]);
  });

  gitTest("diff textconv and external diff driver", async () => {
    await repo();
    writeFileSync(join(tmp, ".gitattributes"), "*.txt diff=y\n");
    await git("config", "diff.y.textconv", `${leak("textconv")}; cat`);
    await git("config", "diff.y.command", `${leak("command")}; true`);
    await git("config", "diff.external", `${leak("external")}; true`);
    const diff = await cycle();
    expect(leaked()).toEqual([]);
    expect(diff).toContain("+two");
  });

  gitTest("hooks in .git/hooks and core.hooksPath", async () => {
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
    expect(existsSync(join(tmp, "a.txt"))).toBe(true);
  });
});

describe("runGit environment", () => {
  test("gitEnv drops secrets and keeps git from prompting or reading system config", () => {
    const env = gitEnv({ GIT_INDEX_FILE: "/tmp/i" }, { PATH: "/bin", GITHUB_TOKEN: "x", A: "1" });
    expect(env).toMatchObject({
      PATH: "/bin",
      A: "1",
      GIT_INDEX_FILE: "/tmp/i",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    });
    expect(env.GITHUB_TOKEN).toBeUndefined();
  });

  gitTest("a secret does not reach the git child process", async () => {
    await repo();
    // shell-алиас — единственный способ здесь увидеть окружение самого git
    const r = await runGit(["-c", "alias.probe=!env", "probe"], {
      cwd: tmp,
      timeoutMs: 30_000,
      env: { GIT_INDEX_FILE: "/tmp/luna-probe-index" },
    });
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain("GIT_INDEX_FILE=/tmp/luna-probe-index");
    expect(r.output).not.toContain(SECRET);
    expect(r.output).not.toContain("OPENAI_API_KEY");
  });
});
