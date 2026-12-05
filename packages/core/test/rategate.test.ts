import { describe, expect, test } from "bun:test";
import {
  GatedProvider,
  gated,
  type ModelEvent,
  type ModelRequest,
  OpenAIChat,
  type Provider,
  ProviderError,
  RateGate,
  type RetryPolicy,
} from "@luna/core";
import { collect, jsonResponse, req, scriptedFetch } from "./support/sse.ts";

/** Виртуальное время: sleep двигает часы. */
function virtualTime(start = 0) {
  let now = start;
  const sleeps: number[] = [];
  return {
    clock: () => now,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      now += ms / 1000;
    },
    advance: (s: number) => {
      now += s;
    },
    sleeps,
  };
}

/** Провайдер из сценария: элемент — ошибка или событие; запоминает политику ретраев. */
class Scripted implements Provider {
  readonly name = "scripted";
  calls = 0;
  policy: RetryPolicy | null = null;
  constructor(private readonly script: Array<ProviderError | "ok" | "partial-then-429">) {}
  withRetry(policy: RetryPolicy): Provider {
    // та же очередь сценария (общий массив), своя политика
    const copy = new Scripted(this.script);
    copy.policy = policy;
    return copy;
  }
  async *stream(_r: ModelRequest): AsyncGenerator<ModelEvent> {
    this.calls++;
    const step = this.script.shift() ?? "ok";
    if (step instanceof ProviderError) throw step;
    if (step === "partial-then-429") {
      yield { type: "text_delta", text: "x" };
      throw new ProviderError("slow", "rate_limit", 429, 1);
    }
    yield { type: "stop", reason: "end" };
  }
}

const r429 = (after: number | null = null) => new ProviderError("slow", "rate_limit", 429, after);

describe("RateGate without a bucket (rpm null)", () => {
  test("any number of acquires go through at once", async () => {
    const t = virtualTime();
    const gate = new RateGate(null, t);
    await Promise.all(Array.from({ length: 50 }, () => gate.acquire()));
    expect(t.sleeps).toEqual([]);
    expect(gate.rpm).toBeNull();
    expect(gate.target).toBeNull();
  });

  test("a 429 still pauses everybody for Retry-After, the rate stays unlimited", async () => {
    const t = virtualTime();
    const gate = new RateGate(null, t);
    gate.penalize(5);
    await Promise.all([gate.acquire(), gate.acquire(), gate.acquire()]);
    expect(t.clock()).toBe(5);
    expect(t.sleeps).toEqual([5000]);
    expect(gate.rpm).toBeNull();
    await Promise.all(Array.from({ length: 20 }, () => gate.acquire()));
    expect(t.sleeps).toEqual([5000]);
  });
});

describe("RateGate", () => {
  test("tokens space requests at the rate", async () => {
    const t = virtualTime();
    const gate = new RateGate(60, t);
    for (let i = 0; i < 9; i++) await gate.acquire();
    // ёмкость 6 (60/10), дальше — по одному в секунду
    expect(t.sleeps.length).toBe(3);
    for (const ms of t.sleeps) expect(ms).toBeCloseTo(1000, -1);
  });

  test("a 429 waits Retry-After and halves the rate", async () => {
    const t = virtualTime();
    const gate = new RateGate(60, t);
    gate.penalize(7);
    expect(gate.rpm).toBe(30);
    await gate.acquire();
    expect(t.clock()).toBeGreaterThanOrEqual(7);
  });

  test("missing Retry-After uses the default backoff; a huge one is capped", async () => {
    const t = virtualTime();
    const gate = new RateGate(60, t);
    gate.penalize(null);
    await gate.acquire();
    expect(t.clock()).toBeCloseTo(10, 5);
    const t2 = virtualTime();
    const gate2 = new RateGate(60, t2);
    gate2.penalize(99_999);
    await gate2.acquire();
    expect(t2.clock()).toBeCloseTo(300, 5);
    expect(t2.sleeps[0]).toBeCloseTo(300_000, 3);
  });

  test("the rate recovers slowly after ten quiet minutes and never drops below 1", async () => {
    const t = virtualTime();
    const gate = new RateGate(60, t);
    const seen: number[] = [];
    gate.onRate((rpm) => seen.push(rpm));
    gate.penalize(1);
    expect(gate.rpm).toBe(30);
    t.advance(600 + 60);
    await gate.acquire();
    expect(gate.rpm).toBeCloseTo(36, 5);
    t.advance(60 * 10);
    await gate.acquire();
    expect(gate.rpm).toBe(60);
    expect(seen[0]).toBe(30);
    const low = new RateGate(1.5, virtualTime());
    low.penalize(1);
    expect(low.rpm).toBe(1);
  });

  test("no recovery before the quiet period ends", async () => {
    const t = virtualTime();
    const gate = new RateGate(60, t);
    gate.penalize(1);
    t.advance(599);
    await gate.acquire();
    expect(gate.rpm).toBe(30);
  });

  test("concurrent acquires resolve in call order, spaced at the rate", async () => {
    const t = virtualTime();
    const gate = new RateGate(60, t);
    const order: number[] = [];
    await Promise.all(
      Array.from({ length: 9 }, (_, i) => gate.acquire().then(() => order.push(i))),
    );
    expect(order).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    // 6 сразу (ёмкость), остальные по одному в секунду
    expect(t.sleeps.length).toBe(3);
    expect(t.clock()).toBeCloseTo(3, 5);
  });

  test("aborting a queued acquire rejects at once and does not stall the others", async () => {
    let now = 0;
    const release: Array<() => void> = [];
    const gate = new RateGate(60, {
      clock: () => now,
      sleep: (ms) =>
        new Promise<void>((resolve) => {
          release.push(() => {
            now += ms / 1000;
            resolve();
          });
        }),
    });
    gate.penalize(3);
    const order: string[] = [];
    const a = gate.acquire().then(() => order.push("a"));
    const ctl = new AbortController();
    const b = gate.acquire(ctl.signal).then(
      () => order.push("b"),
      () => order.push("b-aborted"),
    );
    const c = gate.acquire().then(() => order.push("c"));
    await Promise.resolve();
    ctl.abort(new Error("stop"));
    await b;
    // голова ещё спит на блокировке, а отменённый уже отклонён
    expect(order).toEqual(["b-aborted"]);
    expect(release.length).toBe(1);
    release.shift()?.();
    await Promise.all([a, c]);
    expect(order).toEqual(["b-aborted", "a", "c"]);
  });

  test("an already aborted signal rejects without waiting", async () => {
    const gate = new RateGate(60, virtualTime());
    const ctl = new AbortController();
    ctl.abort(new Error("gone"));
    await expect(gate.acquire(ctl.signal)).rejects.toThrow("gone");
  });

  test("target is read-only outside setTarget", () => {
    const gate = new RateGate(60, virtualTime());
    expect(gate.target).toBe(60);
    gate.setTarget(20);
    expect(gate.target).toBe(20);
  });

  test("rpm must be positive", () => {
    expect(() => new RateGate(0)).toThrow("rpm must be > 0");
    expect(() => new RateGate(5).setTarget(-1)).toThrow("rpm must be > 0");
  });

  test("a lower target applies at once", () => {
    const gate = new RateGate(60, virtualTime());
    gate.setTarget(10);
    expect(gate.rpm).toBe(10);
  });

  test("acquire honours abort", async () => {
    const gate = new RateGate(60, {
      clock: () => 0,
      sleep: (_ms, signal) =>
        new Promise((_, rej) => signal?.addEventListener("abort", () => rej(signal.reason))),
    });
    gate.penalize(100);
    const ctl = new AbortController();
    const waiting = gate.acquire(ctl.signal);
    ctl.abort(new Error("stop"));
    await expect(waiting).rejects.toThrow("stop");
  });
});

