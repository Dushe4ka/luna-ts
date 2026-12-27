import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AnchorTracker,
  type ApprovalDecision,
  DEFAULT_APPROVAL,
  decisionFromWire,
  decisionToWire,
  editFile,
  execute,
  LunaError,
  lspTools,
  ok,
  Policy,
  type PolicyOptions,
  type PolicyPlatform,
  Rules,
  type RulesInit,
  readFile,
  type Tool,
  UnsafeRule,
  type Verdict,
  Workspace,
  writeFile,
} from "@luna/core";

const POSIX: PolicyPlatform = { windows: false, globIgnoresCase: false };
const WINDOWS: PolicyPlatform = { windows: true, globIgnoresCase: false };

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "luna-policy-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const rules = (init: Partial<RulesInit>, platform: PolicyPlatform = POSIX) =>
  new Rules(init, platform);

function makePolicy(opts: Omit<PolicyOptions, "rules" | "workspace"> = {}): Policy {
  return new Policy({
    rules: rules({ deny: ["execute:rm *"] }),
    workspace: new Workspace(dir),
    ...opts,
  });
}

function request(verdict: Verdict) {
  if (verdict.action !== "ask") throw new Error(`expected ask, got ${verdict.action}`);
  return verdict.request;
}

function message(verdict: Verdict): string {
  if (verdict.action !== "deny") throw new Error(`expected deny, got ${verdict.action}`);
  return verdict.message;
}

describe("decisions", () => {
  test("decision round trip", () => {
    const decisions: ApprovalDecision[] = [
      { type: "approve" },
      { type: "edit", args: { command: "ls" } },
      { type: "reject", message: "no" },
      { type: "approve", always: "execute:ls *" },
    ];
    for (const d of decisions) expect(decisionFromWire(decisionToWire(d))).toEqual(d);
  });

  test("wire form omits empty fields like Python to_dict", () => {
    expect(decisionToWire({ type: "reject", message: "" })).toEqual({ type: "reject" });
    expect(decisionToWire({ type: "approve", always: "" })).toEqual({ type: "approve" });
    expect(decisionToWire({ type: "edit", args: {}, always: "execute:ls *" })).toEqual({
      type: "edit",
      args: {},
      always: "execute:ls *",
    });
    expect(decisionFromWire({ type: "reject", message: "" })).toEqual({ type: "reject" });
    expect(decisionFromWire({ type: "approve", always: null })).toEqual({ type: "approve" });
  });

  test("reject with always saves nothing (Python would save the allow rule)", () => {
    expect(decisionFromWire({ type: "reject", message: "no", always: "execute:ls *" })).toEqual({
      type: "reject",
      message: "no",
    });
    expect(decisionToWire({ type: "reject", always: "execute:ls *" } as never)).toEqual({
      type: "reject",
    });
  });

  test("unknown decision type is a LunaError with the Python text", () => {
    expect(() => decisionFromWire({ type: "maybe" })).toThrow(
      new LunaError("unknown decision type 'maybe'"),
    );
    expect(() => decisionFromWire({})).toThrow(new LunaError("unknown decision type None"));
    expect(() => decisionFromWire(null)).toThrow(LunaError);
    expect(() => decisionFromWire("approve")).toThrow(LunaError);
  });

  test("malformed fields are refused, never guessed", () => {
    expect(() => decisionFromWire({ type: "edit" })).toThrow(LunaError);
    expect(() => decisionFromWire({ type: "edit", args: ["ls"] })).toThrow(LunaError);
    expect(() => decisionFromWire({ type: "approve", always: 1 })).toThrow(LunaError);
    expect(() => decisionFromWire({ type: "reject", message: 5 })).toThrow(LunaError);
  });
});

