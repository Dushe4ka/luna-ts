import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { READ_ONLY, WRITE_TOOLS } from "@luna/core";
import { LunaConfigError } from "../src/config/credentials.ts";
import {
  loadSubagentsFor,
  SubagentCatalog,
  subagentFiles,
  subagentStamp,
  subagentSummaries,
} from "../src/extensions/subagents.ts";
import { cleanup, type Env, makeEnv } from "./support/server.ts";

let tmp: string;
let env: Env;
let wd: string;

beforeEach(() => {
  ({ tmp, env } = makeEnv("субагенты-"));
  wd = join(tmp, "проект с пробелом");
  mkdirSync(wd);
  wd = realpathSync.native(wd);
});
afterEach(() => cleanup(tmp));

const project = (body: string) => {
  mkdirSync(join(wd, ".luna"), { recursive: true });
  writeFileSync(join(wd, ".luna", "subagents.toml"), body);
};
const user = (body: string) => {
  const path = subagentFiles(wd, env)[0];
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
};

describe("subagent files (PY tests/test_subagents.py)", () => {
  test("a mutating subagent without unsafe is rejected", () => {
    project('[subagent.impl]\ndescription = "x"\ntools = ["execute", "read_file"]\n');
    expect(() => loadSubagentsFor(wd, env, () => {})).toThrow(LunaConfigError);
    expect(() => loadSubagentsFor(wd, env, () => {})).toThrow("unsafe = true");
  });

  test("an unsafe mutating subagent loads and warns", () => {
    project(
      '[subagent.impl]\ndescription = "x"\ntools = ["write_file", "read_file"]\nunsafe = true\n',
    );
    const warns: string[] = [];
    const subs = loadSubagentsFor(wd, env, (t) => warns.push(t));
    expect(subs.impl?.tools).toEqual(["write_file", "read_file"]);
    expect(subs.impl?.unsafe).toBe(true);
    expect(warns[0]).toContain("impl");
  });

  test("built-ins are present and the read-only ones are safe", () => {
    const subs = loadSubagentsFor(wd, env);
    for (const name of ["researcher", "reviewer", "general-purpose"])
      expect(subs).toHaveProperty(name);
    for (const name of ["researcher", "reviewer"]) {
      expect(subs[name]?.tools.filter((t) => WRITE_TOOLS.includes(t))).toEqual([]);
    }
  });

  test("a subagent without tools is read-only", () => {
    project('[subagent.helper]\ndescription = "help"\nprompt = "you help"\n');
    const helper = loadSubagentsFor(wd, env).helper;
    expect(helper?.tools).toEqual([...READ_ONLY]);
    expect([helper?.description, helper?.prompt]).toEqual(["help", "you help"]);
  });

  test("a user subagent is parsed", () => {
    user(
      '[subagent.docs]\ndescription = "write docs"\nprompt = "You write docs."\n' +
        'tools = ["read_file", "write_file"]\nunsafe = true\n',
    );
    expect(subagentSummaries(wd, env)).toContainEqual(["docs", "write docs"]);
  });

  test("the project file overrides the user file", () => {
    const [userPath, projectPath] = subagentFiles(wd, env);
    expect(userPath).toBe(join(env.XDG_CONFIG_HOME as string, "luna", "subagents.toml"));
    expect(projectPath).toBe(join(wd, ".luna", "subagents.toml"));
    user('[subagent.a]\ndescription = "user"\n');
    project('[subagent.a]\ndescription = "project"\n');
    expect(loadSubagentsFor(wd, env).a?.description).toBe("project");
  });

  test("a forbidden tool name is rejected; unknown names load", () => {
    user('[subagent.x]\ndescription = "d"\ntools = ["task"]\n');
    expect(() => loadSubagentsFor(wd, env)).toThrow("cannot use");
    user('[subagent.x]\ndescription = "d"\ntools = ["frobnicate"]\n');
    expect(loadSubagentsFor(wd, env).x?.tools).toEqual(["frobnicate"]);
  });

  test("the stamp follows the content, also for an edit of the same size", () => {
    const empty = subagentStamp(wd, env);
    project('[subagent.a]\nprompt = "a"\n');
    const a = subagentStamp(wd, env);
    expect(a).not.toBe(empty);
    project('[subagent.a]\nprompt = "b"\n');
    expect(subagentStamp(wd, env)).not.toBe(a);
    rmSync(join(wd, ".luna", "subagents.toml"));
    expect(subagentStamp(wd, env)).toBe(empty);
  });
});

describe("SubagentCatalog (R1)", () => {
  const catalog = (warns: string[] = []) =>
    new SubagentCatalog({ workdir: wd, env, onWarn: (t) => warns.push(t) });

  test("a new profile is seen on the next read", () => {
    const cat = catalog();
    expect(cat.names().has("fresh")).toBe(false);
    project('[subagent.fresh]\ndescription = "new"\n');
    expect(cat.names().has("fresh")).toBe(true);
    expect(cat.current().fresh?.description).toBe("new");
  });

  test("an edit of the same size is picked up", () => {
    project('[subagent.a]\nprompt = "a"\n');
    const cat = catalog();
    expect(cat.current().a?.prompt).toBe("a");
    project('[subagent.a]\nprompt = "b"\n');
    expect(cat.current().a?.prompt).toBe("b");
  });

  test("an unchanged file keeps the same profiles object", () => {
    const cat = catalog();
    expect(cat.current()).toBe(cat.current());
  });

  test("a broken file mid-session keeps the previous profiles and warns once", () => {
    project('[subagent.a]\nprompt = "a"\n');
    const warns: string[] = [];
    const cat = catalog(warns);
    project("[subagent.a\n");
    expect(cat.current().a?.prompt).toBe("a");
    expect(cat.current().a?.prompt).toBe("a");
    expect(warns).toHaveLength(1);
    expect(warns[0]).toStartWith("subagents.toml: cannot read ");
    expect(warns[0]).toEndWith("; the previous subagents stay in use");
    expect(cat.problem()).toStartWith("cannot read ");
    // другая битая версия — ещё одно предупреждение
    project("[subagent.a\n\n");
    cat.current();
    expect(warns).toHaveLength(2);
    project('[subagent.a]\nprompt = "fixed"\n');
    expect(cat.current().a?.prompt).toBe("fixed");
    expect(cat.problem()).toBeNull();
  });

  test("a disabled profile disappears", () => {
    const cat = catalog();
    expect(cat.names().has("reviewer")).toBe(true);
    project("[subagent.reviewer]\ndisabled = true\n");
    expect(cat.names().has("reviewer")).toBe(false);
  });

  test("the first load of a broken file fails closed", () => {
    project('[subagent.x]\ntools = ["task"]\n');
    expect(() => catalog()).toThrow(LunaConfigError);
  });
});
