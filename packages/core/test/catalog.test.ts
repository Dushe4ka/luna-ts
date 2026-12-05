import { describe, expect, test } from "bun:test";
import { cost, DEFAULT_WINDOW, lookup, type ModelInfo } from "@luna/core";

describe("catalog", () => {
  test("longest matching key wins", () => {
    const info = lookup("claude-sonnet-4-5-20250929");
    expect(info.key).toBe("claude-sonnet-4");
    expect(info.contextWindow).toBe(200_000);
    expect(info.vision).toBe(true);
  });

  test("match is case-insensitive", () => {
    expect(lookup("Claude-Sonnet-4-5").key).toBe("claude-sonnet-4");
  });

  test("unknown model gets safe defaults", () => {
    const info = lookup("totally-new-model");
    expect(info.contextWindow).toBe(DEFAULT_WINDOW);
    expect(info.inputPrice).toBeNull();
    expect(info.vision).toBe(false);
  });

  test("overrides win over packaged entries", () => {
    const info = lookup("deepseek-v4-flash", {
      "deepseek-v4": { window: 1_000_000, input: 0.14, output: 0.28 },
    });
    expect([info.contextWindow, info.inputPrice, info.outputPrice]).toEqual([
      1_000_000, 0.14, 0.28,
    ]);
  });

  test("an override with only prices keeps window and capabilities of the packaged entry", () => {
    const info = lookup("claude-sonnet-4-5", {
      "claude-sonnet-4": { input: 1, output: 2 },
    });
    expect(info.contextWindow).toBe(200_000);
    expect(info.maxOutput).toBe(64_000);
    expect(info.vision).toBe(true);
    expect(info.reasoning).toBe(true);
    expect([info.inputPrice, info.outputPrice]).toEqual([1, 2]);
    expect(info.cacheReadPrice).toBeNull();
    expect(info.cacheWritePrice).toBeNull();
  });

  test("an override without prices does not inherit packaged prices", () => {
    const info = lookup("claude-sonnet-4-5", { "claude-sonnet-4": { window: 300_000 } });
    expect(info.contextWindow).toBe(300_000);
    expect(info.inputPrice).toBeNull();
    expect(info.outputPrice).toBeNull();
  });

  test("an override's own capability fields win over the packaged ones", () => {
    const info = lookup("claude-sonnet-4-5", { "claude-sonnet-4": { vision: false } });
    expect(info.vision).toBe(false);
    expect(info.contextWindow).toBe(200_000);
  });

  test("a malformed override value falls back instead of throwing", () => {
    const info = lookup("x-model", { "x-model": { window: "big", input: "cheap" } });
    expect(info.contextWindow).toBe(DEFAULT_WINDOW);
    expect(info.inputPrice).toBeNull();
  });

  test("every packaged entry is well formed", () => {
    // упадёт на опечатке в models.toml при импорте
    expect(lookup("claude-opus-4").inputPrice).toBeGreaterThan(0);
  });

  test("cost counts cached input at the cache price", () => {
    const info: ModelInfo = {
      key: "m",
      contextWindow: 100_000,
      maxOutput: null,
      inputPrice: 1,
      outputPrice: 2,
      cacheReadPrice: 0.1,
      cacheWritePrice: 1.25,
      vision: false,
      reasoning: false,
      priceSource: "catalog",
    };
    const usage = {
      input: 1_000_000,
      output: 1_000_000,
      cache_read: 500_000,
      cache_write: 0,
      reasoning: 0,
    };
    expect(cost(usage, info)).toBeCloseTo(0.5 + 0.05 + 2.0, 10);
  });

  test("cost without a price is null", () => {
    expect(
      cost(
        { input: 10, output: 0, cache_read: 0, cache_write: 0, reasoning: 0 },
        lookup("totally-new"),
      ),
    ).toBeNull();
  });
});
