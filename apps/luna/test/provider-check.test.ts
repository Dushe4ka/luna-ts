// POST /providers/check: поддельный OpenAI-совместимый сервер Bun.serve на 127.0.0.1:0.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { configPath } from "../src/config/config.ts";
import { setApiKey } from "../src/config/credentials.ts";
import { mergeProviders } from "../src/config/providers.ts";
import { shutdown } from "../src/server/app.ts";
import { scrub } from "../src/server/provider-check.ts";
import { cleanup, type Env, makeApp, makeEnv, type Served, serve } from "./support/server.ts";

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: тело ответа в тесте
    json(): Promise<any>;
  }
}

function fakeModelServer(opts: {
  tools: boolean;
  models: unknown[];
  chatStatus?: number;
  /** Готовый ответ chat целиком (вместо tools). */
  chat?: unknown;
}) {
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
        if (opts.chat !== undefined) return Response.json(opts.chat);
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
  test.each([307, 308])(
    "HTTP %i не меняет получателя при проверке и загрузке моделей",
    async (status) => {
      let secondServerCalls = 0;
      const second = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch() {
          secondServerCalls++;
          return Response.json({});
        },
      });
      const first = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
          if (new URL(req.url).pathname === "/v1/models")
            return Response.json({ data: [{ id: "m" }] });
          return Response.redirect(second.url.href, status);
        },
      });
      try {
        writeConfig("[network]\noffline = true\n");
        const base_url = first.url.href;
        const models = await s.fetch("/providers/models", { method: "POST", json: { base_url } });
        expect(await models.json()).toEqual({ models: null });
        expect(await (await check({ base_url })).json()).toMatchObject({
          ok: false,
          error: `models: HTTP ${status}`,
        });
        expect(await (await check({ base_url: `${base_url}v1` })).json()).toMatchObject({
          tools: "unknown",
          error: `chat: HTTP ${status}`,
        });
        expect(secondServerCalls).toBe(0);
      } finally {
        first.stop(true);
        second.stop(true);
      }
    },
  );

  test("офлайн: свой сервер с внутренним DNS-именем проверяется по имени и сохранённому URL", async () => {
    const base = "https://llm.research.example.org:8443/v1";
    writeConfig(`[network]
offline = true
[provider.custom.lab]
base_url = "${base}"
default_model = "m"`);
    const urls: string[] = [];
    const server = serve(
      makeApp(env, {
        providerFetch: async (url) => {
          urls.push(url);
          return Response.json({ data: [{ id: "m" }] });
        },
      }),
    );
    try {
      for (const json of [{ provider: "lab" }, { base_url: base, key: "fake" }]) {
        const models = await server.fetch("/providers/models", { method: "POST", json });
        // Форма автоматически вызывает /providers/models. Только кнопка «Проверить»
        // вправе обратиться к сохранённому серверу с неизвестным DNS-именем.
        expect(await models.json()).toEqual({ models: null });
        expect(await (await check(json, server)).json()).toMatchObject({ ok: true, models: ["m"] });
      }
      for (const base_url of [base.replace("8443", "8444"), `${base}/other`]) {
        const result = await (await check({ base_url }, server)).json();
        expect(result.ok).toBe(false);
        expect(result.error).toContain("сохраните");
      }
      writeConfig(
        '[network]\noffline = true\n[provider.custom.lab]\nbase_url = "ftp://llm.example.org"',
      );
      expect(await (await check({ provider: "lab" }, server)).json()).toMatchObject({
        ok: false,
        error: "invalid base_url",
      });
      const calls = [`${base}/models`, `${base}/chat/completions`];
      expect(urls).toEqual([...calls, ...calls]);
    } finally {
      await server.close();
    }
  });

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

describe("вердикт по инструментам", () => {
  const verdict = async (chat: unknown) => {
    fake = fakeModelServer({ tools: true, models: [{ id: "m" }], chat });
    const body = await (await check({ base_url: fake.url })).json();
    fake.stop();
    fake = null;
    return body.tools;
  };
  const reply = (message: unknown, finish = "stop") => ({
    choices: [{ index: 0, message, finish_reason: finish }],
  });
  const call = (name: string) => ({
    id: "c",
    type: "function",
    function: { name, arguments: "{}" },
  });

  test("вызов с любым именем — yes", async () => {
    expect(
      await verdict(reply({ role: "assistant", content: null, tool_calls: [call("other")] })),
    ).toBe("yes");
  });
  test("устаревший function_call — yes", async () => {
    expect(
      await verdict(
        reply({
          role: "assistant",
          content: null,
          function_call: { name: "ping", arguments: "{}" },
        }),
      ),
    ).toBe("yes");
  });
  test("текст вместе с вызовом — yes", async () => {
    expect(
      await verdict(reply({ role: "assistant", content: "ok", tool_calls: [call("ping")] })),
    ).toBe("yes");
  });
  test("текст без вызовов — no", async () => {
    expect(await verdict(reply({ role: "assistant", content: "pong" }))).toBe("no");
    expect(await verdict(reply({ role: "assistant", content: "pong", tool_calls: [] }))).toBe("no");
  });
  test("пустой ответ без вызовов — unknown", async () => {
    expect(await verdict(reply({ role: "assistant", content: "" }))).toBe("unknown");
    expect(await verdict(reply({ role: "assistant", content: null }))).toBe("unknown");
  });
  test("обрыв по длине без вызовов — unknown, даже с текстом", async () => {
    expect(await verdict(reply({ role: "assistant", content: "po" }, "length"))).toBe("unknown");
  });
  test("мусор вместо ответа — unknown", async () => {
    expect(await verdict({ nothing: 1 })).toBe("unknown");
  });
});

