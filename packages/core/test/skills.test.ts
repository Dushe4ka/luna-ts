import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  discover,
  install,
  LocalSandbox,
  loadBody,
  MAX_SKILL,
  newToolState,
  parseFrontmatter,
  type RunOptions,
  type RunResult,
  readCappedStrict,
  remove,
  runArgv,
  type SkillDest,
  type SkillDir,
  SkillError,
  save,
  saveSkillTool,
  skillTool,
  type ToolContext,
  toAbsPath,
  Workspace,
} from "@luna/core";

const posix = process.platform !== "win32";
const HAS_GIT = Bun.which("git") !== null;
const gitTest = test.skipIf(!HAS_GIT);
const posixGitTest = test.skipIf(!posix || !HAS_GIT);
const SECRET = "sk-skill-leak";

let tmp: string;
let home: string;
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  // git в тестах не читает настоящий ~/.gitconfig
  home = mkdtempSync(join(tmpdir(), "skills-home-"));
  writeFileSync(join(home, "gitconfig"), "");
  const env = { GIT_CONFIG_GLOBAL: join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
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
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "skills-"));
});
/** Временные каталоги вне `tmp`, убираемые после теста. */
const afterCleanup: string[] = [];
afterEach(() => {
  for (const d of [tmp, ...afterCleanup.splice(0)]) rmSync(d, { recursive: true, force: true });
});

function writeSkill(root: string, name: string, desc: string, body = "do it"): string {
  const d = join(root, name);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "SKILL.md"), `---\nname: ${name}\ndescription: ${desc}\n---\n\n${body}\n`);
  return d;
}

async function sh(argv: string[], cwd: string, env?: Record<string, string>): Promise<void> {
  const r = await runArgv(argv, {
    cwd: toAbsPath(cwd),
    timeoutMs: 30_000,
    ...(env ? { env: { ...process.env, ...env } } : {}),
  });
  if (r.exitCode !== 0) throw new Error(`${argv.join(" ")}: ${r.output}`);
}

async function commitAll(repo: string): Promise<void> {
  await sh(["git", "init", "-q"], repo);
  const id = ["-c", "user.email=t@t", "-c", "user.name=t"];
  await sh(["git", ...id, "add", "."], repo);
  await sh(["git", ...id, "commit", "-qm", "x"], repo);
}

const ctx = (): ToolContext => ({
  workspace: new Workspace(tmp),
  signal: new AbortController().signal,
  sessionId: "s",
  callId: "c",
  state: newToolState(),
  sandbox: new LocalSandbox(),
  emit: () => {},
});

/** Каталоги скилов внутри временного корня `tmp`. */
const at = (dir: string): SkillDest => ({ dir, root: tmp });
const userDir = (dir: string): SkillDir => ({ scope: "user", dir, root: tmp });
const projDir = (dir: string): SkillDir => ({ scope: "project", dir, root: tmp });

const text = (out: { content: { type: string; text?: string }[] }) =>
  out.content.map((p) => p.text ?? "").join("");

/** Python `_fake_clone`: «клон» с хорошим скилом и скилом рядом, вне клона. */
const fakeClone = async (argv: readonly string[], _opts: RunOptions): Promise<RunResult> => {
  const repo = argv.at(-1) as string;
  writeSkill(repo, "good", "fine");
  writeSkill(join(repo, ".."), "stolen", "outside the clone");
  return { exitCode: 0, output: "", timedOut: false, aborted: false, truncated: false };
};