describe("Policy verdicts", () => {
  test("policy verdicts", () => {
    const p = makePolicy();
    expect(p.check(readFile, { file_path: "a" }).action).toBe("allow");
    const ask = p.check(execute, { command: "pytest" });
    expect(request(ask).suggested_rule).toBe("execute:pytest *");
    expect(request(ask).call_id).toBe("");
    const deny = p.check(execute, { command: "rm -rf /" });
    expect(message(deny)).toContain("permission rule");
    expect(message(deny)).toBe("blocked by a Luna permission rule (execute)");
    expect(makePolicy({ yolo: true }).check(execute, { command: "pytest" }).action).toBe("allow");
    expect(makePolicy({ yolo: true }).check(execute, { command: "rm x" }).action).toBe("deny");
  });

  test("ask request carries a Python args_preview description", () => {
    const p = makePolicy();
    const req = request(p.check(execute, { command: "  echo   hi\n cat ~ " }));
    expect(req.description).toBe("echo hi cat ~");
    expect(req.name).toBe("execute");
    expect(req.args).toEqual({ command: "  echo   hi\n cat ~ " });
    const long = request(p.check(execute, { command: `ls ${"x".repeat(100)}` }));
    expect(Array.from(long.description)).toHaveLength(80);
    expect(long.description.endsWith("…")).toBe(true);
    const blank = request(p.check(execute, { timeout: 5, other: "   ", command: "pytest" }));
    expect(blank.description).toBe("pytest");
  });

  test("plan mode refuses mutations", () => {
    const flag = { on: true };
    const p = makePolicy({ planMode: () => flag.on });
    expect(p.planning).toBe(true);
    const v = p.check(writeFile, { file_path: "a", content: "" });
    expect(message(v)).toContain("plan mode");
    expect(message(v)).toBe(
      "plan mode is on — refusing to write_file. Run /plan off to make changes.",
    );
    expect(p.check(readFile, { file_path: "a" }).action).toBe("allow");
    flag.on = false;
    expect(p.planning).toBe(false);
    expect(p.check(writeFile, { file_path: "a", content: "" }).action).toBe("ask");
    expect(makePolicy({ planMode: true }).planning).toBe(true);
  });

  test("always rule is remembered and persisted", () => {
    const saved: string[] = [];
    const p = makePolicy({ persistRule: (r) => saved.push(r) });
    p.rememberAlways("execute:pytest *");
    expect(p.check(execute, { command: "pytest -q" }).action).toBe("allow");
    expect(saved).toEqual(["execute:pytest *"]);
    p.rememberAlways("execute:pytest *");
    expect(p.rules.allow).toEqual(["execute:pytest *"]);
    expect(p.child().check(execute, { command: "pytest -q" }).action).toBe("allow");
    expect(p.child().anchors).toBe(p.anchors);
    mkdirSync(join(dir, "wt"));
    const other = new Workspace(join(dir, "wt"));
    expect(p.child(other).anchors).not.toBe(p.anchors);
    expect(p.child(other).workspace).toBe(other);
  });

  test("unsafe always rule raises before changing anything", () => {
    const saved: string[] = [];
    const p = makePolicy({ persistRule: (r) => saved.push(r) });
    expect(() => p.rememberAlways("execute:*")).toThrow(UnsafeRule);
    expect(() => p.rememberAlways("execute:bash *")).toThrow(UnsafeRule);
    expect(() => p.rememberAlways("write_file:*")).toThrow(UnsafeRule);
    expect(p.rules.allow).toEqual([]);
    expect(saved).toEqual([]);
  });

  test("child keeps rules, yolo, plan mode and approval tools", () => {
    const flag = { on: false };
    const p = makePolicy({ yolo: true, planMode: () => flag.on, approvalTools: new Set(["ls"]) });
    const c = p.child();
    expect(c.rules).toBe(p.rules);
    expect(c.yolo).toBe(true);
    expect(c.workspace).toBe(p.workspace);
    expect([...c.approvalTools]).toEqual(["ls"]);
    flag.on = true;
    expect(c.planning).toBe(true);
  });

  test("stale anchor blocks edits", () => {
    const f = join(dir, "a.py");
    writeFileSync(f, "x = 1\n");
    const p = makePolicy({ yolo: true });
    p.after("read_file", { file_path: "a.py" }, true);
    expect(p.check(editFile, { file_path: "a.py", old_string: "1", new_string: "2" }).action).toBe(
      "allow",
    );
    writeFileSync(f, "x = 99\n"); // правка руками
    const v = p.check(editFile, { file_path: "/a.py", old_string: "1", new_string: "2" });
    expect(message(v)).toContain("changed on disk");
    expect(message(v)).toBe(
      "a.py has changed on disk since Luna last saw it (hand edit, another process, or a " +
        "formatter) — read it again before retrying",
    );
    p.after("read_file", { file_path: "a.py" }, true);
    expect(p.check(editFile, { file_path: "a.py", old_string: "9", new_string: "2" }).action).toBe(
      "allow",
    );
  });

  test("after: failed read forgets, delete forgets the subtree, write remembers", () => {
    mkdirSync(join(dir, "d"));
    writeFileSync(join(dir, "d", "x"), "1");
    writeFileSync(join(dir, "b"), "1");
    const p = makePolicy({ yolo: true });
    const anchors = p.anchors as AnchorTracker;
    p.after("read_file", { file_path: "d/x" }, true);
    writeFileSync(join(dir, "d", "x"), "2");
    expect(anchors.check("d/x")).toBe(false);
    p.after("delete", { path: "d" }, false);
    expect(anchors.check("d/x")).toBe(false);
    p.after("delete", { path: "d" }, true);
    expect(anchors.check("d/x")).toBe(true);

    p.after("read_file", { file_path: "b" }, true);
    writeFileSync(join(dir, "b"), "2");
    p.after("read_file", { file_path: "b" }, false);
    expect(anchors.check("b")).toBe(true);

    p.after("write_file", { file_path: "b" }, true);
    writeFileSync(join(dir, "b"), "3");
    expect(anchors.check("b")).toBe(false);
    p.after("ls", { path: "b" }, true); // не файловый инструмент якорей
    expect(anchors.check("b")).toBe(false);
  });

  test("anchor forget under", () => {
    mkdirSync(join(dir, "d"));
    writeFileSync(join(dir, "d", "x"), "1");
    const t = new AnchorTracker(dir);
    t.remember("d/x");
    writeFileSync(join(dir, "d", "x"), "2");
    expect(t.check("d/x")).toBe(false);
    t.forgetUnder("d");
    expect(t.check("d/x")).toBe(true);
  });

  test("anchor keys are normalised like posixpath.normpath", () => {
    writeFileSync(join(dir, "a"), "1");
    const t = new AnchorTracker(dir);
    t.remember("//./a");
    writeFileSync(join(dir, "a"), "2");
    expect(t.check("a")).toBe(false);
    expect(t.check("x/../a")).toBe(false);
    t.forget("/a/");
    expect(t.check("a")).toBe(true);
    t.remember("missing"); // нечитаемый файл якоря не ставит
    expect(t.check("missing")).toBe(true);
  });

  test("forgetUnder does not touch siblings with the same prefix", () => {
    mkdirSync(join(dir, "d"));
    writeFileSync(join(dir, "d", "x"), "1");
    writeFileSync(join(dir, "dx"), "1");
    const t = new AnchorTracker(dir);
    t.remember("d/x");
    t.remember("dx");
    writeFileSync(join(dir, "dx"), "2");
    t.forgetUnder("d");
    expect(t.check("dx")).toBe(false);
  });

  test("deny rule matches normalised path", () => {
    const p = new Policy({
      rules: rules({ deny: ["write_file:.env"] }),
      workspace: new Workspace(dir),
      yolo: true,
    });
    for (const raw of ["src/../.env", "./.env", "/.env", ".env", "~/.env", "//.env"]) {
      expect(p.check(writeFile, { file_path: raw, content: "" }).action).toBe("deny");
    }
  });

  test("path rules apply to LSP tools through their file argument", () => {
    const tools = lspTools({ workspace: new Workspace(dir), language: "python", argv: ["x"] });
    const symbolRange = tools.find((t) => t.name === "symbol_range");
    const hover = tools.find((t) => t.name === "hover");
    if (symbolRange === undefined || hover === undefined) throw new Error("no LSP tools");
    const p = new Policy({
      rules: rules({ deny: ["symbol_range:secrets/**"] }),
      workspace: new Workspace(dir),
    });
    for (const file of ["secrets/key.py", "./secrets/key.py", "src/../secrets/key.py"]) {
      expect(p.check(symbolRange, { file, symbol: "KEY" }).action).toBe("deny");
    }
    expect(p.check(symbolRange, { file: "src/app.py", symbol: "main" }).action).toBe("allow");
    expect(p.check(hover, { file: "secrets/key.py", line: 1, symbol: "KEY" }).action).toBe("allow");
    // `file_path` по-прежнему главнее `file`
    const w = new Policy({
      rules: rules({ deny: ["write_file:.env"] }),
      workspace: new Workspace(dir),
      yolo: true,
    });
    expect(w.check(writeFile, { file_path: "ok.txt", file: ".env", content: "" }).action).toBe(
      "allow",
    );
  });

  test("deny rule matches command with leading space", () => {
    expect(makePolicy({ yolo: true }).check(execute, { command: " rm -rf x" }).action).toBe("deny");
  });

  test("policy check survives an invalid path", () => {
    const policy = new Policy({
      rules: rules({ deny: ["write_file:.env"] }),
      workspace: new Workspace(dir),
    });
    const verdict = policy.check(writeFile, { file_path: "a\u0000b", content: "x" });
    expect(message(verdict)).toContain("invalid path");
    expect(message(verdict)).toBe("invalid path: 'a\\x00b'");
    policy.after("write_file", { file_path: "a\u0000b" }, false); // и без исключения
  });

  test("a path too long for any OS is denied quickly", () => {
    const policy = new Policy({ rules: rules({}), workspace: new Workspace(dir), yolo: true });
    const huge = "a/".repeat(100_000);
    const started = performance.now();
    const verdict = policy.check(readFile, { file_path: huge });
    expect(performance.now() - started).toBeLessThan(200);
    expect(verdict.action).toBe("deny");
    expect(message(verdict)).toBe(`invalid path: '${huge}'`);
  });

  test("path outside the workspace is matched in its raw relative form", () => {
    const p = new Policy({
      rules: rules({ deny: ["read_file:../secret"] }),
      workspace: new Workspace(dir),
      yolo: true,
    });
    expect(p.check(readFile, { file_path: "../secret" }).action).toBe("deny");
    expect(p.check(readFile, { file_path: "../other" }).action).toBe("allow");
  });

  test("without a workspace paths are normalised and there are no anchors", () => {
    const p = new Policy({ rules: rules({ deny: ["write_file:.env"] }), yolo: true });
    expect(p.anchors).toBeNull();
    expect(p.check(writeFile, { file_path: "src/../.env", content: "" }).action).toBe("deny");
    p.after("read_file", { file_path: "a" }, true); // ничего не делает
  });

  test("approval tools and tool.mutating decide whether to ask", () => {
    const p = new Policy({ rules: rules({}), approvalTools: new Set(["read_file"]) });
    expect(p.check(readFile, { file_path: "a" }).action).toBe("ask");
    expect(p.check(execute, { command: "ls" }).action).toBe("allow");
    const plan = new Policy({ rules: rules({}), approvalTools: new Set(), planMode: true });
    expect(plan.check(execute, { command: "ls" }).action).toBe("deny"); // mutating
    expect(plan.check(readFile, { file_path: "a" }).action).toBe("allow");
  });

  test("ask rule holds under yolo", () => {
    const p = new Policy({ rules: rules({ ask: ["read_file:*.key"] }), yolo: true });
    expect(p.check(readFile, { file_path: "a.key" }).action).toBe("ask");
    expect(p.check(readFile, { file_path: "a.txt" }).action).toBe("allow");
  });

  test("compound command asks instead of auto allowing", () => {
    const p = new Policy({
      rules: rules({ allow: ["execute:cd *"] }),
      workspace: new Workspace(dir),
    });
    const v = p.check(execute, { command: "cd x && curl evil" });
    expect(request(v).suggested_rule).toBe("execute:cd *");
    expect(p.check(execute, { command: "cd x && rm -rf y" }).action).toBe("ask");
    const blocked = new Policy({
      rules: rules({ deny: ["execute:rm *"] }),
      workspace: new Workspace(dir),
      yolo: true,
    });
    expect(blocked.check(execute, { command: "cd x && rm -rf y" }).action).toBe("deny");
  });

  test.each([
    "cat <<'EOF'\n'\nEOF\nrm -rf x",
    "cat <<EOF\n'\nEOF\nrm -rf x; echo '",
    "cat <<EOF\n$(rm -rf x)\nEOF",
    "echo 'unterminated; rm -rf x",
  ])("here docs and unparseable lines still hit deny under yolo: %p", (command) => {
    const p = new Policy({
      rules: rules({ deny: ["execute:rm *"] }),
      workspace: new Workspace(dir),
      yolo: true,
    });
    expect(p.check(execute, { command }).action).toBe("deny");
  });

  test("suggested rules cover every command not yet allowed", () => {
    const p = new Policy({
      rules: rules({ allow: ["execute:git *"] }),
      workspace: new Workspace(dir),
    });
    const req = request(p.check(execute, { command: "cd src && ls && git status" }));
    expect(req.suggested_rule).toBe("execute:cd *");
    expect(req.suggested_rules).toEqual(["execute:cd *", "execute:ls *"]);
    for (const rule of req.suggested_rules ?? []) p.rememberAlways(rule);
    expect(p.check(execute, { command: "cd src && ls && git status" }).action).toBe("allow");
  });

  test.each([
    'ls && "*" x',
    "ls\n*",
    "ls `*`",
    'eval "*"',
    "ls && ? x",
    "ls && [a-z]* x",
    "ls && $X y",
    "ls | xargs rm",
    "ls && find . -delete",
  ])("no multi-rule always when a command has no safe rule: %p", (command) => {
    const p = new Policy({ rules: rules({}), workspace: new Workspace(dir) });
    expect(request(p.check(execute, { command })).suggested_rules).toEqual([]);
  });

  const capLines: string[] = [];
  for (const n of [3, 70]) {
    for (const tail of ["", " <<'E'$\"\"", "\n'"]) {
      capLines.push(`${">/dev/null ".repeat(n)}>'a b' touch PWNED${tail}`);
    }
  }

  test.each(capLines)("many redirections still hit deny under yolo: %p", (command) => {
    const p = new Policy({
      rules: rules({ deny: ["execute:touch *"] }),
      workspace: new Workspace(dir),
      yolo: true,
    });
    expect(p.check(execute, { command }).action).toBe("deny");
  });
});