describe("GatedProvider", () => {
  test("retries after a 429 and penalizes the gate", async () => {
    const t = virtualTime();
    const gate = new RateGate(60, t);
    const inner = new Scripted([r429(2), "ok"]);
    const events = await collect(new GatedProvider(inner, gate).stream(req()));
    expect(events.at(-1)).toEqual({ type: "stop", reason: "end" });
    expect(gate.rpm).toBe(30);
  });

  test("gives up after its attempts", async () => {
    const gate = new RateGate(60, virtualTime());
    const inner = new Scripted([r429(), r429(), r429()]);
    await expect(collect(new GatedProvider(inner, gate, 3).stream(req()))).rejects.toThrow("slow");
  });

  test("a 429 after output started propagates (and still penalizes)", async () => {
    const gate = new RateGate(60, virtualTime());
    const inner = new Scripted(["partial-then-429"]);
    await expect(collect(new GatedProvider(inner, gate).stream(req()))).rejects.toThrow("slow");
    expect(gate.rpm).toBe(30);
  });

  test("other errors pass through without penalty", async () => {
    const gate = new RateGate(60, virtualTime());
    const inner = new Scripted([new ProviderError("bad", "auth", 401)]);
    await expect(collect(new GatedProvider(inner, gate).stream(req()))).rejects.toThrow("bad");
    expect(gate.rpm).toBe(60);
  });

  test("the inner provider is used with rateLimit retries off", () => {
    const gate = new RateGate(60, virtualTime());
    const inner = new Scripted([]);
    const g = new GatedProvider(inner, gate);
    expect((g.inner as Scripted).policy?.rateLimit).toBe(false);
  });

  test("gated wraps once", () => {
    const gate = new RateGate(60, virtualTime());
    const once = gated(new Scripted([]), gate);
    expect(gated(once, gate)).toBe(once);
  });

  test("every real adapter request passes the gate exactly once (no hidden 429 retries)", async () => {
    const t = virtualTime();
    let acquired = 0;
    class CountingGate extends RateGate {
      override acquire(signal?: AbortSignal): Promise<void> {
        acquired++;
        return super.acquire(signal);
      }
    }
    const gate = new CountingGate(600, t);
    const body = { error: { message: "slow" } };
    const { fetch, requests } = scriptedFetch(
      Array.from({ length: 5 }, () => jsonResponse(429, body)),
    );
    const inner = new OpenAIChat({
      apiKey: "k",
      fetch,
      sleep: async () => {
        throw new Error("the adapter must not sleep on 429 behind the gate");
      },
    });
    const provider = new GatedProvider(inner, gate, 5);
    await expect(collect(provider.stream(req()))).rejects.toMatchObject({ kind: "rate_limit" });
    // без ворот адаптер сделал бы 5 x 3 = 15 запросов
    expect(requests.length).toBe(5);
    expect(acquired).toBe(5);
  });

  test("an ungated adapter still retries 429 itself", async () => {
    const { fetch, requests } = scriptedFetch(
      Array.from({ length: 3 }, () => jsonResponse(429, { error: { message: "slow" } })),
    );
    const inner = new OpenAIChat({ apiKey: "k", fetch, sleep: async () => {} });
    await expect(collect(inner.stream(req()))).rejects.toMatchObject({ kind: "rate_limit" });
    expect(requests.length).toBe(3);
  });
});
