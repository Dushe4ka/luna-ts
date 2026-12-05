import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cost,
  type FetchLike,
  fetchOpenRouterPrices,
  isPricingCacheStale,
  LunaError,
  loadPricingCache,
  lookup,
  MAX_PRICING_ANSWER,
  matchCachedPrice,
  OPENROUTER_MODELS_URL,
  PRICING_CACHE_FILE,
  type PricingCache,
  parseOpenRouterModels,
  serializePricingCache,
} from "@luna/core";
import { emptyUsage } from "@luna/protocol";

const DAY = 24 * 60 * 60 * 1000;

function answer(models: unknown[]): unknown {
  return { data: models };
}

function priced(id: string, prompt: unknown, completion: unknown, extra = {}): unknown {
  return { id, name: id, pricing: { prompt, completion, ...extra } };
}

function cacheOf(models: PricingCache["models"], fetchedAt = new Date()): PricingCache {
  return { fetchedAt: fetchedAt.toISOString(), models };
}

function jsonFetch(body: string, init: ResponseInit = {}): FetchLike {
  return async () => new Response(body, { status: 200, ...init });
}

function tempDir(): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), "luna-pricing-")));
}

describe("parseOpenRouterModels", () => {
  test("per-token prices become per-million prices", () => {
    const models = parseOpenRouterModels(
      answer([
        priced("anthropic/claude-sonnet-4", "0.000003", "0.000015", {
          input_cache_read: "0.0000003",
          input_cache_write: "0.00000375",
        }),
      ]),
    );
    expect(models["anthropic/claude-sonnet-4"]).toEqual({
      input: 3,
      output: 15,
      cache_read: 0.3,
      cache_write: 3.75,
    });
  });

  test("numeric prices are accepted too, zero is a valid price", () => {
    const models = parseOpenRouterModels(answer([priced("x/free-model", 0, "0")]));
    expect(models["x/free-model"]).toEqual({ input: 0, output: 0 });
  });

  test("non-numeric, negative and missing prices are skipped", () => {
    const models = parseOpenRouterModels(
      answer([
        priced("openrouter/auto", "-1", "-1"),
        priced("a/words", "cheap", "0.000001"),
        priced("a/empty", "", "0.000001"),
        priced("a/inf", "Infinity", "0.000001"),
        { id: "a/nopricing" },
        { id: "a/half", pricing: { prompt: "0.000001" } },
        { pricing: { prompt: "0.000001", completion: "0.000001" } },
        "garbage",
        priced("a/ok", "0.000001", "0.000002", { input_cache_read: "-1", input_cache_write: "x" }),
      ]),
    );
    expect(Object.keys(models)).toEqual(["a/ok"]);
    expect(models["a/ok"]).toEqual({ input: 1, output: 2 });
  });

  test("an answer without a data list is an error", () => {
    expect(() => parseOpenRouterModels({ models: [] })).toThrow(LunaError);
    expect(() => parseOpenRouterModels([])).toThrow(LunaError);
  });

  test("an answer without a single usable price is an error", () => {
    expect(() => parseOpenRouterModels(answer([priced("a/b", "-1", "-1")]))).toThrow(
      "no usable prices",
    );
  });
});

