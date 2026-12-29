import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUILTIN_SUBAGENTS,
  CHILD_FORBIDDEN,
  childPrompt,
  DEFAULT_DYNAMIC,
  ISOLATION,
  LunaError,
  loadSubagents,
  makeSpec,
  READ_ONLY,
  renderResult,
  SubagentConfigError,
  type SubagentSpec,
  specFromDict,
  specToDict,
  specWrites,
  subagentResult,
  VALID_TOOLS,
  WRITE_TOOLS,
} from "@luna/core";

const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "luna-subagents-")));
afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

let seq = 0;
/** Отдельный каталог на тест: файлы не мешают друг другу. */
function fresh(): string {
  const d = join(dir, `t${seq++}`);
  mkdirSync(d);
  return d;
}

describe("constants", () => {
  test("tool sets and isolation match Python", () => {
    expect(READ_ONLY).toEqual(["ls", "read_file", "glob", "grep"]);
    expect(WRITE_TOOLS).toEqual(["write_file", "edit_file", "delete", "execute"]);
    expect([...VALID_TOOLS].sort()).toEqual([...READ_ONLY, ...WRITE_TOOLS, "write_todos"].sort());
    expect(ISOLATION).toEqual(["auto", "none", "worktree"]);
    expect(new SubagentConfigError("x")).toBeInstanceOf(LunaError);
  });

  // test_dynamic_settings_defaults_and_forbidden_set
  test("dynamic settings defaults and the forbidden set", () => {
    expect(DEFAULT_DYNAMIC).toEqual({ enabled: true, allowWrite: false, models: [], maxSteps: 30 });
    expect([...CHILD_FORBIDDEN].sort()).toEqual(
      [
        "apply_assignment",
        "ask_user",
        "delegate",
        "manage_mcp",
        "manage_skills",
        "save_skill",
        "task",
        "task_cancel",
        "task_status",
      ].sort(),
    );
  });

  test("built-in subagents keep the Python texts", () => {
    expect(Object.keys(BUILTIN_SUBAGENTS)).toEqual(["researcher", "reviewer", "general-purpose"]);
    const researcher = BUILTIN_SUBAGENTS.researcher as SubagentSpec;
    expect(researcher.description).toBe(
      "Investigate the codebase, docs or a question and report back. Read-only.",
    );
    expect(researcher.prompt).toBe(
      "You explore and report. You never modify files or run mutating commands. " +
        "End with a concise report: findings, evidence (paths and lines), open questions.",
    );
    const gp = BUILTIN_SUBAGENTS["general-purpose"] as SubagentSpec;
    expect(gp.tools).toEqual([...READ_ONLY, ...WRITE_TOOLS, "write_todos"]);
    expect(gp.unsafe).toBe(true);
    expect(gp.description).toBe(
      "Do a self-contained multi-step task end to end; " +
        "may edit files (in its own git worktree when possible).",
    );
    expect((BUILTIN_SUBAGENTS.reviewer as SubagentSpec).prompt).toBe(
      "You review code critically and return concrete, prioritised findings with paths and lines.",
    );
  });
});

