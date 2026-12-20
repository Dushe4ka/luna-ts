import { describe, expect, test } from "bun:test";
import {
  guardStream,
  type ModelEvent,
  OpenAIChat,
  ProviderError,
  parseRetryAfter,
  postSse,
  withRetries,
} from "@luna/core";
import { collect, jsonResponse, req, scriptedFetch, sseResponse } from "./support/sse.ts";

const never = new AbortController().signal;

describe("parseRetryAfter", () => {
  test("seconds, HTTP date, junk", () => {
    expect(parseRetryAfter("2")).toBe(2);
    expect(parseRetryAfter("0.5")).toBe(0.5);
    const now = Date.parse("2026-11-25T10:00:00Z");
    expect(parseRetryAfter("Wed, 25 Nov 2026 10:00:30 GMT", now)).toBe(30);
    expect(parseRetryAfter("Wed, 25 Nov 2026 09:00:00 GMT", now)).toBe(0);
    expect(parseRetryAfter("")).toBeNull();
    expect(parseRetryAfter("-3")).toBeNull();
    expect(parseRetryAfter("soon")).toBeNull();
    expect(parseRetryAfter("1.")).toBeNull();
    expect(parseRetryAfter("+5")).toBeNull();
    expect(parseRetryAfter(null)).toBeNull();
  });
});

describe("withRetries", () => {
  const failing = (errors: ProviderError[]) => {
    let calls = 0;
    return {
      calls: () => calls,
      open: async function* (): AsyncGenerator<ModelEvent> {
        calls++;
        const err = errors.shift();
        if (err) throw err;
        yield { type: "stop", reason: "end" };
      },
    };
  };

  test("backoff doubles and is capped; Retry-After capped at 300 s", async () => {
    const delays: number[] = [];
    const sleep = async (ms: number) => {
      delays.push(ms);
    };
    const src = failing([
      new ProviderError("a", "server"),
      new ProviderError("b", "server"),
      new ProviderError("c", "rate_limit", 429, 9999),
    ]);
    await collect(
      withRetries(
        src.open,
        { attempts: 4, baseDelayMs: 1000, maxDelayMs: 1500, rateLimit: true },
        sleep,
      ),
    );
    expect(delays).toEqual([1000, 1500, 300_000]);
  });

  test("a zero Retry-After falls back to exponential backoff", async () => {
    const delays: number[] = [];
    const src = failing([new ProviderError("slow", "rate_limit", 429, 0)]);
    await collect(
      withRetries(
        src.open,
        { attempts: 2, baseDelayMs: 700, maxDelayMs: 1500, rateLimit: true },
        async (ms) => {
          delays.push(ms);
        },
      ),
    );
    expect(delays).toEqual([700]);
  });

  test("gives up after the attempts and rethrows the last error", async () => {
    const src = failing([
      new ProviderError("a", "server"),
      new ProviderError("b", "server"),
      new ProviderError("c", "server"),
    ]);
    const run = collect(
      withRetries(
        src.open,
        { attempts: 3, baseDelayMs: 1, maxDelayMs: 1, rateLimit: true },
        async () => {},
      ),
    );
    await expect(run).rejects.toThrow("c");
    expect(src.calls()).toBe(3);
  });
});

describe("guardStream", () => {
  test("a TypeError inside the stream becomes a server ProviderError", async () => {
    async function* broken(): AsyncGenerator<ModelEvent> {
      const data = JSON.parse("{}") as { a: { b: string } };
      yield { type: "text_delta", text: data.a.b };
    }
    const err = await collect(guardStream(broken(), never)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).kind).toBe("server");
    expect((err as ProviderError).message).toContain("malformed stream event");
  });

  test("wrong-typed fields are caught", async () => {
    async function* bad(): AsyncGenerator<ModelEvent> {
      yield { type: "text_delta", text: 5 as unknown as string };
    }
    await expect(collect(guardStream(bad(), never))).rejects.toThrow("text is number");
  });

  test("a delta for a call that never started", async () => {
    async function* bad(): AsyncGenerator<ModelEvent> {
      yield { type: "tool_call_delta", index: 3, argsJson: "{}" };
    }
    await expect(collect(guardStream(bad(), never))).rejects.toThrow("which never started");
  });

  test("an event of unknown type is a descriptive error", async () => {
    async function* odd(): AsyncGenerator<ModelEvent> {
      yield { type: "mystery" } as unknown as ModelEvent;
    }
    await expect(collect(guardStream(odd(), never))).rejects.toThrow("unknown event type mystery");
  });

  test("an abort passes through untouched", async () => {
    const ctl = new AbortController();
    async function* aborted(): AsyncGenerator<ModelEvent> {
      yield* [];
      ctl.abort();
      throw new DOMException("aborted", "AbortError");
    }
    const err = await collect(guardStream(aborted(), ctl.signal)).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(ProviderError);
  });

  test("ProviderError passes through unchanged", async () => {
    async function* auth(): AsyncGenerator<ModelEvent> {
      yield* [];
      throw new ProviderError("bad key", "auth", 401);
    }
    const err = (await collect(guardStream(auth(), never)).catch(
      (e: unknown) => e,
    )) as ProviderError;
    expect(err.kind).toBe("auth");
  });
});

