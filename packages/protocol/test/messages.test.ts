import { describe, expect, test } from "bun:test";
import {
  addUsage,
  assistantMessage,
  emptyUsage,
  Message,
  messageText,
  toolCalls,
  toolResultsMessage,
  totalTokens,
  Usage,
  userMessage,
} from "@luna/protocol";

describe("messages", () => {
  test("user message with text and image", () => {
    const m = userMessage("hi", [{ type: "image", media_type: "image/png", data: "AAA=" }]);
    expect(m).toEqual({
      v: 1,
      role: "user",
      content: [
        { type: "text", text: "hi" },
        { type: "image", media_type: "image/png", data: "AAA=" },
      ],
    });
  });

  test("empty text adds no text block", () => {
    expect(userMessage("").content).toEqual([]);
  });

  test("parse fills defaults of a minimal Python-shaped dict", () => {
    const m = Message.parse({
      role: "assistant",
      content: [
        { type: "thinking", text: "t" },
        { type: "tool_call", id: "c1", name: "ls", args: {} },
      ],
    });
    expect(m.v).toBe(1);
    expect(m.content[0]).toEqual({ type: "thinking", text: "t", signature: null, provider: null });
    expect(m.content[1]).toEqual({ type: "tool_call", id: "c1", name: "ls", args: {}, extra: {} });
  });

  test("unknown block type is rejected", () => {
    expect(() => Message.parse({ role: "user", content: [{ type: "audio" }] })).toThrow();
  });

  test("helpers read text and tool calls", () => {
    const m = assistantMessage([
      { type: "text", text: "a" },
      { type: "tool_call", id: "c1", name: "ls", args: { path: "." }, extra: {} },
      { type: "text", text: "b" },
    ]);
    expect(messageText(m)).toBe("ab");
    expect(toolCalls(m).map((c) => c.id)).toEqual(["c1"]);
  });

  test("tool results message", () => {
    const m = toolResultsMessage([
      {
        type: "tool_result",
        call_id: "c1",
        content: [{ type: "text", text: "x" }],
        is_error: false,
        name: "ls",
      },
    ]);
    expect(m.role).toBe("tool");
  });
});

describe("usage", () => {
  test("defaults and unknown keys", () => {
    expect(Usage.parse({ input: 3, extra_field: 9 })).toEqual({
      input: 3,
      output: 0,
      cache_read: 0,
      cache_write: 0,
      reasoning: 0,
    });
  });

  test("add and total", () => {
    const a = { ...emptyUsage(), input: 10, output: 5 };
    const sum = addUsage(a, { ...emptyUsage(), input: 1, cache_read: 1 });
    expect(sum).toEqual({ input: 11, output: 5, cache_read: 1, cache_write: 0, reasoning: 0 });
    expect(totalTokens(sum)).toBe(16);
  });
});
