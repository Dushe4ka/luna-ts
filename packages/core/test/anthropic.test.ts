import { describe, expect, test } from "bun:test";
import { AnthropicMessages, StreamAccumulator } from "@luna/core";
import { assistantMessage, toolResultsMessage, userMessage } from "@luna/protocol";
import { collect, LS_TOOL, req, scriptedFetch, sseResponse } from "./support/sse.ts";

const ev = (type: string, body: Record<string, unknown>) => [type, { type, ...body }] as const;

interface Payload {
  system: unknown;
  tools: Array<Record<string, unknown>>;
  messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
}

describe("AnthropicMessages", () => {
  test("thinking, text and tool use with usage", async () => {
    const { fetch, requests } = scriptedFetch([
      sseResponse([
        ev("message_start", {
          message: {
            usage: { input_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 },
          },
        }),
        ev("content_block_start", { index: 0, content_block: { type: "thinking" } }),
        ev("content_block_delta", { index: 0, delta: { type: "thinking_delta", thinking: "hmm" } }),
        ev("content_block_delta", {
          index: 0,
          delta: { type: "signature_delta", signature: "sig" },
        }),
        ev("content_block_start", { index: 1, content_block: { type: "text" } }),
        ev("content_block_delta", { index: 1, delta: { type: "text_delta", text: "Hi" } }),
        ev("content_block_start", {
          index: 2,
          content_block: { type: "tool_use", id: "t1", name: "ls" },
        }),
        ev("content_block_delta", {
          index: 2,
          delta: { type: "input_json_delta", partial_json: '{"path":' },
        }),
        ev("content_block_delta", {
          index: 2,
          delta: { type: "input_json_delta", partial_json: '"."}' },
        }),
        ev("message_delta", { delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } }),
        ev("message_stop", {}),
      ]),
    ]);
    const p = new AnthropicMessages({ apiKey: "key", fetch });
    const acc = new StreamAccumulator(p.name);
    for (const e of await collect(p.stream(req({ tools: [LS_TOOL], reasoning: "low" }))))
      acc.feed(e);
    const msg = acc.message();
    expect(msg.content).toEqual([
      { type: "thinking", text: "hmm", signature: "sig", provider: "anthropic" },
      { type: "text", text: "Hi" },
      { type: "tool_call", id: "t1", name: "ls", args: { path: "." }, extra: {} },
    ]);
    expect(acc.stopReason).toBe("tool_use");
    expect(acc.usage).toEqual({
      input: 17,
      output: 7,
      cache_read: 5,
      cache_write: 2,
      reasoning: 0,
    });
    const seen = requests[0];
    expect(seen?.url).toBe("https://api.anthropic.com/v1/messages");
    expect(seen?.headers["x-api-key"]).toBe("key");
    expect(seen?.headers["anthropic-version"]).toBe("2023-06-01");
    expect((seen?.body as { thinking: unknown } | undefined)?.thinking).toEqual({
      type: "enabled",
      budget_tokens: 2048,
    });
  });

  test("payload: cache breakpoints on system, last tool and last user block; history", () => {
    const p = new AnthropicMessages({ apiKey: "k" });
    const call = {
      type: "tool_call" as const,
      id: "t1",
      name: "ls",
      args: { path: "." },
      extra: {},
    };
    const body = p.buildPayload(
      req({
        tools: [LS_TOOL],
        messages: [
          userMessage("list"),
          assistantMessage([
            { type: "thinking", text: "plan", signature: "s1", provider: "anthropic" },
            { type: "thinking", text: "other", signature: "x", provider: "deepseek" },
            { type: "thinking", text: "", signature: "enc", provider: "anthropic" },
            call,
          ]),
          toolResultsMessage([
            {
              type: "tool_result",
              call_id: "t1",
              content: [{ type: "text", text: "a.py" }],
              is_error: false,
              name: "ls",
            },
          ]),
        ],
      }),
    ) as unknown as Payload;
    expect(body.system).toEqual([
      { type: "text", text: "sys", cache_control: { type: "ephemeral" } },
    ]);
    expect(body.tools.at(-1)?.cache_control).toEqual({ type: "ephemeral" });
    expect(body.messages[1]?.content).toEqual([
      { type: "thinking", thinking: "plan", signature: "s1" },
      { type: "redacted_thinking", data: "enc" },
      { type: "tool_use", id: "t1", name: "ls", input: { path: "." } },
    ]);
    const last = body.messages.at(-1);
    expect(last?.role).toBe("user");
    expect(last?.content.at(-1)).toMatchObject({
      type: "tool_result",
      tool_use_id: "t1",
      is_error: false,
      cache_control: { type: "ephemeral" },
    });
  });

  test("consecutive user messages are merged", () => {
    const p = new AnthropicMessages({ apiKey: "k" });
    const body = p.buildPayload(
      req({ messages: [userMessage("a"), userMessage("b")] }),
    ) as unknown as Payload;
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]?.content.map((b) => b.text)).toEqual(["a", "b"]);
  });

  test("no cache_control when cache is off; temperature only without thinking", () => {
    const p = new AnthropicMessages({ apiKey: "k" });
    const body = p.buildPayload(req({ cache: false, tools: [LS_TOOL], temperature: 0.2 }));
    expect(JSON.stringify(body)).not.toContain("cache_control");
    expect(body.temperature).toBe(0.2);
    const thinking = p.buildPayload(req({ temperature: 0.2, reasoning: "high", maxTokens: 1000 }));
    expect(thinking.temperature).toBeUndefined();
    expect(thinking.max_tokens).toBe(24000 + 4096);
  });

  test("an error event maps its type to a kind", async () => {
    const { fetch } = scriptedFetch([
      sseResponse([ev("error", { error: { type: "overloaded_error", message: "busy" } })]),
    ]);
    const p = new AnthropicMessages({
      apiKey: "k",
      fetch,
      retry: { attempts: 1, baseDelayMs: 1, maxDelayMs: 1, rateLimit: true },
    });
    const err = await collect(p.stream(req())).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: "server", message: expect.stringContaining("busy") });
  });

  test("a stream without message_delta/message_stop is truncated", async () => {
    const { fetch } = scriptedFetch([
      sseResponse([
        ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "x" } }),
      ]),
    ]);
    const p = new AnthropicMessages({ apiKey: "k", fetch });
    await expect(collect(p.stream(req()))).rejects.toThrow(
      "stream ended before the response finished",
    );
  });
});
