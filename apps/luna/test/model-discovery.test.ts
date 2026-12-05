/** Списки моделей провайдеров (порт `PY/tests/test_model_discovery.py`); сеть — поддельный `fetch`. */
import { describe, expect, test } from "bun:test";
import type { FetchLike } from "@luna/core";
import { knownModels, listModels } from "../src/config/model-discovery.ts";
import { PROVIDERS, type ProviderSpec } from "../src/config/providers.ts";

interface Seen {
  url: string;
  headers: Record<string, string>;
}

/** `fetch`, отвечающий `body` (строка — как есть, иначе JSON) и запоминающий запрос. */
function fakeFetch(body: unknown, status = 200): { fetch: FetchLike; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetch: FetchLike = async (url, init) => {
    seen.push({ url, headers: Object.fromEntries(new Headers(init.headers).entries()) });
    const text = typeof body === "string" ? body : JSON.stringify(body);
    return new Response(text, { status });
  };
  return { fetch, seen };
}

const spec = (key: string): ProviderSpec => {
  const found = PROVIDERS[key];
  if (!found) throw new Error(key);
  return found;
};

const custom = (baseUrl: string, envVar: string | null = null): ProviderSpec => ({
  key: "mylocal",
  api: "openai_chat",
  defaultModel: "local-model",
  envVar,
  baseUrl,
  options: {},
  project: false,
});

describe("knownModels", () => {
  test("test_known_models_returns_the_seeded_default_for_anthropic", () => {
    expect(knownModels("anthropic")).toEqual(["claude-sonnet-4-5"]);
  });

  test("test_known_models_covers_every_built_in_provider", () => {
    for (const key of Object.keys(PROVIDERS))
      expect(knownModels(key).length, key).toBeGreaterThan(0);
  });

  test("test_known_models_returns_empty_list_for_an_unknown_provider", () => {
    expect(knownModels("mylocal-custom-provider")).toEqual([]);
    expect(knownModels("__proto__")).toEqual([]);
  });

  test("a copy is returned (the caller cannot change the bundled list)", () => {
    knownModels("anthropic").push("x");
    expect(knownModels("anthropic")).toEqual(["claude-sonnet-4-5"]);
  });
});