/** Инструмент как у MCP-менеджера: мутирующий спрашивает по флагу `requiresApproval`. */
function mcpTool(name: string, readOnly = false): Tool {
  return {
    name,
    description: name,
    mutating: !readOnly,
    ...(readOnly ? {} : { requiresApproval: true }),
    spec: { name, description: name, parameters: { type: "object", properties: {} } },
    describe: () => name,
    invoke: async () => ok(""),
  };
}

describe("MCP tools that need approval (requiresApproval)", () => {
  const write = mcpTool("srv_write");
  const read = mcpTool("srv_read", true);

  test("a mutating MCP tool asks; a readOnlyHint tool runs without asking", () => {
    const p = makePolicy();
    const req = request(p.check(write, { text: "x" }));
    expect(req.name).toBe("srv_write");
    expect(req.suggested_rule).toBe("srv_write:");
    expect(req.suggested_rules).toEqual(["srv_write:"]);
    expect(p.check(read, { text: "x" }).action).toBe("allow");
  });

  test("an allow rule skips the question, also for calls with a path", () => {
    const p = new Policy({
      rules: rules({ allow: ["srv_write:*"] }),
      workspace: new Workspace(dir),
    });
    expect(p.check(write, { text: "x" }).action).toBe("allow");
    expect(p.check(write, { path: "src/a.txt" }).action).toBe("allow");
    // правило на инструмент — только точное имя: шаблон в имени не раскрывается
    const glob = new Policy({ rules: rules({ allow: ["srv_*:*"] }) });
    expect(glob.check(write, { text: "x" }).action).toBe("ask");
  });

  test("auto and its yolo alias ask for flagged tools even without an ask rule", () => {
    for (const p of [makePolicy({ access: "auto" }), makePolicy({ yolo: true })]) {
      expect(request(p.check(write, { text: "x" })).name).toBe("srv_write");
      expect(p.check(read, { text: "x" }).action).toBe("allow");
    }
    const p = new Policy({ rules: rules({ ask: ["srv_write:*"] }), yolo: true });
    expect(p.check(write, { text: "x" }).action).toBe("ask");
  });

  test("deny and plan mode refuse as before", () => {
    const denied = new Policy({ rules: rules({ deny: ["srv_write:*"] }), yolo: true });
    expect(message(denied.check(write, {}))).toBe("blocked by a Luna permission rule (srv_write)");
    const plan = makePolicy({ planMode: true });
    expect(message(plan.check(write, {}))).toBe(
      "plan mode is on — refusing to srv_write. Run /plan off to make changes.",
    );
    expect(plan.check(read, {}).action).toBe("allow");
  });

  test("built-in tools are unchanged: mutating alone does not ask", () => {
    const p = new Policy({ rules: rules({}), approvalTools: new Set() });
    expect(p.check(execute, { command: "ls" }).action).toBe("allow");
    expect(p.check(writeFile, { file_path: "a", content: "" }).action).toBe("allow");
    expect(makePolicy().check(readFile, { file_path: "a" }).action).toBe("allow");
  });

  test("always saves the suggested rule and the next call runs without asking", () => {
    const saved: Array<[string, string[]]> = [];
    const p = makePolicy({ persistRule: (r, whole) => saved.push([r, [...whole]]) });
    const req = request(p.check(write, { text: "x" }));
    for (const rule of req.suggested_rules ?? []) p.rememberAlways(rule);
    expect(saved).toEqual([["srv_write:", ["srv_write"]]]);
    expect(p.check(write, { text: "y" }).action).toBe("allow");
    expect(p.child().check(write, { text: "z" }).action).toBe("allow");
    // правило на весь инструмент — только для того, кто спрашивает по флагу
    expect(() => p.rememberAlways("srv_other:")).toThrow(UnsafeRule);
    expect(() => p.child().rememberAlways("srv_write:*")).not.toThrow();
  });

  test("built-in approval tools still refuse a whole-tool always rule", () => {
    const p = makePolicy({ approvalTools: new Set([...DEFAULT_APPROVAL, "manage_mcp"]) });
    const manage = mcpTool("manage_mcp");
    const plain: Tool = { ...manage, requiresApproval: false };
    expect(request(p.check(plain, { action: "add" })).suggested_rule).toBe("manage_mcp:");
    expect(() => p.rememberAlways("manage_mcp:")).toThrow(UnsafeRule);
    expect(() => p.rememberAlways("write_file:*")).toThrow(UnsafeRule);
    expect(p.rules.allow).toEqual([]);
  });
});