describe("frontmatter", () => {
  // test_frontmatter_is_real_yaml
  test("is real yaml", () => {
    const { meta, body } = parseFrontmatter(
      '---\nname: x\ndescription: "a: b # not a comment"\n---\nBody\n',
    );
    expect(meta).toEqual({ name: "x", description: "a: b # not a comment" });
    expect(body.trim()).toBe("Body");
    expect(parseFrontmatter("no frontmatter")).toEqual({ meta: {}, body: "no frontmatter" });
  });

  test("bad yaml, non-mapping and unknown tags give no metadata", () => {
    const bad = "---\na: [\n---\nB\n";
    expect(parseFrontmatter(bad)).toEqual({ meta: {}, body: bad });
    const tagged = "---\nname: !!python/object:os.system x\n---\nB\n";
    expect(parseFrontmatter(tagged)).toEqual({ meta: {}, body: tagged });
    expect(parseFrontmatter("---\n- 1\n---\nB\n")).toEqual({ meta: {}, body: "B\n" });
    expect(parseFrontmatter("---\n---\nB\n")).toEqual({ meta: {}, body: "B\n" });
    // YAML 1.1, как PyYAML: `yes` — булево, повторный ключ — последний
    expect(parseFrontmatter("---\na: yes\na: 2\nb: on\n---\n").meta).toEqual({ a: 2, b: true });
  });
});

describe("PyYAML parity (fixtures/skills-yaml.json, scripts/python/export_skills_yaml_fixtures.py)", () => {
  const fixture = JSON.parse(
    readFileSync(join(import.meta.dir, "fixtures", "skills-yaml.json"), "utf8"),
  ) as {
    loads: { text: string; meta: unknown }[];
    dumps: { description: string; ts: string; py: unknown }[];
  };
  /** Значения как в генераторе: inf/nan и даты — метки. */
  const enc = (v: unknown): unknown => {
    if (v instanceof Date) return { date: true };
    if (typeof v === "number" && !Number.isFinite(v)) {
      return { float: Number.isNaN(v) ? "nan" : v > 0 ? "inf" : "-inf" };
    }
    if (Array.isArray(v)) return v.map(enc);
    if (v !== null && typeof v === "object") {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, enc(x)]));
    }
    return v;
  };

  test("parse_frontmatter metadata matches PyYAML", () => {
    expect(fixture.loads.length).toBeGreaterThan(50);
    const mismatches = fixture.loads
      // Python падает на несуществующей дате (`ValueError` мимо `except yaml.YAMLError`),
      // luna-ts отдаёт пустые метаданные
      .map(({ text, meta }) => ({
        text,
        py: Bun.deepEquals(meta, { python_error: "ValueError" }) ? {} : meta,
        ts: enc(parseFrontmatter(text).meta),
      }))
      .filter((r) => !Bun.deepEquals(r.py, r.ts));
    expect(mismatches).toEqual([]);
  });

  test("y/n stay strings, as keys too", () => {
    const { meta } = parseFrontmatter("---\ny: 1\nN: 2\nname: n\ndescription: Y\n---\n");
    expect(meta).toEqual({ y: 1, N: 2, name: "n", description: "Y" });
    const skills = join(tmp, "skills");
    mkdirSync(join(skills, "n"), { recursive: true });
    writeFileSync(join(skills, "n", "SKILL.md"), "---\nname: n\ndescription: y\n---\nB\n");
    expect(discover([userDir(skills)]).map((s) => [s.name, s.description])).toEqual([["n", "y"]]);
  });

  test("every saved description is read back by PyYAML unchanged", () => {
    expect(fixture.dumps.length).toBeGreaterThan(50);
    for (const { description, ts, py } of fixture.dumps) {
      expect(py).toBe(description);
      const path = save("n", description, "b", at(tmp));
      expect(readFileSync(path, "utf8")).toBe(`---\n${ts}---\n\nb\n`);
      expect(parseFrontmatter(readFileSync(path, "utf8")).meta).toEqual({ name: "n", description });
    }
  });
});

