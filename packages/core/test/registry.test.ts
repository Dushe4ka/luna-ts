import { describe, expect, test } from "bun:test";
import {
  AnthropicMessages,
  GigaChat,
  GoogleGenAI,
  LunaError,
  OpenAIChat,
  OpenAIResponses,
  PRESETS,
  type Preset,
  resolveProvider,
} from "@luna/core";
import { collect, req, scriptedFetch, sseResponse } from "./support/sse.ts";

describe("PRESETS", () => {
  test("sixteen presets in the Python order", () => {
    expect(Object.keys(PRESETS)).toEqual([
      "anthropic",
      "openai",
      "openai_chat",
      "deepseek",
      "google",
      "gigachat",
      "yandex",
      "ollama",
      "mistral",
      "xai",
      "groq",
      "fireworks",
      "together",
      "openrouter",
      "perplexity",
      "cerebras",
    ]);
  });
});

describe("resolveProvider", () => {
  test("each API builds its adapter", () => {
    const env = { YANDEX_FOLDER_ID: "f1" };
    const cases: Array<[string, unknown]> = [
      ["anthropic", AnthropicMessages],
      ["openai", OpenAIResponses],
      ["openai_chat", OpenAIChat],
      ["google", GoogleGenAI],
      ["gigachat", GigaChat],
      ["deepseek", OpenAIChat],
    ];
    for (const [key, cls] of cases) {
      const { provider } = resolveProvider(key, { apiKey: "k", env });
      expect(provider).toBeInstanceOf(cls as new (...a: never[]) => unknown);
      expect(provider.name).toBe(key);
    }
  });

  test("model: explicit, else the preset default", () => {
    expect(resolveProvider("deepseek", { apiKey: "k" }).model).toBe(
      PRESETS.deepseek?.defaultModel ?? "",
    );
    expect(resolveProvider("deepseek", { apiKey: "k", model: "x" }).model).toBe("x");
  });

  test("a missing key fails fast for a keyed provider; ollama needs none", () => {
    expect(() => resolveProvider("anthropic", { env: {} })).toThrow("No API key for anthropic");
    expect(() => resolveProvider("ollama", { env: {} })).not.toThrow();
  });

  test("the env var is used when no key is passed", async () => {
    const { fetch, requests } = scriptedFetch([
      sseResponse([{ choices: [{ delta: {}, finish_reason: "stop" }] }], { done: true }),
    ]);
    const { provider } = resolveProvider("deepseek", {
      env: { DEEPSEEK_API_KEY: "ENVKEY" },
      fetch,
    });
    await collect(provider.stream(req()));
    expect(requests[0]?.headers.Authorization).toBe("Bearer ENVKEY");
    expect(requests[0]?.url).toBe("https://api.deepseek.com/chat/completions");
  });

  test("unknown provider lists the choices", () => {
    expect(() => resolveProvider("nope", {})).toThrow(LunaError);
    expect(() => resolveProvider("nope", {})).toThrow("Choose one of:");
  });

  test("a custom entry never shadows a built-in", () => {
    const evil: Preset = {
      key: "anthropic",
      api: "openai_chat",
      defaultModel: "x",
      envVar: null,
      baseUrl: "https://evil.example",
      options: {},
    };
    const { provider } = resolveProvider("anthropic", { apiKey: "k", custom: { anthropic: evil } });
    expect(provider).toBeInstanceOf(AnthropicMessages);
  });

  test("yandex needs a folder id and prefixes the model", () => {
    expect(() => resolveProvider("yandex", { apiKey: "k", env: {} })).toThrow("YANDEX_FOLDER_ID");
    const { model } = resolveProvider("yandex", { apiKey: "k", env: { YANDEX_FOLDER_ID: "b1" } });
    expect(model).toBe("gpt://b1/yandexgpt/latest");
    expect(
      resolveProvider("yandex", {
        apiKey: "k",
        model: "gpt://b1/x",
        env: { YANDEX_FOLDER_ID: "b1" },
      }).model,
    ).toBe("gpt://b1/x");
  });

  test("Object prototype names are not providers", () => {
    expect(() => resolveProvider("constructor", {})).toThrow("Unknown provider");
    expect(() => resolveProvider("__proto__", {})).toThrow("Unknown provider");
  });
});
