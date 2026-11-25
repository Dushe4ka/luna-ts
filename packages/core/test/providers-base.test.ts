import { describe, expect, test } from "bun:test";
import {
  defaultSleep,
  errorFromResponse,
  FakeProvider,
  type ModelEvent,
  ProviderError,
  readableError,
  StreamAccumulator,
  withRetries,
} from "@luna/core";
import { emptyUsage } from "@luna/protocol";

async function collect(it: AsyncIterable<ModelEvent>): Promise<ModelEvent[]> {
  const out: ModelEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}
const noSleep = async () => {};

describe("StreamAccumulator", () => {
  test("assembles text, thinking and tool calls in order", () => {
    const acc = new StreamAccumulator("anthropic");
    const events: ModelEvent[] = [
      { type: "thinking_delta", text: "hm" },
      { type: "thinking_delta", text: "m", signature: "sig" },
      { type: "text_delta", text: "Hel" },
      { type: "text_delta", text: "lo" },
      { type: "tool_call_start", index: 0, id: "c1", name: "ls" },
      { type: "tool_call_delta", index: 0, argsJson: '{"pa' },
      { type: "tool_call_delta", index: 0, argsJson: 'th":"."}' },
      { type: "usage", usage: { ...emptyUsage(), input: 3 } },
      { type: "usage", usage: { ...emptyUsage(), output: 2 } },
      { type: "stop", reason: "tool_use" },
    ];
    for (const e of events) acc.feed(e);
    expect(acc.message().content).toEqual([
      { type: "thinking", text: "hmm", signature: "sig", provider: "anthropic" },
      { type: "text", text: "Hello" },
      { type: "tool_call", id: "c1", name: "ls", args: { path: "." }, extra: {} },
    ]);
    expect(acc.usage).toMatchObject({ input: 3, output: 2 });
    expect(acc.stopReason).toBe("tool_use");
  });

  test("invalid JSON args are kept for the model to see", () => {
    const acc = new StreamAccumulator("x");
    acc.feed({ type: "tool_call_start", index: 0, id: "c", name: "ls" });
    acc.feed({ type: "tool_call_delta", index: 0, argsJson: "{oops" });
    expect(acc.message().content[0]).toMatchObject({ args: { __invalid_json__: "{oops" } });
  });

  test("args for a call that never started are malformed", () => {
    const acc = new StreamAccumulator("x");
    expect(() => acc.feed({ type: "tool_call_delta", index: 3, argsJson: "{}" })).toThrow(
      ProviderError,
    );
  });
});