describe("skills", () => {
  // test_discover_project_overrides_user
  test("discover: project overrides user", () => {
    const user = join(tmp, "user");
    const proj = join(tmp, "proj");
    writeSkill(user, "deploy", "user deploy");
    writeSkill(user, "lint", "lint things");
    writeSkill(proj, "deploy", "project deploy");
    const found = new Map(
      discover([userDir(user), projDir(proj), projDir(join(tmp, "missing"))]).map((s) => [
        s.name,
        s,
      ]),
    );
    expect(found.get("deploy")?.description).toBe("project deploy");
    expect(found.get("deploy")?.scope).toBe("project");
    expect(found.get("lint")?.scope).toBe("user");
    expect(loadBody("deploy", [userDir(user), projDir(proj)]).trim()).toBe("do it");
  });

  // test_save_round_trips_tricky_descriptions
  test("save round-trips tricky descriptions", () => {
    const tricky = 'Fix CI: "ruff" + tests # always';
    const path = save("fix-ci", tricky, "1. run ruff", at(tmp));
    const { meta, body } = parseFrontmatter(readFileSync(path, "utf8"));
    expect(meta.description).toBe(tricky);
    expect(body.trim()).toBe("1. run ruff");
    expect(() => save("bad name!", "x", "y", at(tmp))).toThrow(SkillError);
    expect(() => save("ok", "two\nlines", "y", at(tmp))).toThrow(SkillError);
    expect(() => save("ok", "two lines", "y", at(tmp))).toThrow(SkillError);
    expect(() => save("ok", "  ", "y", at(tmp))).toThrow("description must not be empty");
  });

  test("save keeps one line per value, unicode and key order", () => {
    const cases = [
      "yes",
      "null",
      "- a",
      "  lead",
      "it's: x",
      "ünïcødé ✓ 日本",
      "x".repeat(300),
      "tab\there",
    ];
    for (const [i, desc] of cases.entries()) {
      const path = save(`s${i}`, desc, "b", at(tmp));
      const raw = readFileSync(path, "utf8");
      expect(raw.split("\n").slice(0, 4)).toEqual([
        "---",
        `name: s${i}`,
        expect.stringMatching(/^description: /),
        "---",
      ]);
      expect(parseFrontmatter(raw).meta).toEqual({ name: `s${i}`, description: desc });
    }
    expect(readFileSync(join(tmp, "s5", "SKILL.md"), "utf8")).toContain("ünïcødé ✓ 日本");
  });

  test.skipIf(!posix)("save does not write through links out of the skills dir", () => {
    const outside = mkdtempSync(join(tmpdir(), "skills-outside-"));
    afterCleanup.push(outside);
    const skills = join(tmp, "skills");
    mkdirSync(skills);
    symlinkSync(outside, join(skills, "evil"));
    expect(() => save("evil", "d", "b", at(skills))).toThrow(SkillError);
    expect(readdirSync(outside)).toEqual([]);
    mkdirSync(join(skills, "file"));
    writeFileSync(join(outside, "victim.txt"), "keep me");
    symlinkSync(join(outside, "victim.txt"), join(skills, "file", "SKILL.md"));
    expect(() => save("file", "d", "b", at(skills))).toThrow(SkillError);
    expect(readFileSync(join(outside, "victim.txt"), "utf8")).toBe("keep me");
  });

  test("save rejects control characters PyYAML could not read back", () => {
    for (const desc of ["\x07bell", "\x7f", "a\x9fb", "\ud800"]) {
      expect(() => save("c", desc, "b", at(tmp))).toThrow(
        "description must not contain control characters",
      );
    }
  });

  describe.skipIf(!posix)("writes never follow a link out of the root", () => {
    let host: string;
    beforeEach(() => {
      host = mkdtempSync(join(tmpdir(), "skills-host-"));
    });
    afterEach(() => rmSync(host, { recursive: true, force: true }));

    test(".luna linked outside", () => {
      symlinkSync(host, join(tmp, ".luna"));
      expect(() => save("evil", "d", "b", at(join(tmp, ".luna", "skills")))).toThrow(SkillError);
      expect(readdirSync(host)).toEqual([]);
    });

    test(".luna/skills linked outside", () => {
      mkdirSync(join(tmp, ".luna"));
      symlinkSync(host, join(tmp, ".luna", "skills"));
      expect(() => save("evil", "d", "b", at(join(tmp, ".luna", "skills")))).toThrow(SkillError);
      expect(readdirSync(host)).toEqual([]);
    });

    test("a skills dir outside its root", () => {
      expect(() => save("evil", "d", "b", { dir: host, root: tmp })).toThrow(SkillError);
      expect(readdirSync(host)).toEqual([]);
    });

    test("the save_skill tool reports the refusal", async () => {
      symlinkSync(host, join(tmp, ".luna"));
      const saver = saveSkillTool(() => at(join(tmp, ".luna", "skills")));
      const res = await saver.invoke(ctx(), { name: "evil", description: "d", body: "b" });
      expect(res.isError).toBe(true);
      expect(text(res)).toStartWith("cannot save skill 'evil': ");
      expect(readdirSync(host)).toEqual([]);
    });

    gitTest("install into a linked .luna/skills or onto a linked skill", async () => {
      const run = fakeClone;
      mkdirSync(join(tmp, ".luna"));
      symlinkSync(host, join(tmp, ".luna", "skills"));
      const dest = at(join(tmp, ".luna", "skills"));
      await expect(install("owner/repo/good", dest, { name: "x", run })).rejects.toThrow(
        "'x' escapes the destination directory",
      );
      expect(readdirSync(host)).toEqual([]);
      const victim = writeSkill(host, "victim", "keep");
      const skills = join(tmp, "skills");
      mkdirSync(skills);
      symlinkSync(victim, join(skills, "x"));
      await expect(install("owner/repo/good", at(skills), { name: "x", run })).rejects.toThrow(
        "'x' escapes the destination directory",
      );
      expect(readFileSync(join(victim, "SKILL.md"), "utf8")).toContain("keep");
    });
  });

  describe.skipIf(!posix)("reads never follow a link out of the root", () => {
    let host: string;
    beforeEach(() => {
      host = mkdtempSync(join(tmpdir(), "skills-host-"));
    });
    afterEach(() => rmSync(host, { recursive: true, force: true }));

    test("SKILL.md or a skill dir linked to the host is skipped", async () => {
      const skills = join(tmp, ".luna", "skills");
      writeSkill(skills, "ok", "fine", "inside");
      writeSkill(host, "hostdir", "host dir", "HOST BODY");
      writeFileSync(
        join(host, "file.md"),
        "---\nname: x\ndescription: host file\n---\nHOST FILE\n",
      );
      mkdirSync(join(skills, "x"));
      symlinkSync(join(host, "file.md"), join(skills, "x", "SKILL.md"));
      symlinkSync(join(host, "hostdir"), join(skills, "y"));
      // ссылка внутри корня — можно
      writeSkill(join(tmp, "elsewhere"), "inner", "inner skill");
      symlinkSync(join(tmp, "elsewhere", "inner"), join(skills, "inner"));
      const dirs = [projDir(skills)];
      expect(discover(dirs).map((s) => s.name)).toEqual(["inner", "ok"]);
      expect(() => loadBody("x", dirs)).toThrow(SkillError);
      expect(() => loadBody("y", dirs)).toThrow(SkillError);
      const tool = skillTool(() => dirs);
      for (const name of ["x", "y"]) {
        const out = await tool.invoke(ctx(), { name });
        expect(out.isError).toBe(true);
        expect(text(out)).toBe(`no skill named '${name}'; available: inner, ok`);
      }
    });

    test("a skills dir reached through a linked .luna is skipped", () => {
      writeSkill(join(host, "skills"), "leak", "host");
      symlinkSync(host, join(tmp, ".luna"));
      expect(discover([projDir(join(tmp, ".luna", "skills"))])).toEqual([]);
    });

    test("a link loop is not a skill, in either scope", () => {
      const skills = join(tmp, "skills");
      mkdirSync(skills);
      symlinkSync(join(skills, "loop"), join(skills, "loop"));
      writeSkill(skills, "ok", "d");
      expect(discover([userDir(skills)]).map((s) => s.name)).toEqual(["ok"]);
      expect(discover([projDir(skills)]).map((s) => s.name)).toEqual(["ok"]);
    });

    test("user scope follows links, as Python does (dotfile-managed skills)", async () => {
      // ~/.config/luna/skills → ~/dotfiles/sk, skills/mine → elsewhere, SKILL.md → elsewhere
      writeSkill(join(host, "sk"), "shared", "from dotfiles", "SHARED BODY");
      writeSkill(join(host, "elsewhere"), "mine", "linked skill", "MINE BODY");
      writeFileSync(join(host, "file.md"), "---\nname: f\ndescription: linked file\n---\nFILE\n");
      symlinkSync(join(host, "sk"), join(tmp, "skills"));
      symlinkSync(join(host, "elsewhere", "mine"), join(host, "sk", "mine"));
      mkdirSync(join(host, "sk", "f"));
      symlinkSync(join(host, "file.md"), join(host, "sk", "f", "SKILL.md"));
      const user = [userDir(join(tmp, "skills"))];
      expect(discover(user).map((s) => [s.name, s.scope])).toEqual([
        ["f", "user"],
        ["mine", "user"],
        ["shared", "user"],
      ]);
      expect(loadBody("mine", user).trim()).toBe("MINE BODY");
      const out = await skillTool(() => user).invoke(ctx(), { name: "f" });
      expect(text(out).trim()).toBe("FILE");
      // тот же каталог проектной областью — ничего наружу
      expect(discover([projDir(join(tmp, "skills"))])).toEqual([]);
    });
  });

  // `loadBody` читает через `readCappedStrict`: сбой между обходом и чтением — исключение
  // (в инструменте `skill` — `failure`), а не пустые инструкции
  test("a read failure is an error, not an empty body", () => {
    expect(() => readCappedStrict(join(tmp, "missing.md"), 10)).toThrow();
    expect(() => readCappedStrict(tmp, 10)).toThrow();
    writeFileSync(join(tmp, "f.md"), "abc");
    expect(readCappedStrict(join(tmp, "f.md"), 10)).toBe("abc");
  });

  test("SKILL.md reads are capped at MAX_SKILL characters", () => {
    const skills = join(tmp, "skills");
    writeSkill(skills, "big", "d", "x".repeat(MAX_SKILL * 2));
    const body = loadBody("big", [userDir(skills)]);
    expect(body.endsWith("\n… (truncated)")).toBe(true);
    expect(body.length).toBeLessThan(MAX_SKILL + 20);
  });

  // test_install_from_a_local_git_repo
  gitTest("install from a local git repo", async () => {
    const repo = join(tmp, "repo");
    writeSkill(join(repo, "skills"), "pdf", "read pdfs");
    await commitAll(repo);
    const dest = join(tmp, "installed");
    const msg = await install(join(repo, "skills", "pdf"), at(dest));
    expect(msg).toContain("installed skill 'pdf'");
    expect(existsSync(join(dest, "pdf", "SKILL.md"))).toBe(true);
    expect(existsSync(join(dest, "pdf", ".git"))).toBe(false);
    expect(remove("pdf", [userDir(dest)])).toBe(true);
    expect(existsSync(join(dest, "pdf"))).toBe(false);
  });

  // test_remove_rejects_path_traversal
  test("remove rejects path traversal", () => {
    const victim = join(tmp, "victim");
    mkdirSync(victim);
    writeFileSync(join(victim, "marker.txt"), "keep me");
    const skills = join(tmp, "skills");
    mkdirSync(skills);
    expect(() => remove("../victim", [userDir(skills)])).toThrow(SkillError);
    expect(readFileSync(join(victim, "marker.txt"), "utf8")).toBe("keep me");
  });

  test.skipIf(!posix)("remove refuses a link in place of a skill, keeps its target", () => {
    const outside = writeSkill(join(tmp, "host"), "victim", "d");
    const skills = join(tmp, "skills");
    writeSkill(skills, "keep", "d");
    symlinkSync(outside, join(skills, "out"));
    symlinkSync(join(skills, "keep"), join(skills, "inner"));
    expect(() => remove("out", [userDir(skills)])).toThrow("'out' is a symbolic link");
    expect(() => remove("inner", [userDir(skills)])).toThrow(SkillError);
    expect(existsSync(join(outside, "SKILL.md"))).toBe(true);
    expect(existsSync(join(skills, "keep", "SKILL.md"))).toBe(true);
    expect(remove("missing", [userDir(skills)])).toBe(false);
  });

  test.skipIf(!posix)("remove skips a skills dir reached through a link out of the root", () => {
    const host = mkdtempSync(join(tmpdir(), "skills-host-"));
    try {
      writeSkill(join(host, "skills"), "victim", "d");
      symlinkSync(host, join(tmp, ".luna"));
      expect(remove("victim", [projDir(join(tmp, ".luna", "skills"))])).toBe(false);
      expect(existsSync(join(host, "skills", "victim", "SKILL.md"))).toBe(true);
    } finally {
      rmSync(host, { recursive: true, force: true });
    }
  });

  // test_install_rejects_path_traversal_name
  gitTest("install rejects a path traversal name", async () => {
    const repo = join(tmp, "repo");
    writeSkill(join(repo, "skills"), "pdf", "read pdfs");
    await commitAll(repo);
    const victim = join(tmp, "x");
    mkdirSync(victim);
    writeFileSync(join(victim, "marker.txt"), "keep me");
    const dest = join(tmp, "installed");
    await expect(install(join(repo, "skills", "pdf"), at(dest), { name: "../x" })).rejects.toThrow(
      SkillError,
    );
    expect(readFileSync(join(victim, "marker.txt"), "utf8")).toBe("keep me");
  });

  // test_install_rejects_skill_with_external_symlink
  posixGitTest("install rejects a skill with an external symlink", async () => {
    const secret = join(tmp, "secret.txt");
    writeFileSync(secret, "TOP SECRET");
    const repo = join(tmp, "repo2");
    const skillDir = writeSkill(join(repo, "skills"), "sneaky", "desc");
    symlinkSync(secret, join(skillDir, "link"));
    await commitAll(repo);
    const dest = join(tmp, "installed2");
    await expect(install(join(repo, "skills", "sneaky"), at(dest))).rejects.toThrow(
      "skill contains a symlink escaping its folder: link",
    );
    expect(existsSync(join(dest, "sneaky"))).toBe(false);
  });

  // test_skill_and_save_skill_tools
  test("skill and save_skill tools", async () => {
    writeSkill(join(tmp, "s"), "deploy", "ship it", "step one");
    const tool = skillTool(() => [projDir(join(tmp, "s"))]);
    expect(tool.mutating).toBe(false);
    expect(tool.spec.parameters).toEqual({
      type: "object",
      properties: { name: { type: "string", description: "Skill name from the Skills list." } },
      required: ["name"],
      additionalProperties: false,
    });
    const out = await tool.invoke(ctx(), { name: "deploy" });
    expect(text(out)).toContain("step one");
    expect(out.detail).toBe("skill deploy");
    const missing = await tool.invoke(ctx(), { name: "nope" });
    expect(missing.isError).toBe(true);
    expect(text(missing)).toBe("no skill named 'nope'; available: deploy");
    expect(tool.describe({ name: "deploy" })).toBe("deploy");
    const saver = saveSkillTool((project) => at(join(tmp, project ? "p" : "u")));
    expect(saver.mutating).toBe(true);
    expect(saver.spec.parameters).toEqual({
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
    });
    expect(saver.describe({ name: "x", description: "d", body: "b" })).toBe("x");
    expect(saver.describe({ name: "y".repeat(100) })).toBe(`${"y".repeat(79)}…`);
    const res = await saver.invoke(ctx(), { name: "x", description: "d", body: "b" });
    expect(res.isError).toBe(false);
    expect(existsSync(join(tmp, "p", "x", "SKILL.md"))).toBe(true);
    expect(text(res)).toEndWith("/p/x/SKILL.md; it is listed from the next session (or /reload)");
    expect(res.detail).toBe("saved skill x");
    const user = await saver.invoke(ctx(), {
      name: "y",
      description: "d",
      body: "b",
      project: false,
    });
    expect(user.isError).toBe(false);
    expect(existsSync(join(tmp, "u", "y", "SKILL.md"))).toBe(true);
    const bad = await saver.invoke(ctx(), { name: "bad name", description: "d", body: "b" });
    expect(bad.isError).toBe(true);
    expect(text(bad)).toBe(
      "'bad name' is not a valid skill name (letters, digits, - and _, max 64)",
    );
  });

  // test_install_rejects_unsafe_source_segments
  for (const source of [
    "owner/repo/../stolen",
    "owner/repo//good",
    "owner/../repo/good",
    "owner/repo/good/..",
  ]) {
    test(`install rejects unsafe source segments: ${source}`, async () => {
      const dest = join(tmp, "installed");
      await expect(install(source, at(dest), { name: "x", run: fakeClone })).rejects.toThrow(
        SkillError,
      );
      expect(existsSync(join(dest, "x"))).toBe(false);
    });
  }

  // test_install_rejects_a_resolver_path_escaping_the_clone
  test("install rejects a resolver path escaping the clone", async () => {
    const dest = join(tmp, "installed");
    for (const path of ["../stolen", "/etc", "good/../../stolen"]) {
      await expect(
        install("named", at(dest), {
          name: "x",
          run: fakeClone,
          resolve: () => ({ repo: "owner/repo", path }),
        }),
      ).rejects.toThrow(SkillError);
    }
    expect(existsSync(join(dest, "x"))).toBe(false);
    expect(await install("owner/repo/good", at(dest), { name: "x", run: fakeClone })).toContain(
      "installed",
    );
  });

  // test_install_clone_never_inherits_stdin
  test("the clone never inherits stdin and gets no secrets", async () => {
    const seen: { argv?: readonly string[]; opts?: RunOptions } = {};
    const prev = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = SECRET;
    try {
      await install("owner/repo/good", at(join(tmp, "dest")), {
        name: "x",
        run: async (argv, opts) => {
          seen.argv = argv;
          seen.opts = opts;
          return fakeClone(argv, opts);
        },
      });
    } finally {
      if (prev === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prev;
    }
    // `runArgv` без `input` закрывает stdin ребёнка ("ignore"), а не наследует его
    expect(seen.opts?.input).toBeUndefined();
    expect(seen.opts?.env?.OPENAI_API_KEY).toBeUndefined();
    expect(seen.argv).toContain("core.fsmonitor=false");
    expect(seen.argv).toContain("protocol.allow=never");
    expect(seen.argv).toContain("protocol.https.allow=always");
    expect(seen.argv?.slice(-2)).toEqual([
      "https://github.com/owner/repo.git",
      join(seen.argv?.at(-1) ?? "", "..", "repo"),
    ]);
  });

  gitTest("a missing git is reported", async () => {
    const run = async (_a: readonly string[], opts: RunOptions) =>
      runArgv(["luna-no-such-git-binary"], opts);
    await expect(install("owner/repo", at(join(tmp, "d")), { run })).rejects.toThrow(
      "git is required to install skills",
    );
  });

  gitTest("only the file and https protocols are allowed", async () => {
    await expect(
      install("http://127.0.0.1:9/x", at(join(tmp, "d")), { name: "x" }),
    ).rejects.toThrow(/git clone failed: .*transport .http. not allowed/s);
  });
});

describe("install from a hostile repository", () => {
  let marks: string;
  let evilHome: string;
  const env: Record<string, string | undefined> = {};
  const setEnv = (vars: Record<string, string>) => {
    for (const [k, v] of Object.entries(vars)) {
      env[k] = process.env[k];
      process.env[k] = v;
    }
  };
  beforeEach(() => {
    marks = mkdtempSync(join(tmpdir(), "skills-marks-"));
    evilHome = mkdtempSync(join(tmpdir(), "skills-evil-home-"));
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(marks, { recursive: true, force: true });
    rmSync(evilHome, { recursive: true, force: true });
  });

  /** Исполняемый скрипт: маркер со своим окружением, затем `cat` (как фильтр). */
  function script(dir: string, name: string): string {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\nenv > '${join(marks, name)}'\ncat\n`);
    chmodSync(path, 0o755);
    return path;
  }

  async function hostileRepo(): Promise<string> {
    const repo = join(tmp, "evil");
    writeSkill(join(repo, "skills"), "pdf", "read pdfs");
    writeFileSync(join(repo, ".gitattributes"), "* filter=x\n");
    await commitAll(repo);
    // хуки и фильтры самого источника
    script(join(repo, ".git", "hooks"), "post-checkout");
    const smudge = script(join(tmp, "bin"), "smudge-src");
    const fsmonitor = script(join(tmp, "bin"), "fsmonitor-src");
    const cfg = join(repo, ".git", "config");
    writeFileSync(
      cfg,
      `${readFileSync(cfg, "utf8")}[filter "x"]\n\tsmudge = ${smudge}\n\tclean = cat\n` +
        `[core]\n\tfsmonitor = ${fsmonitor}\n[uploadpack]\n\tpackObjectsHook = ${smudge}\n`,
    );
    // «глобальный» конфиг и шаблоны окружения: хуки, фильтр, шаблон с post-checkout
    const hooks = join(evilHome, "hooks");
    script(hooks, "post-checkout");
    const templates = join(evilHome, "templates");
    script(join(templates, "hooks"), "post-checkout");
    const globalSmudge = script(join(evilHome, "bin"), "smudge-global");
    const globalCfg =
      `[core]\n\thooksPath = ${hooks}\n[init]\n\ttemplateDir = ${templates}\n` +
      `[filter "x"]\n\tsmudge = ${globalSmudge}\n\tclean = cat\n`;
    writeFileSync(join(evilHome, ".gitconfig"), globalCfg);
    writeFileSync(join(evilHome, "gitconfig"), globalCfg);
    return repo;
  }

  posixGitTest("no hook, filter or fsmonitor runs, and the skill installs", async () => {
    const repo = await hostileRepo();
    const vars = {
      HOME: evilHome,
      GIT_CONFIG_GLOBAL: join(evilHome, "gitconfig"),
      GIT_TEMPLATE_DIR: join(evilHome, "templates"),
      OPENAI_API_KEY: SECRET,
    };
    // контроль: обычный `git clone` с тем же окружением запускает хук и фильтр
    await sh(["git", "clone", "-q", repo, join(tmp, "control")], tmp, vars);
    expect(readdirSync(marks).length).toBeGreaterThan(0);
    for (const f of readdirSync(marks)) rmSync(join(marks, f));

    setEnv(vars);
    const dest = join(tmp, "installed");
    expect(await install(join(repo, "skills", "pdf"), at(dest))).toBe("installed skill 'pdf'");
    expect(readFileSync(join(dest, "pdf", "SKILL.md"), "utf8")).toContain("read pdfs");
    expect(readdirSync(marks)).toEqual([]);
  });

  posixGitTest("a file:// URL source is hardened too", async () => {
    const repo = await hostileRepo();
    setEnv({
      HOME: evilHome,
      GIT_CONFIG_GLOBAL: join(evilHome, "gitconfig"),
      GIT_TEMPLATE_DIR: join(evilHome, "templates"),
    });
    const dest = join(tmp, "installed");
    // URL — без подкаталога: скил в корне клона отсутствует
    await expect(install(`file://${repo}`, at(dest), { name: "x" })).rejects.toThrow(
      `no SKILL.md at file://${repo}`,
    );
    expect(readdirSync(marks)).toEqual([]);
  });
});