describe("spec", () => {
  test("makeSpec defaults", () => {
    const spec = makeSpec("x", "d", "p");
    expect(spec).toEqual({
      name: "x",
      description: "d",
      prompt: "p",
      tools: READ_ONLY,
      model: null,
      unsafe: false,
      isolation: "auto",
      maxSteps: 30,
      maxCost: null,
      skills: [],
      context: "",
      auto: false,
      disabled: false,
      version: 1,
    });
    expect(specWrites(spec)).toBe(false);
  });

  // test_spec_round_trips_through_a_dict
  test("spec round-trips through a dict", () => {
    const spec = makeSpec("mig", "migrations", "p", {
      tools: ["read_file", "mcp__db__query"],
      model: "fast",
      skills: ["sql"],
      context: "db is postgres",
      auto: true,
      version: 3,
    });
    const data = specToDict(spec);
    expect(data.tools).toEqual(["read_file", "mcp__db__query"]);
    expect(data.skills).toEqual(["sql"]);
    expect(Object.keys(data)).toEqual([
      "name",
      "description",
      "prompt",
      "tools",
      "model",
      "unsafe",
      "isolation",
      "max_steps",
      "max_cost",
      "skills",
      "context",
      "auto",
      "disabled",
      "version",
    ]);
    expect(specFromDict(JSON.parse(JSON.stringify(data)))).toEqual(spec);
    // неизвестные ключи (из более новой Luna) пропускаются, недостающие — по умолчанию
    expect(specFromDict({ name: "x", description: "d", prompt: "p", new: 1 })).toEqual(
      makeSpec("x", "d", "p"),
    );
  });

  test("specFromDict rejects wrong types", () => {
    expect(() => specFromDict({ name: "x", description: "d" })).toThrow(TypeError);
    expect(() => specFromDict({ name: "x", description: "d", prompt: "p", tools: "a" })).toThrow(
      TypeError,
    );
    expect(() =>
      specFromDict({ name: "x", description: "d", prompt: "p", max_steps: 1.5 }),
    ).toThrow(TypeError);
    expect(() =>
      specFromDict({ name: "x", description: "d", prompt: "p", isolation: "sometimes" }),
    ).toThrow(TypeError);
  });

  // test_profile_mutating_tool_needs_unsafe / test_code_built_spec_keeps_builtin_write_tools
  // (часть спецификации; сам запуск — в задаче 5)
  test("a code-built spec with built-in write tools writes; an MCP tool needs unsafe", () => {
    expect(specWrites(makeSpec("w", "d", "p", { tools: ["read_file", "write_file"] }))).toBe(true);
    const db = makeSpec("db", "d", "p", { tools: ["read_file", "mcp__db__write"] });
    expect(specWrites(db)).toBe(false);
    expect(specWrites({ ...db, unsafe: true })).toBe(true);
  });

  test("childPrompt joins role, parent context and skills", () => {
    const spec = makeSpec("x", "d", "role  \n", { context: "  ctx \n" });
    expect(childPrompt(spec, [["sql", " body \n"]])).toBe(
      "role\n\n# Context from the parent agent\n\nctx\n\n# Skill: sql\n\nbody",
    );
    expect(childPrompt(makeSpec("x", "d", "role"), [])).toBe("role");
  });
});