describe("fetchOpenRouterPrices", () => {
  test("one GET without a key, redirects not followed, with a timeout", async () => {
    let seen: RequestInit | undefined;
    const fetchFn: FetchLike = async (url, init) => {
      seen = init;
      expect(url).toBe(OPENROUTER_MODELS_URL);
      return Response.json(answer([priced("a/b", "0.000001", "0.000002")]));
    };
    const now = new Date("2026-12-01T10:00:00Z");
    const cache = await fetchOpenRouterPrices({ fetch: fetchFn, now: () => now });
    expect(cache.fetchedAt).toBe("2026-12-01T10:00:00.000Z");
    expect(cache.models["a/b"]).toEqual({ input: 1, output: 2 });
    expect(seen?.method).toBe("GET");
    expect(seen?.redirect).toBe("manual");
    expect(seen?.signal).toBeInstanceOf(AbortSignal);
    const headers = new Headers(seen?.headers);
    expect(headers.has("authorization")).toBe(false);
  });

  test("HTTP error status is an error with the status", async () => {
    const fetchFn = jsonFetch("nope", { status: 503 });
    await expect(fetchOpenRouterPrices({ fetch: fetchFn })).rejects.toThrow("HTTP 503");
  });

  test("a redirect is not followed and is an error", async () => {
    const fetchFn = jsonFetch("", { status: 302, headers: { location: "https://evil" } });
    await expect(fetchOpenRouterPrices({ fetch: fetchFn })).rejects.toThrow("HTTP 302");
  });

  test("invalid JSON is an error", async () => {
    await expect(fetchOpenRouterPrices({ fetch: jsonFetch("{not json") })).rejects.toThrow(
      LunaError,
    );
  });

  test("an oversized answer is cut off while streaming", async () => {
    let pulled = 0;
    const chunk = new Uint8Array(1024 * 1024);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        if (pulled > 100) controller.close();
        else controller.enqueue(chunk);
      },
    });
    const fetchFn: FetchLike = async () => new Response(body);
    await expect(fetchOpenRouterPrices({ fetch: fetchFn })).rejects.toThrow("too large");
    expect(pulled).toBeLessThanOrEqual(MAX_PRICING_ANSWER / chunk.length + 2);
  });

  test("a network failure is an error", async () => {
    const fetchFn: FetchLike = async () => {
      throw new TypeError("connection refused");
    };
    await expect(fetchOpenRouterPrices({ fetch: fetchFn })).rejects.toThrow("connection refused");
  });
});