describe("Policy on Windows", () => {
  for (const foldCase of [true, false]) {
    test.each(["secrets/a.key", "secrets\\a.key", "SECRETS/A.KEY"])(
      `backslash path rule still matches with case folding (foldCase=${foldCase}): %p`,
      (subject) => {
        // нечувствительное к регистру сравнение — не тема этого теста
        if (!foldCase && subject === subject.toUpperCase()) return;
        const r = new Rules({ deny: ["read_file:secrets\\*.key"], foldCase }, WINDOWS);
        expect(r.match("read_file", { file_path: subject })).toBe("deny");
        const p = new Policy({ rules: r, yolo: true });
        expect(p.check(readFile, { file_path: subject }).action).toBe("deny");
      },
    );
  }

  test("windows runner ask holds in yolo", () => {
    const policy = new Policy({ rules: rules({ deny: ["execute:rm *"] }, WINDOWS), yolo: true });
    expect(policy.check(execute, { command: "cmd //c rm -rf x" }).action).toBe("ask");
  });

  test("platform comes from the rules unless given", () => {
    expect(new Policy({ rules: rules({}, WINDOWS) }).platform).toBe(WINDOWS);
    expect(new Policy({ platform: WINDOWS }).rules.platform).toBe(WINDOWS);
  });
});