describe("loadSubagents", () => {
  // test_load_subagents_validation
  test("loader: overrides, unsafe and unknown tools", () => {
    const d = fresh();
    const good = join(d, "a.toml");
    writeFileSync(
      good,
      '[subagent.researcher]\ndescription = "mine"\nprompt = "p"\n' +
        '[subagent.fixer]\ntools = ["read_file", "edit_file"]\nunsafe = true\nisolation = "none"\n',
    );
    const warned: string[] = [];
    const specs = loadSubagents([good, join(d, "missing.toml")], {
      onWarn: (t) => warned.push(t),
    });
    expect(specs.researcher?.description).toBe("mine");
    expect(specWrites(specs.fixer as SubagentSpec)).toBe(true);
    expect(specs.fixer?.isolation).toBe("none");
    expect(specs["general-purpose"]).toBeDefined();
    expect(warned).toContain(
      "subagent 'fixer' may change files or run commands (rules, approvals and undo still apply)",
    );
    expect(warned).toContain(
      "subagent 'fixer': isolation = \"none\" is ignored: subagents that change files always run in a git worktree",
    );
    const bad = join(d, "b.toml");
    writeFileSync(bad, '[subagent.x]\ntools = ["edit_file"]\n');
    expect(() => loadSubagents([bad])).toThrow(/unsafe = true/);
    expect(() => loadSubagents([bad])).toThrow(
      "subagent 'x' requests ['edit_file']; add 'unsafe = true' to [subagent.x] to allow it to change the repository",
    );
    writeFileSync(bad, '[subagent.x]\ntools = ["teleport"]\n');
    expect(loadSubagents([bad]).x?.tools).toEqual(["teleport"]);
  });

  test("malformed values name the file and the key", () => {
    const f = join(fresh(), "s.toml");
    writeFileSync(f, "[subagent.x]\nmax_steps = true\n");
    expect(() => loadSubagents([f])).toThrow(
      `${f}: [subagent.x] max_steps must be an integer, got True`,
    );
    writeFileSync(f, '[subagent.x]\nunsafe = "yes"\n');
    expect(() => loadSubagents([f])).toThrow(
      `${f}: [subagent.x] unsafe must be a boolean (unsafe = true or unsafe = false), got 'yes'`,
    );
  });

  // test_malformed_subagent_values_name_the_file_and_key (параметризованный)
  test.each([
    ['tools = "read_file"', "tools must be a list of strings, got 'read_file'"],
    ["tools = [1, 2]", "tools must be a list of strings, got [1, 2]"],
    ["max_steps = 'many'", "max_steps must be an integer, got 'many'"],
    ["max_steps = true", "max_steps must be an integer, got True"],
    ["max_steps = 1.5", "max_steps must be an integer, got 1.5"],
    ["max_cost = 'cheap'", "max_cost must be a number, got 'cheap'"],
    ["max_cost = true", "max_cost must be a number, got True"],
    ["model = 5", "model must be a string, got 5"],
    ["description = 5", "description must be a string, got 5"],
    ["prompt = ['a']", "prompt must be a string, got ['a']"],
    ["unsafe = 'yes'", "unsafe must be a boolean (unsafe = true or unsafe = false), got 'yes'"],
    ["isolation = 3", "isolation must be a string, got 3"],
    ["version = 'v2'", "version must be an integer, got 'v2'"],
  ])("malformed value %s is named", (body, message) => {
    const bad = join(fresh(), "bad.toml");
    writeFileSync(bad, `[subagent.x]\n${body}\n`);
    expect(() => loadSubagents([bad])).toThrow(`${bad}: [subagent.x] ${message}`);
    expect(() => loadSubagents([bad])).toThrow(SubagentConfigError);
  });

  // test_subagent_entry_that_is_not_a_table_is_a_config_error
  test("a subagent entry that is not a table is a config error", () => {
    const bad = join(fresh(), "bad.toml");
    writeFileSync(bad, "[subagent]\nx = 1\n");
    expect(() => loadSubagents([bad])).toThrow(`${bad}: [subagent.x] must be a table`);
    writeFileSync(bad, "subagent = 1\n");
    expect(() => loadSubagents([bad])).toThrow(
      `${bad}: 'subagent' must be a table of [subagent.<name>]`,
    );
  });

  test("broken TOML cannot be read", () => {
    const bad = join(fresh(), "bad.toml");
    writeFileSync(bad, "[subagent.x\n");
    expect(() => loadSubagents([bad])).toThrow(`cannot read ${bad}: `);
    writeFileSync(bad, '﻿[subagent.x]\nprompt = "p"\n');
    expect(() => loadSubagents([bad])).toThrow(`cannot read ${bad}: `);
    writeFileSync(bad, Buffer.from([0xff, 0xfe, 0x00]));
    expect(() => loadSubagents([bad])).toThrow(`cannot read ${bad}: `);
  });

  test("an empty file or no subagent table keeps the built-ins", () => {
    const f = join(fresh(), "s.toml");
    writeFileSync(f, "");
    expect(Object.keys(loadSubagents([f]))).toEqual(Object.keys(BUILTIN_SUBAGENTS));
    expect(loadSubagents([])).toEqual({ ...BUILTIN_SUBAGENTS });
  });

  // test_loader_accepts_mcp_tools_skills_and_context
  test("loader accepts MCP tools, skills and context", () => {
    const f = join(fresh(), "s.toml");
    writeFileSync(
      f,
      '[subagent.db]\ntools = ["read_file", "mcp__db__query"]\n' +
        'skills = ["sql"]\ncontext = "postgres 16"\nauto = true\nversion = 2\n' +
        'model = "fast"\nmax_steps = 12\nmax_cost = 1\n',
    );
    const spec = loadSubagents([f]).db as SubagentSpec;
    expect(spec.tools).toEqual(["read_file", "mcp__db__query"]);
    expect([spec.skills, spec.context, spec.auto, spec.version]).toEqual([
      ["sql"],
      "postgres 16",
      true,
      2,
    ]);
    expect([spec.model, spec.maxSteps, spec.maxCost]).toEqual(["fast", 12, 1]);
    expect([spec.description, spec.prompt]).toEqual(["db", "You are the db subagent."]);
  });

  // test_loader_rejects_delegation_tools_and_skips_disabled
  test("loader rejects delegation tools and skips disabled", () => {
    const f = join(fresh(), "s.toml");
    writeFileSync(f, '[subagent.x]\ntools = ["read_file", "task"]\n');
    expect(() => loadSubagents([f])).toThrow(
      "subagent 'x' cannot use ['task']: subagents do not delegate or change extensions",
    );
    writeFileSync(f, '[subagent.x]\ntools = ["delegate"]\n');
    expect(() => loadSubagents([f])).toThrow(SubagentConfigError);
    writeFileSync(f, '[subagent.off]\nprompt = "p"\ndisabled = true\n');
    expect(loadSubagents([f]).off).toBeUndefined();
    writeFileSync(f, "[subagent.reviewer]\ndisabled = true\n");
    expect(loadSubagents([f]).reviewer).toBeUndefined();
  });

  // test_loader_type_checks_the_new_keys
  test("loader type-checks the new keys", () => {
    const f = join(fresh(), "s.toml");
    writeFileSync(f, '[subagent.x]\nskills = "sql"\n');
    expect(() => loadSubagents([f])).toThrow(/skills must be a list of strings/);
    writeFileSync(f, '[subagent.x]\nauto = "yes"\n');
    expect(() => loadSubagents([f])).toThrow(/auto must be a boolean/);
  });

  test("isolation outside the allowed set is an error", () => {
    const f = join(fresh(), "s.toml");
    writeFileSync(f, '[subagent.x]\nisolation = "docker"\n');
    expect(() => loadSubagents([f])).toThrow(
      "subagent 'x': isolation must be one of ('auto', 'none', 'worktree')",
    );
  });

  test("an integer-valued float is accepted as a step count (ruling)", () => {
    const f = join(fresh(), "s.toml");
    writeFileSync(f, "[subagent.x]\nmax_steps = 30.0\n");
    expect(loadSubagents([f]).x?.maxSteps).toBe(30);
  });

  // tests/test_subagents.py (8): на уровне ядра файлы передаются списком
  test("mutating subagent without unsafe is rejected", () => {
    const f = join(fresh(), "subagents.toml");
    writeFileSync(f, '[subagent.impl]\ndescription = "x"\ntools = ["execute", "read_file"]\n');
    expect(() => loadSubagents([f], { onWarn: () => {} })).toThrow(/unsafe = true/);
  });

  test("unsafe mutating subagent loads and warns", () => {
    const f = join(fresh(), "subagents.toml");
    writeFileSync(
      f,
      '[subagent.impl]\ndescription = "x"\ntools = ["write_file", "read_file"]\nunsafe = true\n',
    );
    const warns: string[] = [];
    const subs = loadSubagents([f], { onWarn: (t) => warns.push(t) });
    expect(subs.impl?.tools).toEqual(["write_file", "read_file"]);
    expect(subs.impl?.unsafe).toBe(true);
    expect(warns[0]).toContain("impl");
  });

  test("built-ins are present and the read-only ones are safe", () => {
    const subs = loadSubagents([join(fresh(), "subagents.toml")]);
    for (const name of ["researcher", "reviewer", "general-purpose"]) {
      expect(subs[name]).toBeDefined();
    }
    for (const name of ["researcher", "reviewer"]) {
      const spec = subs[name] as SubagentSpec;
      expect(spec.tools.some((t) => WRITE_TOOLS.includes(t))).toBe(false);
      expect(specWrites(spec)).toBe(false);
    }
  });

  test("user subagent without a tools key is read-only", () => {
    const f = join(fresh(), "subagents.toml");
    writeFileSync(f, '[subagent.helper]\ndescription = "help"\nprompt = "you help"\n');
    const helper = loadSubagents([f]).helper as SubagentSpec;
    expect(helper.tools).toEqual(READ_ONLY);
    expect([helper.description, helper.prompt]).toEqual(["help", "you help"]);
  });

  test("an unsafe string value does not count as consent", () => {
    const f = join(fresh(), "subagents.toml");
    writeFileSync(
      f,
      '[subagent.x]\ndescription = "x"\ntools = ["execute", "read_file"]\nunsafe = "yes"\n',
    );
    expect(() => loadSubagents([f], { onWarn: () => {} })).toThrow(/unsafe = true/);
  });

  test("user subagent is parsed", () => {
    const f = join(fresh(), "subagents.toml");
    writeFileSync(
      f,
      '[subagent.docs]\ndescription = "write docs"\nprompt = "You write docs."\n' +
        'tools = ["read_file", "write_file"]\nunsafe = true\n',
    );
    const docs = loadSubagents([f]).docs as SubagentSpec;
    expect([docs.name, docs.description]).toEqual(["docs", "write docs"]);
  });

  test("project file overrides user file", () => {
    const d = fresh();
    const user = join(d, "user.toml");
    const project = join(d, "project.toml");
    writeFileSync(user, '[subagent.a]\ndescription = "user"\n');
    writeFileSync(project, '[subagent.a]\ndescription = "project"\n');
    expect(loadSubagents([user, project]).a?.description).toBe("project");
  });

  test("forbidden tool name is rejected and unknown names load", () => {
    const f = join(fresh(), "subagents.toml");
    writeFileSync(f, '[subagent.x]\ndescription = "d"\ntools = ["task"]\n');
    expect(() => loadSubagents([f])).toThrow(/cannot use/);
    writeFileSync(f, '[subagent.x]\ndescription = "d"\ntools = ["frobnicate"]\n');
    expect(loadSubagents([f]).x?.tools).toEqual(["frobnicate"]);
  });
});