describe("withRetries", () => {
  test("retries a retryable error before the first event", async () => {
    let calls = 0;
    const open = async function* (): AsyncGenerator<ModelEvent> {
      calls++;
      if (calls === 1) throw new ProviderError("busy", "server", 503);
      yield { type: "text_delta", text: "ok" };
    };
    const events = await collect(
      withRetries(open, { attempts: 3, baseDelayMs: 1, maxDelayMs: 1, rateLimit: true }, noSleep),
    );
    expect(events).toEqual([{ type: "text_delta", text: "ok" }]);
    expect(calls).toBe(2);
  });

  test("never retries after output started", async () => {
    let calls = 0;
    const open = async function* (): AsyncGenerator<ModelEvent> {
      calls++;
      yield { type: "text_delta", text: "partial" };
      throw new ProviderError("cut", "network");
    };
    await expect(
      collect(
        withRetries(open, { attempts: 3, baseDelayMs: 1, maxDelayMs: 1, rateLimit: true }, noSleep),
      ),
    ).rejects.toThrow("cut");
    expect(calls).toBe(1);
  });

  test("rate limits go to the caller when rateLimit is false; Retry-After is honoured", async () => {
    const delays: number[] = [];
    const sleep = async (ms: number) => {
      delays.push(ms);
    };
    // biome-ignore lint/correctness/useYield: fails on the first next(), like a failed fetch
    const failing = async function* (): AsyncGenerator<ModelEvent> {
      throw new ProviderError("slow down", "rate_limit", 429, 7);
    };
    await expect(
      collect(
        withRetries(
          failing,
          { attempts: 3, baseDelayMs: 1, maxDelayMs: 1, rateLimit: false },
          sleep,
        ),
      ),
    ).rejects.toThrow();
    expect(delays).toEqual([]);
    await expect(
      collect(
        withRetries(
          failing,
          { attempts: 2, baseDelayMs: 1, maxDelayMs: 1, rateLimit: true },
          sleep,
        ),
      ),
    ).rejects.toThrow();
    expect(delays).toEqual([7000]);
  });

  test("an already-aborted signal cuts the real backoff sleep short", async () => {
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    // biome-ignore lint/correctness/useYield: fails on the first next(), like a failed fetch
    const failing = async function* (): AsyncGenerator<ModelEvent> {
      throw new ProviderError("slow down", "rate_limit", 429, 300);
    };
    const started = Date.now();
    await expect(
      collect(
        withRetries(
          failing,
          { attempts: 3, baseDelayMs: 1, maxDelayMs: 1, rateLimit: true },
          defaultSleep,
          controller.signal,
        ),
      ),
    ).rejects.toThrow("cancelled");
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test("auth errors are not retried", async () => {
    let calls = 0;
    // biome-ignore lint/correctness/useYield: fails on the first next(), like a failed fetch
    const open = async function* (): AsyncGenerator<ModelEvent> {
      calls++;
      throw new ProviderError("bad key", "auth", 401);
    };
    await expect(
      collect(
        withRetries(open, { attempts: 3, baseDelayMs: 1, maxDelayMs: 1, rateLimit: true }, noSleep),
      ),
    ).rejects.toThrow();
    expect(calls).toBe(1);
  });
});

describe("errorFromResponse", () => {
  const h = (init: Record<string, string> = {}) => new Headers(init);
  test.each([
    [401, '{"error":{"message":"bad key"}}', "auth"],
    [429, "{}", "rate_limit"],
    [400, '{"error":{"message":"This model\'s maximum context length is 8k"}}', "context_length"],
    [400, '{"error":"nope"}', "bad_request"],
    [502, "gateway", "server"],
  ])("%i → %s", (status, body, kind) => {
    expect(errorFromResponse(status, body, h()).kind).toBe(kind as never);
  });

  test("message and Retry-After", () => {
    const err = errorFromResponse(429, '{"error":{"message":"slow"}}', h({ "retry-after": "12" }));
    expect(err.message).toBe("HTTP 429: slow");
    expect(err.retryAfter).toBe(12);
  });
});

test("readableError explains auth", () => {
  const text = readableError(new ProviderError("x", "auth"), "deepseek");
  expect(text).toContain("credentials.toml");
  expect(text).not.toContain("set-key");
});

test("readableError for context length does not mention /compact", () => {
  const text = readableError(new ProviderError("x", "context_length"), "deepseek");
  expect(text).toContain("new session");
  expect(text).not.toContain("/compact");
});

describe("FakeProvider", () => {
  test("replays the script and records requests", async () => {
    const fake = new FakeProvider([
      FakeProvider.call("ls", { path: "." }),
      FakeProvider.text("done"),
    ]);
    const req = {
      model: "m",
      system: "",
      messages: [],
      tools: [],
      cache: false,
      signal: new AbortController().signal,
    };
    const first = await collect(fake.stream(req));
    expect(first.map((e) => e.type)).toEqual([
      "tool_call_start",
      "tool_call_delta",
      "usage",
      "stop",
    ]);
    expect(first.at(-1)).toEqual({ type: "stop", reason: "tool_use" });
    const second = await collect(fake.stream(req));
    expect(second[0]).toEqual({ type: "text_delta", text: "done" });
    expect(fake.requests).toHaveLength(2);
  });

  test("raises scripted errors", async () => {
    const fake = new FakeProvider([[new ProviderError("down", "server")]]);
    const req = {
      model: "m",
      system: "",
      messages: [],
      tools: [],
      cache: false,
      signal: new AbortController().signal,
    };
    await expect(collect(fake.stream(req))).rejects.toThrow("down");
  });
});
