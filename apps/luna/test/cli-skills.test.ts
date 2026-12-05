import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type RunResult, runArgv, type SkillRunner, save, toAbsPath } from "@luna/core";
import { installSkill, listSkills, removeSkill } from "../src/cli/skills.ts";
import { type CliDeps, main } from "../src/cli.ts";
import { LunaConfigError } from "../src/config/credentials.ts";
import { knownSkills, resolveSkill, SKILL_REGISTRY } from "../src/extensions/registry.ts";

const HAS_GIT = Bun.which("git") !== null;
const gitTest = test.skipIf(!HAS_GIT);

let tmp: string;
let work: string;
let env: Record<string, string | undefined>;
let stdout: string[];
let stderr: string[];
let deps: CliDeps;

const out = () => stdout.join("");
const err = () => stderr.join("");

const saved: Record<string, string | undefined> = {};
let gitHome: string;
beforeAll(() => {
  // git в тестах не читает настоящий ~/.gitconfig
  gitHome = realpathSync.native(mkdtempSync(join(tmpdir(), "кли-skills-git-")));
  writeFileSync(join(gitHome, "gitconfig"), "");
  const vars = { GIT_CONFIG_GLOBAL: join(gitHome, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(gitHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "кли-skills-")));
  work = join(tmp, "work");
  mkdirSync(work);
  env = {
    HOME: join(tmp, "home"),
    XDG_CONFIG_HOME: join(tmp, ".config"),
    XDG_STATE_HOME: join(tmp, "state"),
    LUNA_DB: join(tmp, "luna.db"),
  };
  stdout = [];
  stderr = [];
  deps = {
    env,
    out: (t) => stdout.push(t),
    err: (t) => stderr.push(t),
    cwd: work,
    isTty: false,
    skillRunner: () => Promise.reject(new Error("no network in tests")),
  };
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

async function git(cwd: string, ...args: string[]): Promise<void> {
  const r = await runArgv(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd: toAbsPath(cwd),
    timeoutMs: 30_000,
    env: { ...process.env },
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.output}`);
}

/** Python `_fake_repo`: репозиторий со скилом `greet`. */
async function fakeRepo(): Promise<string> {
  const repo = join(tmp, "repo");
  mkdirSync(join(repo, "greet"), { recursive: true });
  writeFileSync(
    join(repo, "greet", "SKILL.md"),
    "---\nname: greet\ndescription: say hi nicely\n---\n\nSay hi.\n",
  );
  await git(repo, "init", "-q");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-qm", "x");
  return repo;
}

const userSkill = (name: string) => join(tmp, ".config", "luna", "skills", name);

describe("skills (PY test_skills)", () => {
  gitTest("install from a local repo subdir", async () => {
    const repo = await fakeRepo();
    const msg = await installSkill(join(repo, "greet"), { workdir: work, env });
    expect(existsSync(join(userSkill("greet"), "SKILL.md"))).toBe(true);
    expect(msg).toBe("installed skill 'greet' (user). Run /reload to activate.");
    expect(listSkills(work, env)).toContainEqual(["user", "greet", "say hi nicely"]);
  });

  gitTest("install rejects a skill without frontmatter", async () => {
    const repo = join(tmp, "bad");
    mkdirSync(join(repo, "x"), { recursive: true });
    writeFileSync(join(repo, "x", "SKILL.md"), "no frontmatter here");
    await git(repo, "init", "-q");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-qm", "x");
    await expect(installSkill(join(repo, "x"), { workdir: work, env })).rejects.toBeInstanceOf(
      LunaConfigError,
    );
    expect(existsSync(userSkill("x"))).toBe(false);
  });

  gitTest("remove", async () => {
    const repo = await fakeRepo();
    await installSkill(join(repo, "greet"), { workdir: work, env });
    expect(removeSkill("greet", { workdir: work, env })).toBe(true);
    expect(removeSkill("greet", { workdir: work, env })).toBe(false);
  });

  test("remove falls back to the other scope", () => {
    save("proj-only", "a project-scoped skill", "body", {
      dir: join(work, ".luna", "skills"),
      root: work,
    });
    expect(listSkills(work, env)).toContainEqual([
      "project",
      "proj-only",
      "a project-scoped skill",
    ]);
    expect(removeSkill("proj-only", { workdir: work, env })).toBe(true);
    expect(listSkills(work, env)).toEqual([]);
    expect(removeSkill("proj-only", { workdir: work, env })).toBe(false);
  });

  test("list shows a same-named skill of both scopes", () => {
    const configDir = join(tmp, ".config", "luna");
    save("x", "user one", "b", { dir: join(configDir, "skills"), root: configDir });
    save("x", "project one", "b", { dir: join(work, ".luna", "skills"), root: work });
    expect(listSkills(work, env)).toEqual([
      ["user", "x", "user one"],
      ["project", "x", "project one"],
    ]);
  });

  test("an invalid name is simply not installed", () => {
    expect(removeSkill("../escape", { workdir: work, env })).toBe(false);
  });
});

describe("registry (PY test_registry, skills part)", () => {
  test("built-in skill lookup", () => {
    expect(resolveSkill("pdf", env).repo).toBe("anthropics/skills");
    expect(resolveSkill("pdf", env).path).toBe("document-skills/pdf");
    expect([...SKILL_REGISTRY.keys()].sort()).toEqual(["docx", "pdf", "pptx", "xlsx"]);
  });

  test("unknown raises and lists", () => {
    expect(() => resolveSkill("nope", env)).toThrow(
      "Unknown skill 'nope'. Known: docx, pdf, pptx, xlsx. " +
        "Or pass a repo: luna skills add owner/repo[/subdir]",
    );
  });

  test("user registry overrides and extends", () => {
    const cfg = join(tmp, ".config", "luna");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(
      join(cfg, "registry.toml"),
      '[skills.pdf]\nrepo = "me/fork"\npath = "pdf"\n[skills.custom]\nrepo = "me/skills"\n',
    );
    expect(resolveSkill("pdf", env).repo).toBe("me/fork");
    expect(resolveSkill("custom", env)).toEqual({ repo: "me/skills" });
    expect(knownSkills(env)).toEqual(["custom", "docx", "pdf", "pptx", "xlsx"]);
  });

  test("a broken user registry is a config error", () => {
    const cfg = join(tmp, ".config", "luna");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(join(cfg, "registry.toml"), "[skills\n");
    expect(() => knownSkills(env)).toThrow(LunaConfigError);
    writeFileSync(join(cfg, "registry.toml"), 'skills = "pdf"\n');
    expect(() => knownSkills(env)).toThrow("[skills] is not a table");
  });
});

/** `git clone` без сети: копирует скил `fixture` в каталог клона. */
function fakeClone(seen: string[][]): SkillRunner {
  return async (argv) => {
    seen.push([...argv]);
    const into = argv.at(-1) as string;
    const skill = join(into, "document-skills", "pdf");
    mkdirSync(skill, { recursive: true });
    writeFileSync(
      join(skill, "SKILL.md"),
      "---\nname: pdf\ndescription: read PDFs\n---\n\nRead.\n",
    );
    const ok: RunResult = {
      exitCode: 0,
      output: "",
      timedOut: false,
      aborted: false,
      truncated: false,
    };
    return { ...ok, stderrText: "" };
  };
}

describe("luna skills (PY test_cli)", () => {
  test("list on an empty setup", async () => {
    expect(await main(["skills", "list"], deps)).toBe(0);
    expect(out()).toBe("known: docx, pdf, pptx, xlsx\n");
  });

  test("list prints installed skills with scope", async () => {
    save("greet", "say hi", "b", { dir: join(work, ".luna", "skills"), root: work });
    expect(await main(["skills", "list"], deps)).toBe(0);
    expect(out()).toBe("  greet (project) — say hi\nknown: docx, pdf, pptx, xlsx\n");
  });

  test("add by registry name clones the curated repo", async () => {
    const seen: string[][] = [];
    deps.skillRunner = fakeClone(seen);
    expect(await main(["skills", "add", "pdf"], deps)).toBe(0);
    expect(out()).toBe("installed skill 'pdf' (user). Run /reload to activate.\n");
    expect(seen[0]?.at(-2)).toBe("https://github.com/anthropics/skills.git");
    expect(existsSync(join(userSkill("pdf"), "SKILL.md"))).toBe(true);
  });

  test("add --project --name installs into the project under that name", async () => {
    deps.skillRunner = fakeClone([]);
    expect(await main(["skills", "add", "pdf", "--project", "--name", "docs"], deps)).toBe(0);
    expect(out()).toBe("installed skill 'docs' (project). Run /reload to activate.\n");
    expect(existsSync(join(work, ".luna", "skills", "docs", "SKILL.md"))).toBe(true);
  });

  test("add of an unknown name exits 2 with the known list", async () => {
    expect(await main(["skills", "add", "nope"], deps)).toBe(2);
    expect(err()).toBe(
      "luna: Unknown skill 'nope'. Known: docx, pdf, pptx, xlsx. " +
        "Or pass a repo: luna skills add owner/repo[/subdir]\n",
    );
  });

  gitTest("add from a local path", async () => {
    const repo = await fakeRepo();
    // настоящий `git clone` локального репозитория (`file`-транспорт, без сети)
    delete deps.skillRunner;
    expect(await main(["skills", "add", join(repo, "greet")], deps)).toBe(0);
    expect(out()).toBe("installed skill 'greet' (user). Run /reload to activate.\n");
  });

  test("a failed clone exits 2 with the reason", async () => {
    deps.skillRunner = async () => ({
      exitCode: 128,
      output: "",
      timedOut: false,
      aborted: false,
      truncated: false,
      stderrText: "fatal: repository not found",
    });
    expect(await main(["skills", "add", "owner/repo"], deps)).toBe(2);
    expect(err()).toBe("luna: git clone failed: fatal: repository not found\n");
  });

  test("remove reports what happened", async () => {
    save("greet", "say hi", "b", { dir: join(work, ".luna", "skills"), root: work });
    expect(await main(["skills", "remove", "greet"], deps)).toBe(0);
    expect(await main(["skills", "remove", "greet"], deps)).toBe(0);
    expect(await main(["skills", "remove", "../x"], deps)).toBe(0);
    expect(out()).toBe("removed 'greet'\n'greet' is not installed\n'../x' is not installed\n");
  });

  test("usage errors carry Python's argparse text", async () => {
    const cases: Array<[string[], string]> = [
      [
        ["skills"],
        "usage: luna skills [-h] {list,add,remove} ...\n" +
          "luna skills: error: the following arguments are required: cmd\n",
      ],
      [
        ["skills", "add"],
        "usage: luna skills add [-h] [--name NAME] [--project] source\n" +
          "luna skills add: error: the following arguments are required: source\n",
      ],
      [
        ["skills", "remove"],
        "usage: luna skills remove [-h] [--project] name\n" +
          "luna skills remove: error: the following arguments are required: name\n",
      ],
      [
        ["skills", "bogus"],
        "usage: luna skills [-h] {list,add,remove} ...\nluna skills: error: argument cmd: " +
          "invalid choice: 'bogus' (choose from 'list', 'add', 'remove')\n",
      ],
    ];
    for (const [argv, text] of cases) {
      stderr.length = 0;
      expect(await main(argv, deps)).toBe(2);
      expect(err()).toBe(text);
    }
  });
});