describe("renderResult", () => {
  test("plain answer, failure and session tail", () => {
    expect(renderResult(subagentResult("r", true, "  hi \n"))).toBe("hi");
    expect(renderResult(subagentResult("r", true, ""))).toBe("(the subagent gave no answer)");
    expect(renderResult(subagentResult("r", false, "partial", "boom", { sessionId: "s1" }))).toBe(
      "subagent r failed: boom\n\npartial\n\n" +
        "[subagent session s1; pass it as resume to continue this subagent]",
    );
  });

  test("subagentResult defaults", () => {
    expect(subagentResult("r", true, "t")).toEqual({
      name: "r",
      ok: true,
      text: "t",
      error: "",
      branch: null,
      base: null,
      diffstat: "",
      patch: null,
      newPatch: null,
      sessionId: "",
      steps: 0,
      cost: 0,
      hitMaxSteps: false,
      cancelled: false,
      dynamic: false,
      spec: null,
      prevTip: null,
      gitProject: false,
    });
  });

  const p = ".luna/worktrees/s1.patch";
  const n = ".luna/worktrees/s1.new.patch";
  const head =
    "done\n\n[changes are committed on branch luna/sub/s1 in Luna's subagent repository; diff stat:\n";

  test("git project, first run: --3way with the fallback", () => {
    const r = subagentResult("w", true, "done", "", {
      branch: "luna/sub/s1",
      base: "abc",
      diffstat: " a.txt | 1 +",
      patch: p,
      gitProject: true,
    });
    expect(renderResult(r)).toBe(
      `${head} a.txt | 1 +\napply them to the main working tree with:\n` +
        `git apply --3way --binary ${p}\n` +
        "(--3way merges them with later edits and stages the result; " +
        `if git says a blob is missing or the files are not tracked, use: git apply --binary ${p})]`,
    );
  });

  test("git project, after resume: new and all changes", () => {
    const r = subagentResult("w", true, "done", "", {
      branch: "luna/sub/s1",
      base: "abc",
      patch: p,
      newPatch: n,
      prevTip: "def",
      gitProject: true,
      sessionId: "s1",
    });
    expect(renderResult(r)).toBe(
      `${head}no changes\napply them to the main working tree with:\n` +
        `new changes since the last run: git apply --3way --binary ${n}\n` +
        `all changes: git apply --3way --binary ${p}\n` +
        "(--3way merges them with later edits and stages the result; " +
        `if git says a blob is missing or the files are not tracked, use: git apply --binary ${n})]` +
        "\n\n[subagent session s1; pass it as resume to continue this subagent]",
    );
  });

  test("no git project: plain git apply, no --3way", () => {
    const first = subagentResult("w", true, "done", "", {
      branch: "luna/sub/s1",
      diffstat: "x",
      patch: p,
    });
    expect(renderResult(first)).toBe(
      `${head}x\napply them to the main working tree with: git apply --binary ${p}]`,
    );
    const resumed = { ...first, newPatch: n };
    const text = renderResult(resumed);
    expect(text).toBe(
      `${head}x\napply them to the main working tree with:\n` +
        `new changes since the last run: git apply --binary ${n}\n` +
        `all changes: git apply --binary ${p}]`,
    );
    expect(text).not.toContain("--3way");
  });
});
