// POST /providers/check: поддельный OpenAI-совместимый сервер Bun.serve на 127.0.0.1:0.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { configPath } from "../src/config/config.ts";
import { setApiKey } from "../src/config/credentials.ts";
import { mergeProviders } from "../src/config/providers.ts";
import { scrub } from "../src/server/provider-check.ts";
import { cleanup, type Env, makeApp, makeEnv, type Served, serve } from "./support/server.ts";

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: тело ответа в тесте
    json(): Promise<any>;
  }
}

function fakeModelServer(opts: { tools: boolean; models: unknown[]; chatStatus?: number }) {
  const seen: string[] = [];
  const bodies: unknown[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      seen.push(`${req.method} ${url.pathname} ${req.headers.get("authorization") ?? ""}`);
      if (!url.pathname.startsWith("/v1/")) return new Response("nope", { status: 404 });
      if (url.pathname.endsWith("/models")) return Response.json({ data: opts.models });
      if (url.pathname.endsWith("/chat/completions")) {
        bodies.push(await req.json());
        if (opts.chatStatus) return new Response("boom", { status: opts.chatStatus });
        const message = opts.tools
          ? {
              role: "assistant",
              content: null,
              tool_calls: [
                { id: "c1", type: "function", function: { name: "ping", arguments: "{}" } },
              ],
            }
          : { role: "assistant", content: "pong" };
        return Response.json({ choices: [{ index: 0, message, finish_reason: "stop" }] });
      }
      return new Response("nope", { status: 404 });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/v1`,
    seen,
    bodies,
    stop: () => server.stop(true),
  };
}

let tmp: string;
let env: Env;
let s: Served;
let fake: ReturnType<typeof fakeModelServer> | null = null;

beforeEach(() => {
  ({ tmp, env } = makeEnv("проверка-"));
  s = serve(makeApp(env));
});
afterEach(async () => {
  fake?.stop();
  fake = null;
  await s.close();
  cleanup(tmp);
});

const check = (json: unknown, server: Served = s) =>
  server.fetch("/providers/check", { method: "POST", json });

function writeConfig(text: string): void {
  mkdirSync(dirname(configPath(env)), { recursive: true });
  writeFileSync(configPath(env), text);
}

describe("POST /providers/check", () => {
  test("модель с инструментами и контекстом vLLM", async () => {
    fake = fakeModelServer({ tools: true, models: [{ id: "qwen3-32b", max_model_len: 32768 }] });
    const resp = await check({ base_url: fake.url, key: "k-123", model: "qwen3-32b" });
    expect(resp.status).toBe(200);
    const text = await resp.text();
    const body = JSON.parse(text);
    expect(body).toMatchObject({
      ok: true,
      models: ["qwen3-32b"],
      tools: "yes",
      context: 32768,
      error: null,
    });
    expect(typeof body.latency_ms).toBe("number");
    // ровно models + один chat, ключ ушёл серверу и только ему
    expect(fake.seen).toEqual([
      "GET /v1/models Bearer k-123",
      "POST /v1/chat/completions Bearer k-123",
    ]);
    expect(text).not.toContain("k-123");
    // тело запроса — как в задании
    expect(fake.bodies[0]).toEqual({
      model: "qwen3-32b",
      messages: [{ role: "user", content: "Call the ping tool." }],
      tools: [
        {
          type: "function",
          function: {
            name: "ping",
            description: "Reply by calling this tool.",
            parameters: { type: "object", properties: {} },
          },
        },
      ],
      max_tokens: 16,
    });
  });

  test("модель без инструментов — tools: no; контекст из context_length", async () => {
    fake = fakeModelServer({ tools: false, models: [{ id: "m", context_length: 8192 }] });
    const body = await (await check({ base_url: fake.url, model: "m" })).json();
    expect(body).toMatchObject({ ok: true, tools: "no", context: 8192 });
    // без ключа заголовка авторизации нет
    expect(fake.seen[0]).toBe("GET /v1/models ");
  });

  test("без model в запросе — берётся первая из списка; без контекста null", async () => {
    fake = fakeModelServer({ tools: true, models: [{ id: "first" }, { id: "second" }] });
    const body = await (await check({ base_url: fake.url })).json();
    expect(body).toMatchObject({ ok: true, models: ["first", "second"], tools: "yes" });
    expect(body.context).toBeNull();
    expect((fake.bodies[0] as { model: string }).model).toBe("first");
  });

  test("пустой список и нет model — один запрос, tools unknown", async () => {
    fake = fakeModelServer({ tools: true, models: [] });
    const body = await (await check({ base_url: fake.url })).json();
    expect(body).toMatchObject({ ok: true, models: [], tools: "unknown" });
    expect(fake.seen).toHaveLength(1);
  });

  test("ошибка chat — ok остаётся true, tools unknown, текст ошибки без ключа", async () => {
    fake = fakeModelServer({ tools: true, models: [{ id: "m" }], chatStatus: 500 });
    const body = await (await check({ base_url: fake.url, key: "k-secret", model: "m" })).json();
    expect(body.ok).toBe(true);
    expect(body.tools).toBe("unknown");
    expect(body.error).toBe("chat: HTTP 500");
    expect(JSON.stringify(body)).not.toContain("k-secret");
  });

  test("сервер недоступен — ok: false и текст ошибки, код 200", async () => {
    const dead = fakeModelServer({ tools: true, models: [] });
    const url = dead.url;
    dead.stop();
    const resp = await check({ base_url: url, key: "k-secret" });
    expect(resp.status).toBe(200);
    const body = await resp.json();
    expect(body.ok).toBe(false);
    expect(body.latency_ms).toBeNull();
    expect(body.models).toEqual([]);
    expect(typeof body.error).toBe("string");
    expect(body.error.length).toBeGreaterThan(0);
    expect(JSON.stringify(body)).not.toContain("k-secret");
  });

  test("HTTP-ошибка models — ok: false", async () => {
    fake = fakeModelServer({ tools: true, models: [] });
    const body = await (await check({ base_url: fake.url.replace("/v1", "/other") })).json();
    expect(body).toMatchObject({ ok: false, error: "models: HTTP 404" });
  });

  test("сохранённый провайдер по имени — ключ из файла ключей", async () => {
    fake = fakeModelServer({ tools: true, models: [{ id: "qwen" }] });
    writeConfig(
      `[provider.custom.mine]\nbase_url = "${fake.url}"\nenv_var = "MINE_KEY"\ndefault_model = "qwen"\n`,
    );
    const { loadConfig } = await import("../src/config/config.ts");
    const registry = mergeProviders(
      loadConfig({ env, cwd: dirname(configPath(env)) }).customProviders,
    );
    setApiKey("mine", "file-key-777", { env, registry });
    const resp = await check({ provider: "mine" });
    const text = await resp.text();
    expect(JSON.parse(text)).toMatchObject({ ok: true, tools: "yes", models: ["qwen"] });
    expect(fake.seen[0]).toBe("GET /v1/models Bearer file-key-777");
    expect(text).not.toContain("file-key-777");
  });

  test("неизвестный провайдер и кривое тело", async () => {
    expect(await (await check({ provider: "nope" })).json()).toMatchObject({
      ok: false,
      error: "unknown provider: nope",
    });
    expect((await check({ base_url: "ftp://x" })).status).toBe(200);
    expect((await check({ base_url: "ftp://x" })).json()).resolves.toMatchObject({
      ok: false,
      error: "invalid base_url",
    });
    expect((await check({ base_url: "http://h", oops: 1 })).status).toBe(400);
    expect((await check({})).status).toBe(400);
  });

  test("без токена — 401", async () => {
    const resp = await s.fetch("/providers/check", {
      method: "POST",
      headers: { authorization: "Bearer wrong" },
      json: { provider: "openai" },
    });
    expect(resp.status).toBe(401);
  });

  test("режим «Без интернета»: облачный пресет по имени — отказ без запросов", async () => {
    writeConfig("[network]\noffline = true\n");
    let calls = 0;
    const app = makeApp(env, {
      providerFetch: async () => {
        calls++;
        return new Response("{}");
      },
    });
    const offline = serve(app);
    try {
      const body = await (await check({ provider: "openai" }, offline)).json();
      expect(body).toMatchObject({
        ok: false,
        error: "offline mode: openai is not on the local network",
      });
      const adhoc = await (await check({ base_url: "https://api.example.com/v1" }, offline)).json();
      expect(adhoc.ok).toBe(false);
      expect(calls).toBe(0);
    } finally {
      await offline.close();
    }
  });

  test("режим «Без интернета»: локальный сервер проверяется", async () => {
    writeConfig("[network]\noffline = true\n");
    fake = fakeModelServer({ tools: true, models: [{ id: "m" }] });
    const body = await (await check({ base_url: fake.url })).json();
    expect(body.ok).toBe(true);
  });
});

describe("scrub", () => {
  test("убирает ключ и userinfo из адресов", () => {
    const out = scrub("fail http://user:pass@host:1/v1 with k-1", "k-1");
    expect(out).toBe("fail http://host:1/v1 with ***");
  });
});