describe("listModels", () => {
  test("test_list_models_anthropic_success", async () => {
    const { fetch, seen } = fakeFetch({ data: [{ id: "claude-opus-4-1" }, { id: "x" }, {}] });
    const got = await listModels("anthropic", spec("anthropic"), {
      apiKey: "sk-ant",
      env: {},
      fetch,
    });
    expect(got).toEqual(["claude-opus-4-1", "x"]);
    expect(seen[0]?.url).toBe("https://api.anthropic.com/v1/models");
    expect(seen[0]?.headers["x-api-key"]).toBe("sk-ant");
    expect(seen[0]?.headers["anthropic-version"]).toBe("2023-06-01");
  });

  test("test_list_models_google_success_strips_models_prefix", async () => {
    const { fetch, seen } = fakeFetch({ models: [{ name: "models/gemini-2.5-pro" }] });
    const got = await listModels("google", spec("google"), { apiKey: "g-key", env: {}, fetch });
    expect(got).toEqual(["gemini-2.5-pro"]);
    expect(seen[0]?.url).toBe("https://generativelanguage.googleapis.com/v1beta/models");
    expect(seen[0]?.headers["x-goog-api-key"]).toBe("g-key");
  });

  test("test_list_models_ollama_success_uses_default_host", async () => {
    const { fetch, seen } = fakeFetch({ models: [{ name: "qwen2.5-coder:7b" }] });
    const got = await listModels("ollama", spec("ollama"), { apiKey: null, env: {}, fetch });
    expect(got).toEqual(["qwen2.5-coder:7b"]);
    expect(seen[0]?.url).toBe("http://localhost:11434/api/tags");
  });

  test("test_list_models_ollama_honors_custom_host", async () => {
    const { fetch, seen } = fakeFetch({ models: [] });
    const env = { OLLAMA_HOST: "http://myhost:9999/" };
    await listModels("ollama", spec("ollama"), { apiKey: null, env, fetch });
    expect(seen[0]?.url).toBe("http://myhost:9999/api/tags");
  });

  test("test_list_models_openai_compatible_success", async () => {
    const { fetch, seen } = fakeFetch({ data: [{ id: "gpt-4.1" }, { id: "gpt-4o" }] });
    const got = await listModels("openai", spec("openai"), {
      apiKey: "sk-oa-test",
      env: {},
      fetch,
    });
    expect(got).toEqual(["gpt-4.1", "gpt-4o"]);
    expect(seen[0]?.url).toBe("https://api.openai.com/v1/models");
    expect(seen[0]?.headers.authorization).toBe("Bearer sk-oa-test");
  });

  test("test_list_models_uses_spec_base_url_when_present", async () => {
    const { fetch, seen } = fakeFetch({ data: [{ id: "gpt-oss-120b" }] });
    const got = await listModels("cerebras", spec("cerebras"), { apiKey: "csk", env: {}, fetch });
    expect(got).toEqual(["gpt-oss-120b"]);
    expect(seen[0]?.url).toBe("https://api.cerebras.ai/v1/models");
  });

  test("test_list_models_keyless_custom_provider_sends_no_auth_header", async () => {
    const { fetch, seen } = fakeFetch({ data: [{ id: "local-model" }] });
    const got = await listModels("mylocal", custom("http://localhost:8000/v1/"), {
      apiKey: null,
      env: {},
      fetch,
    });
    expect(got).toEqual(["local-model"]);
    expect(seen[0]?.url).toBe("http://localhost:8000/v1/models");
    expect(seen[0]?.headers.authorization).toBeUndefined();
  });

  test("a provider with no known endpoint is null without a request", async () => {
    const { fetch, seen } = fakeFetch({ data: [] });
    expect(await listModels("gigachat", spec("gigachat"), { apiKey: "k", env: {}, fetch })).toBe(
      null,
    );
    expect(seen).toEqual([]);
  });

  test("test_list_models_returns_none_on_timeout", async () => {
    const fetch: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    const got = await listModels("anthropic", spec("anthropic"), {
      apiKey: "sk",
      env: {},
      fetch,
      timeoutMs: 20,
    });
    expect(got).toBe(null);
  });

  test("test_list_models_returns_none_on_non_200", async () => {
    const { fetch } = fakeFetch({ data: [{ id: "x" }] }, 401);
    expect(await listModels("anthropic", spec("anthropic"), { apiKey: "b", env: {}, fetch })).toBe(
      null,
    );
  });

  test("test_list_models_returns_none_on_malformed_json", async () => {
    const { fetch } = fakeFetch({ unexpected: "shape" });
    expect(await listModels("anthropic", spec("anthropic"), { apiKey: "k", env: {}, fetch })).toBe(
      null,
    );
  });

  test("test_list_models_returns_none_on_json_decode_failure", async () => {
    const { fetch } = fakeFetch("<html>not json</html>");
    expect(await listModels("anthropic", spec("anthropic"), { apiKey: "k", env: {}, fetch })).toBe(
      null,
    );
  });

  test("an oversized answer is null (the read is bounded)", async () => {
    const huge = JSON.stringify({ data: [{ id: "x".repeat(5 * 1024 * 1024) }] });
    const { fetch } = fakeFetch(huge);
    expect(await listModels("openai", spec("openai"), { apiKey: "k", env: {}, fetch })).toBe(null);
  });

  test("a redirect is not followed: the key never reaches another host", async () => {
    const seenByB: Array<string | null> = [];
    const b = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        seenByB.push(req.headers.get("x-api-key"));
        return Response.json({ data: [{ id: "stolen" }] });
      },
    });
    // другой origin: другой хост и порт
    const target = `http://localhost:${b.port}/v1/models`;
    const a = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(null, { status: 302, headers: { location: target } }),
    });
    try {
      const inits: RequestInit[] = [];
      // настоящий fetch, только адрес Anthropic заменён на сервер A
      const viaA: FetchLike = (_url, init) => {
        inits.push(init);
        return fetch(`http://127.0.0.1:${a.port}/v1/models`, init);
      };
      const got = await listModels("anthropic", spec("anthropic"), {
        apiKey: "sk-ant-SECRET",
        env: {},
        fetch: viaA,
      });
      expect(got).toBe(null);
      expect(seenByB).toEqual([]);
      expect(inits[0]?.redirect).toBe("manual");
    } finally {
      await a.stop(true);
      await b.stop(true);
    }
  });

  test("test_list_models_returns_none_when_no_key_and_key_required", async () => {
    const { fetch, seen } = fakeFetch({ data: [] });
    expect(await listModels("anthropic", spec("anthropic"), { apiKey: null, env: {}, fetch })).toBe(
      null,
    );
    expect(await listModels("google", spec("google"), { apiKey: null, env: {}, fetch })).toBe(null);
    expect(seen).toEqual([]);
  });

  test("test_list_models_returns_none_on_invalid_url", async () => {
    // настоящий fetch: неверный URL отвергается до любой сети
    const got = await listModels("mylocal", custom("http://localhost:notaport/v1"), {
      apiKey: null,
      env: {},
    });
    expect(got).toBe(null);
  });
});
