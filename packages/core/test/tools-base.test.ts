import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import type { ToolContext } from "@luna/core";
import {
  argsPreview,
  defineTool,
  LocalSandbox,
  newToolState,
  ok,
  ToolError,
  Workspace,
} from "@luna/core";
import { z } from "zod";

const ctx = (signal = new AbortController().signal): ToolContext => ({
  workspace: new Workspace(tmpdir()),
  signal,
  sessionId: "s",
  callId: "c",
  state: newToolState(),
  sandbox: new LocalSandbox(),
  emit: () => {},
});

const echo = defineTool({
  name: "echo",
  description: "Echo text.",
  params: z.object({
    text: z.string().describe("What to echo."),
    times: z.number().int().positive().default(1),
  }),
  async run(args) {
    return ok(args.text.repeat(args.times));
  },
});

describe("defineTool", () => {
  test("spec: JSON Schema with defaults optional and descriptions kept", () => {
    expect(echo.spec.parameters).toMatchObject({
      type: "object",
      required: ["text"],
      properties: { text: { type: "string", description: "What to echo." } },
    });
    expect(echo.spec.parameters).not.toHaveProperty("$schema");
  });

  test("runs with validated args and defaults", async () => {
    expect((await echo.invoke(ctx(), { text: "ab", times: 2 })).content).toEqual([
      { type: "text", text: "abab" },
    ]);
    expect((await echo.invoke(ctx(), { text: "x" })).isError).toBe(false);
  });

  test("invalid args become an error result, not an exception", async () => {
    const out = await echo.invoke(ctx(), { text: 5 });
    expect(out.isError).toBe(true);
    expect(out.content[0]).toMatchObject({
      text: expect.stringContaining("invalid arguments for echo"),
    });
  });

  test("exceptions become error results", async () => {
    const boom = defineTool({
      name: "boom",
      description: "Fails.",
      params: z.object({}),
      async run() {
        throw new ToolError("outside the project: /etc", "outside_workspace");
      },
    });
    const out = await boom.invoke(ctx(), {});
    expect(out).toMatchObject({ isError: true, detail: "boom: outside the project: /etc" });
  });

  test("timeout", async () => {
    const slow = defineTool({
      name: "slow",
      description: "Never ends.",
      params: z.object({}),
      timeoutMs: 50,
      run: () => new Promise(() => {}),
    });
    expect((await slow.invoke(ctx(), {})).detail).toBe("slow timed out after 0.05s");
  });

  test("user abort", async () => {
    const ac = new AbortController();
    const slow = defineTool({
      name: "slow",
      description: "Never ends.",
      params: z.object({}),
      run: () => new Promise(() => {}),
    });
    setTimeout(() => ac.abort(), 20);
    expect((await slow.invoke(ctx(ac.signal), {})).detail).toBe("slow cancelled by the user");
  });

  test("pre-aborted signal: run is never called", async () => {
    const ac = new AbortController();
    ac.abort();
    let called = false;
    const t = defineTool({
      name: "t",
      description: "d",
      params: z.object({}),
      async run() {
        called = true;
        return ok("");
      },
    });
    const out = await t.invoke(ctx(ac.signal), {});
    expect(called).toBe(false);
    expect(out).toMatchObject({ isError: true, detail: "t cancelled by the user" });
  });

  test("throwing refine becomes an error result", async () => {
    const t = defineTool({
      name: "r",
      description: "d",
      params: z.object({
        a: z.string().refine(() => {
          throw new Error("bad refine");
        }),
      }),
      run: async () => ok(""),
    });
    const out = await t.invoke(ctx(), { a: "x" });
    expect(out.isError).toBe(true);
    expect(out.detail).toContain("bad refine");
  });

  test("mutating tool must describe its action (compile-time)", () => {
    // @ts-expect-error — у мутирующего инструмента нет describe
    defineTool({
      name: "w",
      description: "d",
      params: z.object({}),
      mutating: true,
      run: async () => ok(""),
    });
    const w = defineTool({
      name: "w",
      description: "d",
      params: z.object({ file_path: z.string() }),
      mutating: true,
      describe: (a) => `write ${a.file_path}`,
      run: async () => ok(""),
    });
    expect(w.describe({ file_path: "a.ts" })).toBe("write a.ts");
    expect(w.mutating).toBe(true);
  });
});

test("argsPreview is Python args_preview: whole value, whitespace collapsed, clipped", () => {
  expect(argsPreview({ command: "ls -la\necho 2" })).toBe("ls -la echo 2");
  expect(argsPreview({ command: "echo hi\nrm -rf ~" })).toBe("echo hi rm -rf ~");
  expect(argsPreview({ a: " \t\n\u3000", b: "  x\u00a0 y  " })).toBe("x y");
  expect(argsPreview({ a: "   " })).toBe("");
  expect(argsPreview({ s: "😀".repeat(40) })).toBe("😀".repeat(40));
  expect(argsPreview({ s: "😀".repeat(41) })).toBe(`${"😀".repeat(39)}…`);
  expect(argsPreview({ n: 1, file_path: "x".repeat(60) })).toBe(`${"x".repeat(39)}…`);
  expect(argsPreview({})).toBe("");
});
