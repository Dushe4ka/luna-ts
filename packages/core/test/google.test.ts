import { describe, expect, test } from "bun:test";
import { GoogleGenAI, StreamAccumulator, sanitizeSchema } from "@luna/core";
import { assistantMessage, toolResultsMessage, userMessage } from "@luna/protocol";
import { collect, LS_TOOL, req, scriptedFetch, sseResponse } from "./support/sse.ts";

interface SeenBody {
  generationConfig: { thinkingConfig: unknown };
  systemInstruction: unknown;
}

const cand = (parts: unknown[], finishReason?: string) => ({
  candidates: [{ content: { parts }, ...(finishReason ? { finishReason } : {}) }],
});

describe("GoogleGenAI", () => {
  test("sanitizeSchema strips unsupported keys recursively", () => {
    expect(
      sanitizeSchema({
        type: "object",
        $schema: "x",
        additionalProperties: false,
        properties: { a: { type: "string", default: "d", title: "A", examples: ["e"] } },
        anyOf: [{ title: "t", type: "number" }],
      }),
    ).toEqual({
      type: "object",
      properties: { a: { type: "string" } },
      anyOf: [{ type: "number" }],
    });
  });

  test("thoughts, text and a function call with its signature", async () => {
    const { fetch, requests } = scriptedFetch([
      sseResponse([
        cand([{ thought: true, text: "plan" }]),
        cand([{ text: "Hi" }]),
        {
          ...cand(
            [{ functionCall: { name: "ls", args: { path: "." } }, thoughtSignature: "SIG" }],
            "STOP",
          ),
          usageMetadata: {
            promptTokenCount: 10,
            candidatesTokenCount: 3,
            thoughtsTokenCount: 2,
            cachedContentTokenCount: 4,
          },
        },
      ]),
    ]);
    const p = new GoogleGenAI({ apiKey: "gk", fetch, newId: () => "call_x" });
    const acc = new StreamAccumulator(p.name);
    for (const e of await collect(
      p.stream(req({ model: "gemini-3", tools: [LS_TOOL], reasoning: "low" })),
    ))
      acc.feed(e);
    expect(acc.message().content).toEqual([
      { type: "thinking", text: "plan", signature: null, provider: "google" },
      { type: "text", text: "Hi" },
      {
        type: "tool_call",
        id: "call_x",
        name: "ls",
        args: { path: "." },
        extra: { thought_signature: "SIG" },
      },
    ]);
    expect(acc.stopReason).toBe("tool_use");
    expect(acc.usage).toEqual({
      input: 10,
      output: 5,
      cache_read: 4,
      cache_write: 0,
      reasoning: 2,
    });
    expect(requests[0]?.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3:streamGenerateContent?alt=sse",
    );
    expect(requests[0]?.headers["x-goog-api-key"]).toBe("gk");
    const body = requests[0]?.body as SeenBody;
    expect(body.generationConfig.thinkingConfig).toEqual({
      thinkingBudget: 1024,
      includeThoughts: true,
    });
    expect(body.systemInstruction).toEqual({ parts: [{ text: "sys" }] });
  });

  test("history round-trips signatures; thought summaries are never sent back", () => {
    const p = new GoogleGenAI({ apiKey: "k" });
    const body = p.buildPayload(
      req({
        messages: [
          userMessage("go"),
          assistantMessage([
            { type: "thinking", text: "summary", signature: null, provider: "google" },
            { type: "text", text: "Hi" },
            { type: "thinking", text: "", signature: "TS", provider: "google" },
            {
              type: "tool_call",
              id: "c1",
              name: "ls",
              args: {},
              extra: { thought_signature: "SIG" },
            },
          ]),
          toolResultsMessage([
            {
              type: "tool_result",
              call_id: "c1",
              name: "ls",
              is_error: false,
              content: [{ type: "text", text: "a.py" }],
            },
          ]),
        ],
      }),
    ) as { contents: unknown[] };
    expect(body.contents).toEqual([
      { role: "user", parts: [{ text: "go" }] },
      {
        role: "model",
        parts: [
          { text: "Hi", thoughtSignature: "TS" },
          { functionCall: { name: "ls", args: {} }, thoughtSignature: "SIG" },
        ],
      },
      { role: "user", parts: [{ functionResponse: { name: "ls", response: { result: "a.py" } } }] },
    ]);
  });

  test("a signature on a text part becomes a signature-only thinking block", async () => {
    const { fetch } = scriptedFetch([
      sseResponse([cand([{ text: "Hi", thoughtSignature: "TS" }], "STOP")]),
    ]);
    const p = new GoogleGenAI({ apiKey: "k", fetch });
    const events = await collect(p.stream(req()));
    expect(events).toContainEqual({ type: "thinking_delta", text: "", signature: "TS" });
  });

  test("MAX_TOKENS and SAFETY", async () => {
    const { fetch } = scriptedFetch([
      sseResponse([cand([{ text: "a" }], "MAX_TOKENS")]),
      sseResponse([cand([], "SAFETY")]),
    ]);
    const p = new GoogleGenAI({ apiKey: "k", fetch });
    expect((await collect(p.stream(req()))).at(-1)).toEqual({ type: "stop", reason: "max_tokens" });
    expect((await collect(p.stream(req()))).at(-1)).toEqual({ type: "stop", reason: "refusal" });
  });

  test("a stream without any finishReason is truncated", async () => {
    const { fetch } = scriptedFetch([sseResponse([cand([{ text: "a" }])])]);
    const p = new GoogleGenAI({ apiKey: "k", fetch });
    await expect(collect(p.stream(req()))).rejects.toThrow(
      "stream ended before the response finished",
    );
  });

  test("a prompt blocked by promptFeedback ends as a refusal, not as truncation", async () => {
    const { fetch, requests } = scriptedFetch([
      sseResponse([{ promptFeedback: { blockReason: "SAFETY" } }]),
    ]);
    const p = new GoogleGenAI({ apiKey: "k", fetch });
    const events = await collect(p.stream(req()));
    expect(requests).toHaveLength(1);
    expect(events.at(-1)).toEqual({ type: "stop", reason: "refusal" });
  });
});