describe("NO_PROXY и учётные данные в адресе", () => {
  let saved: [string | undefined, string | undefined];
  /**
   * Окружение процесса до теста. На Windows имена переменных без учёта регистра, и Bun не
   * всегда снимает `no_proxy` после `delete` (остаётся значение из прежних файлов тестов),
   * поэтому проверяется «не изменилось», а не «не задано».
   */
  let before: [string | undefined, string | undefined];
  const processNoProxy = (): [string | undefined, string | undefined] => [
    process.env.NO_PROXY,
    process.env.no_proxy,
  ];
  beforeEach(() => {
    saved = [process.env.NO_PROXY, process.env.no_proxy];
    delete process.env.NO_PROXY;
    delete process.env.no_proxy;
    before = processNoProxy();
  });
  afterEach(() => {
    for (const [name, v] of [
      ["NO_PROXY", saved[0]],
      ["no_proxy", saved[1]],
    ] as const) {
      if (v === undefined) delete process.env[name];
      else process.env[name] = v;
    }
  });

  test("проверка локального адреса добавляет ровно его хост — в окружение сервера", async () => {
    fake = fakeModelServer({ tools: true, models: [{ id: "m" }] });
    await check({ base_url: fake.url });
    expect(env.NO_PROXY).toBe("127.0.0.1");
    expect(env.no_proxy).toBe("127.0.0.1");
    // окружение процесса тестов не трогается: хосты не утекают в другие файлы тестов
    expect(processNoProxy()).toEqual(before);
  });

  test("проверка облачного адреса NO_PROXY не меняет", async () => {
    const calls: string[] = [];
    const server = serve(
      makeApp(env, {
        providerFetch: async (url) => {
          calls.push(url);
          return new Response("{}", { status: 500 });
        },
      }),
    );
    try {
      await check({ base_url: "https://api.example.com/v1" }, server);
      expect(calls).toHaveLength(1);
      expect(env.NO_PROXY).toBeUndefined();
      expect(processNoProxy()).toEqual(before);
    } finally {
      await server.close();
    }
  });

  test("запросы идут без user:pass@ в адресе", async () => {
    const urls: string[] = [];
    const server = serve(
      makeApp(env, {
        providerFetch: async (url) => {
          urls.push(url);
          return new Response("{}", { status: 500 });
        },
      }),
    );
    try {
      const body = await (
        await check({ base_url: "https://bob:hunter2@api.example.com/v1" }, server)
      ).json();
      expect(urls).toEqual(["https://api.example.com/v1/models"]);
      expect(JSON.stringify(body)).not.toContain("hunter2");
    } finally {
      await server.close();
    }
  });

  test("старт сервера: локальный свой сервер — в NO_PROXY, облачный — нет", async () => {
    writeConfig(
      '[provider.custom.lan]\nbase_url = "http://10.1.2.3:8000/v1"\n[provider.custom.cloud]\nbase_url = "https://models.example.com/v1"\n',
    );
    const app = makeApp(env);
    try {
      expect(env.NO_PROXY).toBe("10.1.2.3");
      expect(env.no_proxy).toBe("10.1.2.3");
      expect(processNoProxy()).toEqual(before);
    } finally {
      // приложение держит журнал в `tmp` открытым: без закрытия Windows не удалит каталог
      await shutdown(app);
    }
  });

  test("PATCH /settings: сохранение локального сервера добавляет хост, облачного — нет", async () => {
    await s.fetch("/settings", {
      method: "PATCH",
      json: { custom: { name: "lan", base_url: "http://192.168.0.5:1/v1" } },
    });
    expect(env.NO_PROXY).toBe("192.168.0.5");
    expect(processNoProxy()).toEqual(before);
    await s.fetch("/settings", {
      method: "PATCH",
      json: { custom: { name: "web", base_url: "https://x.example.com/v1" } },
    });
    expect(env.NO_PROXY).toBe("192.168.0.5");
  });
});

describe("scrub", () => {
  test("маскирует и ключ в URL-кодировке", () => {
    const key = "a b/c";
    expect(scrub(`GET /?k=${encodeURIComponent(key)} raw ${key}`, key)).toBe("GET /?k=*** raw ***");
  });

  test("убирает ключ и userinfo из адресов", () => {
    const out = scrub("fail http://user:pass@host:1/v1 with k-1", "k-1");
    expect(out).toBe("fail http://host:1/v1 with ***");
  });
});