describe("pricing cache file", () => {
  test("round trip through the file in the config dir", () => {
    const dir = tempDir();
    try {
      const cache = cacheOf({ "a/b": { input: 1, output: 2, cache_read: 0.1 } });
      writeFileSync(join(dir, PRICING_CACHE_FILE), serializePricingCache(cache));
      expect(loadPricingCache(dir)).toEqual(cache);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  test("a missing, corrupt or wrong-shaped cache is ignored silently", () => {
    const dir = tempDir();
    try {
      expect(loadPricingCache(dir)).toBeNull();
      const file = join(dir, PRICING_CACHE_FILE);
      writeFileSync(file, "{broken");
      expect(loadPricingCache(dir)).toBeNull();
      writeFileSync(file, JSON.stringify({ fetched_at: "yesterday", models: {} }));
      expect(loadPricingCache(dir)).toBeNull();
      writeFileSync(file, JSON.stringify({ fetched_at: new Date().toISOString(), models: [] }));
      expect(loadPricingCache(dir)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  test("a directory in place of the cache is ignored", () => {
    const dir = tempDir();
    try {
      mkdirSync(join(dir, PRICING_CACHE_FILE));
      expect(loadPricingCache(dir)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  test("bad entries inside a valid cache are dropped, good ones kept", () => {
    const dir = tempDir();
    try {
      const fetchedAt = new Date().toISOString();
      writeFileSync(
        join(dir, PRICING_CACHE_FILE),
        JSON.stringify({
          version: 1,
          fetched_at: fetchedAt,
          models: { "a/ok": { input: 1, output: 2 }, "a/bad": { input: -1, output: 2 } },
        }),
      );
      expect(loadPricingCache(dir)?.models).toEqual({ "a/ok": { input: 1, output: 2 } });
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  test("a cache older than 30 days is stale", () => {
    const now = new Date("2026-12-31T00:00:00Z");
    const fresh = cacheOf({}, new Date(now.getTime() - 29 * DAY));
    const old = cacheOf({}, new Date(now.getTime() - 31 * DAY));
    expect(isPricingCacheStale(fresh, now)).toBe(false);
    expect(isPricingCacheStale(old, now)).toBe(true);
  });
});

describe("matching OpenRouter ids to Luna model ids", () => {
  const cache = cacheOf({
    "anthropic/claude-sonnet-4": { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
    "anthropic/claude-sonnet-4.5": { input: 3.3, output: 16.5 },
    "openai/gpt-5": { input: 1, output: 9 },
    "openai/gpt-5-mini": { input: 0.25, output: 2 },
    "deepseek/deepseek-r1": { input: 0.5, output: 2 },
    "deepseek/deepseek-r1:free": { input: 0, output: 0 },
    "vendor-a/shared-model": { input: 1, output: 1 },
    "vendor-b/shared-model": { input: 2, output: 2 },
  });

  test("a full OpenRouter id matches exactly (case-insensitive)", () => {
    expect(matchCachedPrice(cache, "Anthropic/Claude-Sonnet-4.5", null)?.input).toBe(3.3);
    expect(matchCachedPrice(cache, "deepseek/deepseek-r1:free", null)?.input).toBe(0);
  });

  test("a native id matches the part after the slash; dots, dashes and dates normalised", () => {
    expect(matchCachedPrice(cache, "claude-sonnet-4-5-20250929", null)?.input).toBe(3.3);
    expect(matchCachedPrice(cache, "claude-sonnet-4-20250514", null)?.input).toBe(3);
    expect(matchCachedPrice(cache, "gpt-5-mini", null)?.input).toBe(0.25);
    expect(matchCachedPrice(cache, "deepseek-r1", null)?.input).toBe(0.5);
  });

  test("the same model name under two vendors is ambiguous and not used", () => {
    expect(matchCachedPrice(cache, "shared-model", null)).toBeNull();
    expect(matchCachedPrice(cache, "vendor-b/shared-model", null)?.input).toBe(2);
  });

  test("otherwise the catalog key from models.toml is matched", () => {
    expect(matchCachedPrice(cache, "gpt-5-turbo-preview", "gpt-5")?.input).toBe(1);
    expect(matchCachedPrice(cache, "something-else", null)).toBeNull();
  });

  test("lookup: user override → cache → models.toml", () => {
    const viaCache = lookup("claude-sonnet-4-20250514", {}, cache);
    expect(viaCache.priceSource).toBe("cache");
    expect(viaCache.key).toBe("claude-sonnet-4");
    expect(viaCache.contextWindow).toBe(200_000);
    expect([viaCache.inputPrice, viaCache.outputPrice]).toEqual([3, 15]);

    const own = lookup(
      "claude-sonnet-4-20250514",
      { "claude-sonnet-4": { input: 7, output: 8 } },
      cache,
    );
    expect(own.priceSource).toBe("override");
    expect([own.inputPrice, own.outputPrice]).toEqual([7, 8]);

    const packaged = lookup("claude-opus-4-1", {}, cache);
    expect(packaged.priceSource).toBe("catalog");
    expect(packaged.inputPrice).toBe(15);

    expect(lookup("totally-new-model", {}, cache).priceSource).toBeNull();
  });

  test("cache prices replace all four packaged prices (missing cache prices fall to input)", () => {
    const info = lookup("claude-sonnet-4-5-20250929", {}, cache);
    expect([info.inputPrice, info.outputPrice, info.cacheReadPrice, info.cacheWritePrice]).toEqual([
      3.3,
      16.5,
      null,
      null,
    ]);
    const usage = { ...emptyUsage(), input: 1_000_000 };
    expect(cost(usage, info)).toBeCloseTo(3.3);
  });

  test("a model only known to the cache gets cache prices and default window", () => {
    const info = lookup("deepseek/deepseek-r1", {}, cache);
    expect(info.priceSource).toBe("cache");
    expect(info.inputPrice).toBe(0.5);
  });

  test("without a cache lookup is unchanged", () => {
    expect(lookup("claude-sonnet-4-20250514").priceSource).toBe("catalog");
    expect(lookup("claude-sonnet-4-20250514").inputPrice).toBe(3);
  });
});
