import { describe, expect, test } from "bun:test";
import { OpenAIResponses, StreamAccumulator } from "@luna/core";
import { assistantMessage, toolResultsMessage, userMessage } from "@luna/protocol";
import { collect, LS_TOOL, req, scriptedFetch, sseResponse } from "./support/sse.ts";

describe("OpenAIResponses", () => {
  test("reasoning, text and a function call", async () => {
    const { fetch, requests } = scriptedFetch([
      sseResponse([
        { type: "response.reasoning_summary_text.delta", delta: "think" },
        {
          type: "response.output_item.done",
          item: { type: "reasoning", id: "rs_1", encrypted_content: "ENC" },
        },
        { type: "response.output_text.delta", delta: "Hi" },
        {
          type: "response.output_item.added",
          output_index: 2,
          item: { type: "function_call", call_id: "c1", name: "ls" },
        },
        { type: "response.function_call_arguments.delta", output_index: 2, delta: '{"path":"."}' },
        {
          type: "response.completed",
          response: {
            status: "completed",
            usage: {
              input_tokens: 10,
              output_tokens: 4,
              input_tokens_details: { cached_tokens: 3 },
              output_tokens_details: { reasoning_tokens: 2 },
            },
          },
        },
      ]),
    ]);
    const p = new OpenAIResponses({ apiKey: "k", fetch });
    const acc = new StreamAccumulator(p.name);
    for (const e of await collect(p.stream(req({ tools: [LS_TOOL], reasoning: "medium" }))))
      acc.feed(e);
    expect(acc.message().content).toEqual([
      {
        type: "thinking",
        text: "think",
        signature: JSON.stringify({ id: "rs_1", encrypted_content: "ENC" }),
        provider: "openai_responses",
      },
      { type: "text", text: "Hi" },
      { type: "tool_call", id: "c1", name: "ls", args: { path: "." }, extra: {} },
    ]);
    expect(acc.stopReason).toBe("tool_use");
    expect(acc.usage).toEqual({
      input: 10,
      output: 4,
      cache_read: 3,
      cache_write: 0,
      reasoning: 2,
    });
    const body = requests[0]?.body as Record<string, unknown>;
    expect(requests[0]?.url).toBe("https://api.openai.com/v1/responses");
    expect(body.store).toBe(false);
    expect(body.include).toEqual(["reasoning.encrypted_content"]);
    expect(body.reasoning).toEqual({ effort: "medium", summary: "auto" });
    expect(body.instructions).toBe("sys");
    expect(body.tools).toMatchObject([
      { name: LS_TOOL.name, strict: false, parameters: LS_TOOL.parameters },
    ]);
  });

  test("history items: reasoning, message, function_call, output, tool images", () => {
    const p = new OpenAIResponses({ apiKey: "k" });
    const sig = JSON.stringify({ id: "rs_1", encrypted_content: "ENC" });
    const body = p.buildPayload(
      req({
        messages: [
          userMessage("go"),
          assistantMessage([
            { type: "thinking", text: "t", signature: sig, provider: "openai_responses" },
            { type: "thinking", text: "foreign", signature: "x", provider: "anthropic" },
            { type: "text", text: "ok" },
            { type: "tool_call", id: "c1", name: "ls", args: { path: "é" }, extra: {} },
          ]),
          toolResultsMessage([
            {
              type: "tool_result",
              call_id: "c1",
              name: "ls",
              is_error: false,
              content: [
                { type: "text", text: "a.py" },
                { type: "image", media_type: "image/png", data: "AAA" },
              ],
            },
          ]),
        ],
      }),
    ) as { input: unknown[] };
    expect(body.input).toEqual([
      { role: "user", content: [{ type: "input_text", text: "go" }] },
      {
        type: "reasoning",
        id: "rs_1",
        encrypted_content: "ENC",
        summary: [{ type: "summary_text", text: "t" }],
      },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
      { type: "function_call", call_id: "c1", name: "ls", arguments: '{"path":"é"}' },
      { type: "function_call_output", call_id: "c1", output: "a.py" },
      {
        role: "user",
        content: [
          { type: "input_text", text: "Images returned by the tools above:" },
          { type: "input_image", image_url: "data:image/png;base64,AAA" },
        ],
      },
    ]);
  });

  test("incomplete is max_tokens; failed raises a server error", async () => {
    const { fetch } = scriptedFetch([
      sseResponse([
        {
          type: "response.incomplete",
          response: {
            status: "incomplete",
            incomplete_details: { reason: "max_output_tokens" },
            usage: {},
          },
        },
      ]),
      sseResponse([{ type: "response.failed", response: { error: { message: "boom" } } }]),
    ]);
    const p = new OpenAIResponses({
      apiKey: "k",
      fetch,
      retry: { attempts: 1, baseDelayMs: 1, maxDelayMs: 1, rateLimit: true },
    });
    const events = await collect(p.stream(req()));
    expect(events.at(-1)).toEqual({ type: "stop", reason: "max_tokens" });
    await expect(collect(p.stream(req()))).rejects.toThrow("response failed: boom");
  });

  test("a corrupt reasoning signature is skipped, not a crash", () => {
    const p = new OpenAIResponses({ apiKey: "k" });
    const body = p.buildPayload(
      req({
        messages: [
          userMessage("go"),
          assistantMessage([
            { type: "thinking", text: "t", signature: "not json", provider: "openai_responses" },
          ]),
        ],
      }),
    ) as { input: unknown[] };
    expect(body.input).toHaveLength(1);
  });
});
