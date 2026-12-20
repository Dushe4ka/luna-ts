import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { LunaClient } from "@luna/client";
import { ProviderModelsRequest } from "@luna/protocol";
import { configPath } from "../src/config/config.ts";
import { buildProvider } from "../src/config/providers.ts";
import { shutdown } from "../src/server/app.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

let isolated: ReturnType<typeof makeEnv>;
let app: ReturnType<typeof makeApp>;
let client: LunaClient;
const calls: { url: string; init: RequestInit }[] = [];
beforeEach(() => {
  isolated = makeEnv();
  calls.length = 0;
  app = makeApp(isolated.env, {
    providerFetch: async (url, init) => {
      calls.push({ url, init });
      return Response.json({
        data: [{ id: "alpha" }, { id: "alpha" }, { id: "" }, { id: "reflected-secret123" }],
        models: [{ name: "models/gemini" }],
      });
    },
  });
  client = new LunaClient({
    baseUrl: "http://luna.test",
    token: "t",
    fetch: async (url, init) => app.fetch(new Request(url, init)),
  });
});
afterEach(async () => {
  await client.close();
  await shutdown(app);
  cleanup(isolated.tmp);
});

test("произвольный URL: только GET, явный ключ, без отражения и переадресаций", async () => {
  isolated.env.OPENAI_API_KEY = "saved";
  const base_url = "https://example.org/v1/";
  expect(await client.providerModels({ base_url, key: "secret123" })).toEqual(["alpha"]);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({
    url: "https://example.org/v1/models",
    init: { method: "GET", redirect: "manual", headers: { Authorization: "Bearer secret123" } },
  });
  await client.providerModels({ base_url: "https://other.test/v1" });
  expect(new Headers(calls[1]?.init.headers).has("authorization")).toBe(false);
  expect(ProviderModelsRequest.safeParse({ base_url, provider: "openai" }).success).toBe(false);
  expect(await client.providerModels({ base_url: "file:///tmp" })).toBeNull();
  expect(calls).toHaveLength(2);
});

test("нативные списки и пресеты используют введённый ключ", async () => {
  isolated.env.OPENAI_API_KEY = "saved";
  for (const [provider, header, value] of [
    ["google", "x-goog-api-key", "secret123"],
    ["anthropic", "x-api-key", "secret123"],
    ["openai_chat", "authorization", "Bearer secret123"],
    ["openai", "authorization", "Bearer secret123"],
  ] as const) {
    expect(await client.providerModels({ provider, key: "secret123" })).toEqual([
      provider === "google" ? "gemini" : "alpha",
    ]);
    const call = calls.at(-1);
    expect(call?.init.method).toBe("GET");
    expect(new Headers(call?.init.headers).get(header)).toBe(value);
  }
  expect(calls).toHaveLength(4);
});

test("Ollama: список, проверка и чат используют один OLLAMA_HOST с префиксом", async () => {
  const { env } = isolated;
  const path = configPath(env);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "[network]\noffline = true\n");
  const host = "http://192.168.1.8:11434/team-a";
  env.OLLAMA_HOST = `${host}/`;
  await client.providerModels({ provider: "ollama" });
  await client.checkProvider({ provider: "ollama", model: "local" });
  const urls = calls.map(({ url }) => url);
  const { provider, model } = buildProvider("ollama", "local", {
    env,
    fetch: async (url) => {
      urls.push(url);
      return new Response("data: [DONE]\n\n");
    },
  });
  for await (const _ of provider.stream({
    model,
    messages: [],
    system: "синтетический документ",
    tools: [],
    cache: false,
    signal: new AbortController().signal,
  })) {
    // Дочитываем ответ адаптера.
  }
  expect(urls).toEqual([
    `${host}/api/tags`,
    `${host}/v1/models`,
    `${host}/v1/chat/completions`,
    `${host}/v1/chat/completions`,
  ]);
});

test("офлайн блокирует облако и внешний OLLAMA_HOST, пропускает LAN", async () => {
  const path = configPath(isolated.env);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "[network]\noffline = true\n");
  isolated.env.OLLAMA_HOST = "https://external.test";
  expect((await client.checkProvider({ provider: "ollama" })).ok).toBe(false);
  expect(() => buildProvider("ollama", null, { env: isolated.env })).toThrow("OLLAMA_HOST");
  for (const provider of ["openai", "google", "anthropic", "ollama"]) {
    expect(await client.providerModels({ provider, key: "secret123" })).toBeNull();
  }
  expect(await client.providerModels({ base_url: "https://cloud.test/v1" })).toBeNull();
  expect(calls).toHaveLength(0);
  expect(
    await client.providerModels({ base_url: "http://192.168.1.10/v1", key: "secret123" }),
  ).toEqual(["alpha"]);
  expect(calls).toHaveLength(1);
});

test("только явная проверка делает пробный POST с новым ключом", async () => {
  isolated.env.OPENAI_API_KEY = "saved";
  const result = await client.checkProvider({
    provider: "openai_chat",
    key: "secret123",
    model: "alpha",
  });
  expect(result.models).toEqual(["alpha"]);
  expect(calls.map((call) => call.init.method)).toEqual(["GET", "POST"]);
  expect(calls[1]?.url).toEndWith("/chat/completions");
  expect(new Headers(calls[1]?.init.headers).get("authorization")).toBe("Bearer secret123");
});
