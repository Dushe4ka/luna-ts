import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkArgs,
  jsonTool,
  LocalSandbox,
  newToolState,
  ok,
  optStr,
  type ToolContext,
  ToolError,
  toAbsPath,
  Workspace,
} from "@luna/core";

const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "luna-json-")));
afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
const ws = new Workspace(toAbsPath(dir));
const ctx = (signal = new AbortController().signal): ToolContext => ({
  workspace: ws,
  signal,
  sessionId: "s",
  callId: "c",
  state: newToolState(),
  sandbox: new LocalSandbox(),
  emit: () => {},
});

const SCHEMA = {
  properties: {
    action: { type: "string", enum: ["add", "remove"] },
    count: { type: "integer" },
    tags: { type: "array", items: { type: "string" } },
  },
  required: ["action"],
} as const;

describe("checkArgs (Python _bind / _check)", () => {
  test("valid arguments", () => {
    expect(checkArgs(SCHEMA, { action: "add", count: 2, tags: ["a"] })).toBeNull();
  });

  test("unknown arguments are named, sorted", () => {
    expect(checkArgs(SCHEMA, { action: "add", zeta: 1, alpha: 2 })).toBe(
      "unknown argument(s): alpha, zeta",
    );
  });

  test("missing required arguments", () => {
    expect(checkArgs(SCHEMA, {})).toBe("missing required argument(s): action");
  });

  test("wrong type and value outside enum", () => {
    expect(checkArgs(SCHEMA, { action: "add", count: 1.5 })).toBe("count must be integer");
    expect(checkArgs(SCHEMA, { action: "list" })).toBe("action must be one of ['add', 'remove']");
  });

  test("null is accepted for any argument", () => {
    expect(checkArgs(SCHEMA, { action: "add", count: null })).toBeNull();
  });
});

describe("optStr", () => {
  test("string or undefined", () => {
    expect(optStr({ a: "x", b: 1, c: "" }, "a")).toBe("x");
    expect(optStr({ a: "x", b: 1, c: "" }, "b")).toBeUndefined();
    expect(optStr({ a: "x", b: 1, c: "" }, "c")).toBe("");
  });
});

describe("jsonTool", () => {
  test("spec is the JSON Schema object", () => {
    const tool = jsonTool({
      name: "t",
      description: "d",
      ...SCHEMA,
      mutating: false,
      describe: () => "",
      run: async () => ok("done"),
    });
    expect(tool.spec).toEqual({
      name: "t",
      description: "d",
      parameters: {
        type: "object",
        properties: SCHEMA.properties,
        required: ["action"],
        additionalProperties: false,
      },
    });
    expect(tool.mutating).toBe(false);
  });

  test("invalid arguments are an error result", async () => {
    const tool = jsonTool({
      name: "t",
      description: "d",
      ...SCHEMA,
      mutating: false,
      describe: () => "",
      run: async () => ok("done"),
    });
    const out = await tool.invoke(ctx(), {});
    expect(out.isError).toBe(true);
    expect(out.content).toEqual([
      { type: "text", text: "invalid arguments for t: missing required argument(s): action" },
    ]);
    expect((await tool.invoke(ctx(), { action: "add" })).content).toEqual([
      { type: "text", text: "done" },
    ]);
  });

  test("an already cancelled call does not run", async () => {
    let ran = false;
    const tool = jsonTool({
      name: "t",
      description: "d",
      properties: {},
      mutating: false,
      describe: () => "",
      run: async () => {
        ran = true;
        return ok("done");
      },
    });
    const ac = new AbortController();
    ac.abort();
    const out = await tool.invoke(ctx(ac.signal), {});
    expect(out.content).toEqual([{ type: "text", text: "t cancelled by the user" }]);
    expect(ran).toBe(false);
  });

  test("a run that ignores the signal does not hold a cancelled call", async () => {
    const tool = jsonTool({
      name: "stuck",
      description: "d",
      properties: {},
      mutating: false,
      describe: () => "",
      run: () => new Promise(() => {}),
    });
    const ac = new AbortController();
    const pending = tool.invoke(ctx(ac.signal), {});
    ac.abort();
    const out = await pending;
    expect(out.isError).toBe(true);
    expect(out.content).toEqual([{ type: "text", text: "stuck cancelled by the user" }]);
  });

  test("ToolError is a plain error result", async () => {
    const tool = jsonTool({
      name: "t",
      description: "d",
      properties: {},
      mutating: false,
      describe: () => "",
      run: async () => {
        throw new ToolError("bad path");
      },
    });
    const out = await tool.invoke(ctx(), {});
    expect(out.isError).toBe(true);
    expect(out.content).toEqual([{ type: "text", text: "t: bad path" }]);
  });

  test("any other exception is `<name> failed: <Type>: <text>`", async () => {
    const tool = jsonTool({
      name: "t",
      description: "d",
      properties: {},
      mutating: false,
      describe: () => "",
      run: async () => {
        throw new TypeError("boom");
      },
    });
    const out = await tool.invoke(ctx(), {});
    expect(out.content).toEqual([{ type: "text", text: "t failed: TypeError: boom" }]);
  });

  test("describe falls back to argsPreview on invalid args", () => {
    const tool = jsonTool({
      name: "t",
      description: "d",
      properties: { name: { type: "string" } },
      mutating: true,
      describe: (a) => `add ${String(a.name)}`,
      run: async () => {
        throw new Error("unused");
      },
    });
    expect(tool.describe({ name: "x" })).toBe("add x");
    expect(tool.describe({ name: 5, other: "rm -rf /" })).toBe("rm -rf /");
  });
});
