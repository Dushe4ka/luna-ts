import { describe, expect, test } from "bun:test";
import {
  type ModelEvent,
  type ModelRequest,
  OpenAIChat,
  ProviderError,
  parseSse,
} from "@luna/core";
import { assistantMessage, toolResultsMessage, userMessage } from "@luna/protocol";

function streamOf(...pieces: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const p of pieces) controller.enqueue(enc.encode(p));
      controller.close();
    },
  });
}
const sse = (chunks: unknown[]) =>
  [...chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`), "data: [DONE]\n\n"].join("");
const req = (over: Partial<ModelRequest> = {}): ModelRequest => ({
  model: "deepseek-chat",
  system: "sys",
  messages: [userMessage("hi")],
  tools: [],
  cache: true,
  signal: new AbortController().signal,
  ...over,
});
async function collect(it: AsyncIterable<ModelEvent>) {
  const out: ModelEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}
function fakeFetch(responses: Array<() => Response>, seen: RequestInit[] = []) {
  return async (_url: string, init: RequestInit) => {
    seen.push(init);
    const next = responses.shift();
    if (!next) throw new Error("no more responses");
    return next();
  };
}
const ok = (body: string) => () =>
  new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });

describe("parseSse", () => {
  test("events split across chunk boundaries, CRLF, comments, multi-line data", async () => {
    const out = [];
    for await (const m of parseSse(
      streamOf(": ping\r", "\n", "event: a\r\ndata: 1\r\n", "data: 2\r", "\n\r\n", "data: x\n\n"),
    ))
      out.push(m);
    expect(out).toEqual([
      { event: "a", data: "1\n2" },
      { event: "message", data: "x" },
    ]);
  });
});

function trackedStream(pieces: string[]): {
  body: ReadableStream<Uint8Array>;
  cancelled: () => boolean;
} {
  const enc = new TextEncoder();
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const p of pieces) controller.enqueue(enc.encode(p));
    },
    cancel() {
      cancelled = true;
    },
  });
  return { body, cancelled: () => cancelled };
}

describe("stream cancellation", () => {
  test("consumer breaking early cancels the body", async () => {
    const t = trackedStream(["data: a\n\n", "data: b\n\n"]);
    for await (const _ of parseSse(t.body)) break;
    expect(t.cancelled()).toBe(true);
  });

  test("[DONE] before the body ends cancels the body", async () => {
    const t = trackedStream([
      sse([{ choices: [{ delta: { content: "x" }, finish_reason: "stop" }] }]),
    ]);
    const p = new OpenAIChat({
      apiKey: "k",
      fetch: async () => new Response(t.body, { status: 200 }),
    });
    await collect(p.stream(req()));
    expect(t.cancelled()).toBe(true);
  });

  test("a malformed chunk cancels the body", async () => {
    const t = trackedStream(["data: {not json\n\n"]);
    const p = new OpenAIChat({
      apiKey: "k",
      retry: { attempts: 1, baseDelayMs: 1, maxDelayMs: 1, rateLimit: true },
      fetch: async () => new Response(t.body, { status: 200 }),
    });
    await expect(collect(p.stream(req()))).rejects.toBeInstanceOf(ProviderError);
    expect(t.cancelled()).toBe(true);
  });
});

describe("OpenAIChat", () => {
  test("text, usage incl. DeepSeek cache field, stop", async () => {
    const body = sse([
      { choices: [{ delta: { content: "Hel" } }] },
      { choices: [{ delta: { content: "lo" }, finish_reason: "stop" }] },
      {
        choices: [],
        usage: { prompt_tokens: 10, completion_tokens: 2, prompt_cache_hit_tokens: 4 },
      },
    ]);
    const p = new OpenAIChat({ apiKey: "k", fetch: fakeFetch([ok(body)]) });
    expect(await collect(p.stream(req()))).toEqual([
      { type: "text_delta", text: "Hel" },
      { type: "text_delta", text: "lo" },
      {
        type: "usage",
        usage: { input: 10, output: 2, cache_read: 4, cache_write: 0, reasoning: 0 },
      },
      { type: "stop", reason: "end" },
    ]);
  });

  test("tool call fragments and reasoning", async () => {
    const body = sse([
      { choices: [{ delta: { reasoning_content: "think" } }] },
      {
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, id: "c1", function: { name: "ls", arguments: '{"pa' } }],
            },
          },
        ],
      },
      {
        choices: [
          {
            delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"."}' } }] },
            finish_reason: "tool_calls",
          },
        ],
      },
    ]);
    const p = new OpenAIChat({ apiKey: "k", fetch: fakeFetch([ok(body)]) });
    expect(await collect(p.stream(req()))).toEqual([
      { type: "thinking_delta", text: "think" },
      { type: "tool_call_start", index: 0, id: "c1", name: "ls" },
      { type: "tool_call_delta", index: 0, argsJson: '{"pa' },
      { type: "tool_call_delta", index: 0, argsJson: 'th":"."}' },
      { type: "stop", reason: "tool_use" },
    ]);
  });

  test("payload: system, tools, assistant calls, tool results, images, reasoning only for own provider", () => {
    const p = new OpenAIChat({ apiKey: "k", name: "deepseek", sendReasoning: true });
    const payload = p.buildPayload(
      req({
        tools: [{ name: "ls", description: "List.", parameters: { type: "object" } }],
        maxTokens: 100,
        messages: [
          userMessage("look", [{ type: "image", media_type: "image/png", data: "AA==" }]),
          assistantMessage([
            { type: "thinking", text: "mine", signature: null, provider: "deepseek" },
            { type: "thinking", text: "foreign", signature: "s", provider: "anthropic" },
            { type: "tool_call", id: "c1", name: "ls", args: { path: "." }, extra: {} },
          ]),
          toolResultsMessage([
            { type: "tool_result", call_id: "c1", content: [], is_error: false, name: "ls" },
          ]),
        ],
      }),
    );
    expect(payload).toMatchObject({
      model: "deepseek-chat",
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 100,
      tools: [
        {
          type: "function",
          function: { name: "ls", description: "List.", parameters: { type: "object" } },
        },
      ],
      messages: [
        { role: "system", content: "sys" },
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
          ],
        },
        {
          role: "assistant",
          content: null,
          reasoning_content: "mine",
          tool_calls: [
            { id: "c1", type: "function", function: { name: "ls", arguments: '{"path":"."}' } },
          ],
        },
        { role: "tool", tool_call_id: "c1", content: "(no output)" },
      ],
    });
  });

  test("HTTP errors are classified; 429 retried with Retry-After", async () => {
    const delays: number[] = [];
    const p = new OpenAIChat({
      apiKey: "k",
      sleep: async (ms) => {
        delays.push(ms);
      },
      fetch: fakeFetch([
        () =>
          new Response('{"error":{"message":"slow"}}', {
            status: 429,
            headers: { "retry-after": "2" },
          }),
        ok(sse([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }])),
      ]),
    });
    expect((await collect(p.stream(req())))[0]).toEqual({ type: "text_delta", text: "ok" });
    expect(delays).toEqual([2000]);

    const bad = new OpenAIChat({
      apiKey: "k",
      fetch: fakeFetch([() => new Response("{}", { status: 401 })]),
    });
    await expect(collect(bad.stream(req()))).rejects.toMatchObject({ kind: "auth" });
  });

  test("malformed chunk becomes a server ProviderError", async () => {
    const p = new OpenAIChat({
      apiKey: "k",
      retry: { attempts: 1, baseDelayMs: 1, maxDelayMs: 1, rateLimit: true },
      fetch: fakeFetch([ok("data: {not json\n\n")]),
    });
    await expect(collect(p.stream(req()))).rejects.toBeInstanceOf(ProviderError);
  });

  test("the request carries the abort signal and the bearer key", async () => {
    const seen: RequestInit[] = [];
    const p = new OpenAIChat({ apiKey: "secret", fetch: fakeFetch([ok(sse([]))], seen) });
    const ac = new AbortController();
    await collect(p.stream(req({ signal: ac.signal })));
    expect(seen[0]?.signal).toBe(ac.signal);
    expect(((seen[0]?.headers ?? {}) as Record<string, string>).Authorization).toBe(
      "Bearer secret",
    );
  });
});