describe("postSse", () => {
  test.each([307, 308])("HTTP %i не пересылает документ другому серверу", async (status) => {
    let firstServerCalls = 0;
    let secondServerCalls = 0;
    const second = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        secondServerCalls++;
        return new Response(null, { status: 400 });
      },
    });
    const first = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        firstServerCalls++;
        return new Response("private-marker", {
          status,
          headers: { Location: `${second.url}other?secret=private-marker` },
        });
      },
    });
    try {
      const provider = new OpenAIChat({ apiKey: "fake", baseUrl: first.url.href });
      const error = await collect(provider.stream(req({ system: "синтетический документ" }))).catch(
        (err: unknown) => err,
      );
      expect(secondServerCalls).toBe(0);
      expect(firstServerCalls).toBe(1);
      expect(error).toMatchObject({ status, retryable: false });
      expect(String(error)).not.toContain("private-marker");
    } finally {
      first.stop(true);
      second.stop(true);
    }
  });

  test("a read error mid-stream is a network ProviderError", async () => {
    const enc = new TextEncoder();
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(enc.encode("data: 1\n\n"));
        } else controller.error(new TypeError("socket hang up"));
      },
    });
    const fetch = async () =>
      new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    const it = postSse(fetch, "http://x", { headers: {}, body: {}, signal: never });
    const out: string[] = [];
    const err = await (async () => {
      for await (const m of it) out.push(m.data);
    })().catch((e: unknown) => e);
    expect(out).toEqual(["1"]);
    expect((err as ProviderError).kind).toBe("network");
  });

  test("a JSON body with status 200 is an error, not an empty stream", async () => {
    const { fetch } = scriptedFetch([jsonResponse(200, { error: { message: "quota exceeded" } })]);
    const it = postSse(fetch, "http://x", { headers: {}, body: {}, signal: never });
    const err = await (async () => {
      for await (const _ of it) {
      }
    })().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).message).toContain("quota exceeded");
  });

  test("HTTP-date Retry-After on a 429", async () => {
    const at = new Date(Date.now() + 20_000).toUTCString();
    const { fetch } = scriptedFetch([
      jsonResponse(429, { error: { message: "slow" } }, { "retry-after": at }),
    ]);
    const it = postSse(fetch, "http://x", { headers: {}, body: {}, signal: never });
    const err = (await (async () => {
      for await (const _ of it) {
      }
    })().catch((e: unknown) => e)) as ProviderError;
    expect(err.kind).toBe("rate_limit");
    expect(err.retryAfter).toBeGreaterThan(15);
    expect(err.retryAfter).toBeLessThanOrEqual(20);
  });
});

describe("OpenAIChat stream end", () => {
  test("a stream cut before finish_reason and [DONE] is a retryable server error", async () => {
    const { fetch, requests } = scriptedFetch([
      sseResponse([{ choices: [{ delta: {} }] }]),
      sseResponse([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }], {
        done: true,
      }),
    ]);
    const p = new OpenAIChat({ apiKey: "k", fetch, sleep: async () => {} });
    const events = await collect(p.stream(req()));
    expect(requests).toHaveLength(2);
    expect(events).toContainEqual({ type: "text_delta", text: "ok" });
  });

  test("cut after text was shown propagates (no duplicate text)", async () => {
    const { fetch } = scriptedFetch([sseResponse([{ choices: [{ delta: { content: "half" } }] }])]);
    const p = new OpenAIChat({ apiKey: "k", fetch, sleep: async () => {} });
    await expect(collect(p.stream(req()))).rejects.toThrow(
      "stream ended before the response finished",
    );
  });

  test("withRetry returns the same adapter with another policy", async () => {
    const { fetch, requests } = scriptedFetch([
      jsonResponse(429, { error: { message: "slow" } }),
      sseResponse([{ choices: [{ delta: {}, finish_reason: "stop" }] }], { done: true }),
    ]);
    const p = new OpenAIChat({ apiKey: "k", fetch, sleep: async () => {} });
    const strict = p.withRetry({ attempts: 3, baseDelayMs: 1, maxDelayMs: 1, rateLimit: false });
    expect(strict.name).toBe(p.name);
    await expect(collect(strict.stream(req()))).rejects.toThrow("HTTP 429");
    expect(requests).toHaveLength(1);
  });
});
