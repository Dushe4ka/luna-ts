import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cost,
  DEFAULT_WINDOW,
  type FetchLike,
  fetchOpenRouterPrices,
  isPricingCacheStale,
  LunaError,
  loadPricingCache,
  lookup,
  MAX_CACHE_CHARS,
  MAX_PRICING_ANSWER,
  matchCachedPrice,
  OPENROUTER_MODELS_URL,
  PRICING_CACHE_FILE,
  type PricingCache,
  parseOpenRouterModels,
  pricingCacheDay,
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
        priced("a/hex", "0x10", "0.000001"),
        priced("a/bin", "0b1", "0.000001"),
        priced("a/spaced", " 0.000001", "0.000001"),
        priced("a/signed", "+0.000001", "0.000001"),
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

  test("decimal and exponent notation are accepted", () => {
    const models = parseOpenRouterModels(
      answer([priced("a/exp", "3e-6", "1.5E-5"), priced("a/dot", ".000001", "2.")]),
    );
    expect(models["a/exp"]).toEqual({ input: 3, output: 15 });
    expect(models["a/dot"]).toEqual({ input: 1, output: 2_000_000 });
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

  test("fetched_at must be a strict ISO timestamp, else the cache is ignored", () => {
    const dir = tempDir();
    try {
      const write = (fetchedAt: string) =>
        writeFileSync(
          join(dir, PRICING_CACHE_FILE),
          JSON.stringify({ fetched_at: fetchedAt, models: { "a/b": { input: 1, output: 2 } } }),
        );
      const now = new Date("2026-12-05T12:00:00.000Z");
      for (const bad of [
        "2026-12-01",
        "12/01/2026",
        "2026-12-01T10:00:00+03:00",
        "2026-02-30T10:00:00.000Z",
        "1",
      ]) {
        write(bad);
        expect(loadPricingCache(dir, now)).toBeNull();
      }
      write("2026-12-01T10:00:00.000Z");
      expect(loadPricingCache(dir, now)?.fetchedAt).toBe("2026-12-01T10:00:00.000Z");
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  test("a date in the future beyond a day of clock skew ignores the cache", () => {
    const dir = tempDir();
    try {
      const now = new Date("2026-12-05T12:00:00.000Z");
      const write = (date: Date) =>
        writeFileSync(
          join(dir, PRICING_CACHE_FILE),
          serializePricingCache(cacheOf({ "a/b": { input: 1, output: 2 } }, date)),
        );
      write(new Date(now.getTime() + 2 * DAY));
      expect(loadPricingCache(dir, now)).toBeNull();
      write(new Date(now.getTime() + DAY / 2));
      expect(loadPricingCache(dir, now)).not.toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  test("the cache day is shown from the parsed date", () => {
    expect(pricingCacheDay(cacheOf({}, new Date("2026-10-01T23:59:59.000Z")))).toBe("2026-10-01");
    expect(pricingCacheDay({ fetchedAt: "garbage", models: {} })).toBe("unknown date");
    expect(isPricingCacheStale({ fetchedAt: "garbage", models: {} })).toBe(true);
  });

  test("a cache larger than the read limit is refused on write", () => {
    const models: PricingCache["models"] = {};
    for (let i = 0; i < 20_000; i++) models[`vendor/model-${i}`] = { input: 1, output: 2 };
    expect(() => serializePricingCache(cacheOf(models))).toThrow("too large");
    const ok = serializePricingCache(cacheOf({ "a/b": { input: 1, output: 2 } }));
    expect(ok.length).toBeLessThan(MAX_CACHE_CHARS);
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
    "openai/gpt-4o": { input: 2.5, output: 10 },
    "openai/gpt-4o-2024-05-13": { input: 5, output: 15 },
    "openai/gpt-4o-2024-08-06": { input: 2.5, output: 10 },
    "openai/o1-2024-12-17": { input: 15, output: 60 },
    "openai/o1-2025-01-01": { input: 16, output: 61 },
    "deepseek/deepseek-chat": { input: 0.3, output: 0.9 },
    "deepseek/deepseek-r1": { input: 0.5, output: 2 },
    "deepseek/deepseek-r1:free": { input: 0, output: 0 },
    "mistralai/mistral-large": { input: 2, output: 6 },
    "meta-llama/llama-3.3-70b-instruct": { input: 0.1, output: 0.3 },
  });

  test("openrouter: only the full OpenRouter id, case-insensitive", () => {
    const or = (m: string) => matchCachedPrice(cache, "openrouter", m, null)?.input;
    expect(or("Anthropic/Claude-Sonnet-4.5")).toBe(3.3);
    expect(or("deepseek/deepseek-r1:free")).toBe(0);
    expect(or("claude-sonnet-4.5")).toBeUndefined();
    expect(matchCachedPrice(cache, "openrouter", "x/unknown", "gpt-5")).toBeNull();
  });

  test("a direct vendor provider matches only its own vendor's models", () => {
    expect(matchCachedPrice(cache, "anthropic", "claude-sonnet-4-5-20250929", null)?.input).toBe(
      3.3,
    );
    expect(matchCachedPrice(cache, "anthropic", "claude-sonnet-4-20250514", null)?.input).toBe(3);
    expect(matchCachedPrice(cache, "openai", "gpt-5-mini", null)?.input).toBe(0.25);
    expect(matchCachedPrice(cache, "openai_chat", "gpt-5", null)?.input).toBe(1);
    expect(matchCachedPrice(cache, "deepseek", "deepseek-chat", null)?.input).toBe(0.3);
    expect(matchCachedPrice(cache, "mistral", "mistral-large", null)?.input).toBe(2);
    // чужой вендор: модель deepseek у провайдера openai не берёт цену deepseek
    expect(matchCachedPrice(cache, "openai", "deepseek-chat", null)).toBeNull();
    expect(matchCachedPrice(cache, "anthropic", "gpt-5", null)).toBeNull();
  });

  test("hosters, local, custom and unknown providers never use the cache", () => {
    for (const provider of ["groq", "together", "fireworks", "ollama", "my-proxy", "fake"]) {
      expect(matchCachedPrice(cache, provider, "deepseek-chat", "deepseek")).toBeNull();
      expect(matchCachedPrice(cache, provider, "llama-3.3-70b-instruct", null)).toBeNull();
    }
    expect(matchCachedPrice(cache, null, "gpt-5", "gpt-5")).toBeNull();
  });

  test("an exact name wins over date stripping; dated snapshots do not hide the alias", () => {
    const oa = (m: string) => matchCachedPrice(cache, "openai", m, null)?.input;
    expect(oa("gpt-4o")).toBe(2.5);
    expect(oa("gpt-4o-2024-05-13")).toBe(5);
    // снимка нет в кэше: цена недатированного алиаса
    expect(oa("gpt-4o-2024-11-20")).toBe(2.5);
    // два датированных снимка без алиаса — неоднозначно
    expect(oa("o1")).toBeUndefined();
    expect(oa("o1-2024-12-17")).toBe(15);
  });

  test("variants match only themselves", () => {
    expect(matchCachedPrice(cache, "deepseek", "deepseek-r1", null)?.input).toBe(0.5);
    expect(matchCachedPrice(cache, "deepseek", "deepseek-r1:free", null)?.input).toBe(0);
  });

  test("otherwise the catalog key from models.toml is matched within the vendor", () => {
    expect(matchCachedPrice(cache, "openai", "gpt-5-turbo-preview", "gpt-5")?.input).toBe(1);
    expect(matchCachedPrice(cache, "openai", "something-else", null)).toBeNull();
  });

  test("lookup: user override → cache → models.toml", () => {
    const viaCache = lookup("claude-sonnet-4-20250514", {}, cache, "anthropic");
    expect(viaCache.priceSource).toBe("cache");
    expect(viaCache.key).toBe("claude-sonnet-4");
    expect(viaCache.contextWindow).toBe(200_000);
    expect([viaCache.inputPrice, viaCache.outputPrice]).toEqual([3, 15]);

    const own = lookup(
      "claude-sonnet-4-20250514",
      { "claude-sonnet-4": { input: 7, output: 8 } },
      cache,
      "anthropic",
    );
    expect(own.priceSource).toBe("override");
    expect([own.inputPrice, own.outputPrice]).toEqual([7, 8]);

    const packaged = lookup("claude-opus-4-1", {}, cache, "anthropic");
    expect(packaged.priceSource).toBe("catalog");
    expect(packaged.inputPrice).toBe(15);

    expect(lookup("totally-new-model", {}, cache, "anthropic").priceSource).toBeNull();
  });

  test("lookup for a hoster goes straight to models.toml", () => {
    const info = lookup("claude-sonnet-4-20250514", {}, cache, "my-proxy");
    expect(info.priceSource).toBe("catalog");
    expect(info.inputPrice).toBe(3);
    expect(lookup("deepseek-chat", {}, cache, "groq").priceSource).toBe("catalog");
  });

  test("cache prices replace all four packaged prices (missing cache prices fall to input)", () => {
    const info = lookup("claude-sonnet-4-5-20250929", {}, cache, "anthropic");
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
    const info = lookup("meta-llama/llama-3.3-70b-instruct", {}, cache, "openrouter");
    expect(info.priceSource).toBe("cache");
    expect(info.inputPrice).toBe(0.1);
    expect(info.contextWindow).toBe(DEFAULT_WINDOW);
  });

  test("without a cache lookup is unchanged", () => {
    expect(lookup("claude-sonnet-4-20250514").priceSource).toBe("catalog");
    expect(lookup("claude-sonnet-4-20250514").inputPrice).toBe(3);
  });
});
