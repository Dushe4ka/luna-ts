import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  builtinTools,
  LocalSandbox,
  newToolState,
  type Todo,
  type ToolContext,
  Workspace,
  writeTodos,
} from "@luna/core";
import type { TurnEvent } from "@luna/protocol";
import { pyJsonDumps, pyLen, pySlice } from "../src/policy/pystr.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "todos-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function makeCtx(events: TurnEvent[]): ToolContext {
  return {
    workspace: new Workspace(dir),
    signal: new AbortController().signal,
    sessionId: "s",
    callId: "c",
    state: newToolState(),
    sandbox: new LocalSandbox(),
    emit: (e) => events.push(e),
  };
}

describe("write_todos", () => {
  // test_write_todos_validates_stores_and_emits
  test("validates, stores and emits", async () => {
    const events: TurnEvent[] = [];
    const ctx = makeCtx(events);
    const todos: Todo[] = [
      { content: "read code", status: "completed" },
      { content: "fix bug", status: "in_progress" },
    ];
    const out = await writeTodos.invoke(ctx, { todos });
    expect(out.isError).toBe(false);
    expect(out.content).toEqual([{ type: "text", text: "plan updated: 1/2 done" }]);
    expect(out.detail).toBe("todos 1/2");
    expect(ctx.state.todos).toEqual(todos);
    expect(events).toEqual([{ event: "todos", todos }]);
    const bad = await writeTodos.invoke(ctx, { todos: [{ content: "x", status: "maybe" }] });
    expect(bad.isError).toBe(true);
    expect(bad.content[0]).toEqual({
      type: "text",
      text: "status must be one of pending, in_progress, completed",
    });
  });

  test("rejects a non-list and empty content; strips content", async () => {
    const ctx = makeCtx([]);
    const text = async (args: Record<string, unknown>) => {
      const out = await writeTodos.invoke(ctx, args);
      return [out.isError, (out.content[0] as { text: string }).text];
    };
    expect(await text({ todos: "x" })).toEqual([true, "todos must be a list"]);
    expect(await text({})).toEqual([true, "todos must be a list"]);
    expect(await text({ todos: [{ content: "  ", status: "pending" }] })).toEqual([
      true,
      "each todo needs non-empty content",
    ]);
    expect(await text({ todos: ["x"] })).toEqual([true, "each todo needs non-empty content"]);
    expect(await text({ todos: [{ content: " a ", status: "pending", x: 1 }] })).toEqual([
      false,
      "plan updated: 0/1 done",
    ]);
    expect(ctx.state.todos).toEqual([{ content: "a", status: "pending" }]);
  });

  test("schema and description are Python's", () => {
    expect(writeTodos.spec.description).toBe(
      "Keep a short plan for multi-step work; send the whole list each time.",
    );
    expect(writeTodos.spec.parameters).toEqual({
      type: "object",
      properties: {
        todos: {
          type: "array",
          description: "The full, updated plan.",
          items: {
            type: "object",
            properties: {
              content: { type: "string" },
              status: { type: "string", enum: ["pending", "in_progress", "completed"] },
            },
            required: ["content", "status"],
          },
        },
      },
      required: ["todos"],
      additionalProperties: false,
    });
    expect(writeTodos.mutating).toBe(false);
  });
});

describe("builtinTools", () => {
  // test_builtin_tool_names
  test("names", () => {
    expect(builtinTools().map((t) => t.name)).toEqual([
      "ls",
      "read_file",
      "write_file",
      "edit_file",
      "delete",
      "glob",
      "grep",
      "execute",
      "write_todos",
    ]);
  });

  // test_builtin_schemas_fit_the_token_budget
  test("schemas fit the token budget", () => {
    const size = builtinTools().reduce(
      (n, t) =>
        n +
        pyJsonDumps({ name: t.name, description: t.description, parameters: t.spec.parameters })
          .length,
      0,
    );
    expect(size / 4).toBeLessThan(2000); // ~4 символа на токен; цель — ≤ 2k токенов
  });
});

describe("pyLen / pySlice", () => {
  test("count and slice by code points, like Python", () => {
    const s = "a😀b😀c";
    expect(pyLen(s)).toBe(5);
    expect(pySlice(s, undefined, 2)).toBe("a😀");
    expect(pySlice(s, -2)).toBe("😀c");
    expect(pySlice(s, 1, -1)).toBe("😀b😀");
    expect(pySlice(s, -0)).toBe(s);
    expect(pySlice(s, undefined, -10)).toBe("");
    expect(pySlice(s, 2, 1)).toBe("");
    expect(pySlice("abc", -1)).toBe("c");
  });
});
