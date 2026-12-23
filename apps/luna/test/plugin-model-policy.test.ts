import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  EventLog,
  type FetchLike,
  type Provider,
  RateGate,
  runArgv,
  Session,
  toAbsPath,
} from "@luna/core";
import { buildAgent } from "../src/agent.ts";
import { configPath, defaultConfig } from "../src/config/config.ts";
import { listModels } from "../src/config/model-discovery.ts";
import { buildProvider, mergeProviders, type ProviderSpec } from "../src/config/providers.ts";
import { rolesFromConfig } from "../src/config/roles.ts";
import { backgroundFastTarget } from "../src/extensions/autoprofiles.ts";
import * as pi from "../src/extensions/pi-pack.ts";
import { resolvePluginPolicy } from "../src/plugins/policy.ts";
import { builtins } from "../src/profiles/presets.ts";
import { resolveProfile } from "../src/profiles/resolve.ts";
import { shutdown } from "../src/server/app.ts";
import { makeApp, makeEnv } from "./support/server.ts";

const root = mkdtempSync(join(tmpdir(), "model-policy-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const base = "https://inside.test:8443/proxy/v1";
const file = join(root, "policy.json");
writeFileSync(
  file,
  JSON.stringify({
    mode: "intranet",
    targets: { model: [base, "https://gigachat.devices.sberbank.ru/api/v1"] },
  }),
);
const open = { HOME: root, XDG_CONFIG_HOME: root, LUNA_DB: join(root, "db") };
const env = { ...open, LUNA_PLUGIN_POLICY_FILE: file };
const own: ProviderSpec = {
  key: "office",
  api: "openai_chat",
  defaultModel: "demo",
  baseUrl: base,
  envVar: null,
  options: {},
  project: false,
};
const other = { ...own, key: "other", baseUrl: "https://outside.test/v1" };
const registry = mergeProviders({ office: own, other });
async function run(p: Provider) {
  const events = [];
  for await (const e of p.stream({
    model: "demo",
    system: "",
    messages: [],
    tools: [],
    cache: false,
    signal: new AbortController().signal,
  }))
    events.push(e);
  return events;
}

test("закрытая поставка: свой сервер до и после сохранения без правил для плагинов", async () => {
  const { tmp, env } = makeEnv();
  const entered = "http://model.corp:8080/v1";
  mkdirSync(dirname(configPath(env)), { recursive: true });
  writeFileSync(
    configPath(env),
    `[network]
offline=true
[provider.custom.office]
base_url="${base}"`,
  );
  const requests: string[] = [];
  const app = makeApp(env, {
    providerFetch: async (url, init) => {
      requests.push(url);
      expect(init).toMatchObject({ redirect: "manual", proxy: false });
      return url.endsWith("/models")
        ? Response.json({ data: [{ id: "demo" }] })
        : Response.json({ choices: [{ message: { content: "pong" } }] });
    },
  });
  const post = async (path: string, body: Record<string, string>) =>
    (
      await app.request(`/providers/${path}`, {
        method: "POST",
        headers: { authorization: "Bearer t", "content-type": "application/json" },
        body: JSON.stringify(body),
      })
    ).json();
  const edition = spyOn(pi, "piEdition").mockReturnValue("closed");
  const closed = spyOn(pi, "closedEdition").mockReturnValue(true);
  try {
    const policy = resolvePluginPolicy({ env, offline: true });
    expect(policy.mode).toBe("local");
    for (const query of [{ base_url: entered, key: "fixture" }, { provider: "office" }] as const) {
      expect(await post("models", query)).toEqual({ models: ["demo"] });
      expect(await post("check", query)).toMatchObject({ ok: true });
    }
    expect(requests).toEqual(
      [entered, base].flatMap((b) => [`${b}/models`, `${b}/models`, `${b}/chat/completions`]),
    );
    const config = {
      ...defaultConfig(tmp),
      offline: true,
      provider: "office",
      model: "demo",
      customProviders: { office: own },
    };
    const profile = builtins()[0];
    if (!profile) throw Error();
    expect(resolveProfile(profile, { env, root: tmp, config }).card.blocked).toEqual([]);
    const calls: string[] = [];
    const { provider } = buildProvider("office", null, {
      env,
      registry,
      policy,
      fetch: async (url, init) => {
        calls.push(url);
        expect(init).toMatchObject({ redirect: "manual", proxy: false });
        return new Response("data: [DONE]\n\n");
      },
    });
    await run(provider);
    expect(calls).toEqual([`${base}/chat/completions`]);
    expect(() => buildProvider("openai", null, { env, policy })).toThrow(/администратор/);
    expect(() =>
      buildProvider("office", null, {
        env,
        policy,
        registry: { office: { ...own, project: true } },
      }),
    ).toThrow(/администратор/);
    env.LUNA_PLUGIN_MODE = "local";
    await expect(run(provider)).rejects.toThrow(/администратор/);
    delete env.LUNA_PLUGIN_MODE;
    env.LUNA_PLUGIN_POLICY_FILE = join(tmp, "missing.json");
    expect(await post("check", { base_url: entered })).toMatchObject({ ok: false });
    expect(await post("models", { provider: "office" })).toEqual({ models: null });
    expect(requests).toHaveLength(6);
  } finally {
    edition.mockRestore();
    closed.mockRestore();
    await shutdown(app);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("intranet проверяет базовый URL до ключа и fetch, включая роль и Ollama", () => {
  const opts = { env, registry };
  for (const url of [other.baseUrl, `${base}2`, base.replace(":8443", "")]) {
    expect(() =>
      buildProvider("office", null, { env, registry: { office: { ...own, baseUrl: url } } }),
    ).toThrow(/администратор/);
  }
  expect(() => buildProvider("openai", null, opts)).toThrow(/администратор/);
  expect(() =>
    buildProvider("ollama", null, { env: { ...env, OLLAMA_HOST: "https://outside.test" } }),
  ).toThrow(/администратор/);
  expect(() =>
    rolesFromConfig({ roles: { strong: "other:demo" }, fastModel: null }, registry, env),
  ).toThrow(/администратор/);
  expect(() => buildProvider("gigachat", null, opts)).toThrow(/администратор/);
});

test("разрешённый поток отвечает, 307 не меняет origin", async () => {
  const calls: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push(url);
    expect(init.redirect).toBe("manual");
    return calls.length === 1
      ? new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n')
      : Response.redirect("https://outside.test/", 307);
  };
  const { provider } = buildProvider("office", null, { env, registry, fetch });
  expect(await run(provider)).toContainEqual({ type: "text_delta", text: "ok" });
  await expect(run(provider)).rejects.toThrow(/redirect blocked/);
  expect(calls).toEqual(Array(2).fill(`${base}/chat/completions`));
});

test("discovery не обращается к чужому адресу, локальный режим сужает intranet", async () => {
  const calls: string[] = [];
  const fetch: FetchLike = async (url) => {
    calls.push(url);
    return Response.json({ data: [{ id: "demo" }] });
  };
  const opts = { env, fetch, apiKey: null };
  expect(await listModels("other", other, opts)).toBeNull();
  expect(await listModels("office", own, opts)).toEqual(["demo"]);
  expect(calls).toEqual([`${base}/models`]);
});
test("local, повреждённая политика и общая поставка", () => {
  for (const restricted of [
    { ...env, LUNA_PLUGIN_MODE: "local" },
    { ...open, LUNA_PLUGIN_MODE: "intranet" },
    { ...open, LUNA_PLUGIN_POLICY_FILE: "relative" },
  ]) {
    expect(() => buildProvider("office", null, { env: restricted, registry })).toThrow(
      /администратор/,
    );
    expect(() => buildProvider("ollama", null, { env: restricted })).not.toThrow();
  }
  expect(() => buildProvider("other", null, { env: open, registry })).not.toThrow();
});

test("профиль предупреждает о запрещённом адресе роли до хода", () => {
  const record = builtins()[0];
  if (!record) throw Error();
  const config = {
    ...defaultConfig(root),
    provider: "office",
    customProviders: { office: own, other },
    roles: { strong: "other:demo" },
  };
  expect(resolveProfile(record, { env, root, config }).card.blocked.join()).toContain("other");
});

test("отзыв разрешения после сборки останавливает запрос до транспорта", async () => {
  const path = join(root, "change.json");
  writeFileSync(path, JSON.stringify({ mode: "intranet", targets: { model: [base] } }));
  const calls: string[] = [];
  const { provider } = buildProvider("office", null, {
    env: { ...env, LUNA_PLUGIN_POLICY_FILE: path },
    registry,
    fetch: async (url) => {
      calls.push(url);
      return new Response("data: [DONE]\n\n");
    },
  });
  writeFileSync(path, "{");
  await expect(run(provider)).rejects.toThrow(/администратор/);
  expect(calls).toEqual([]);
});
test("агент выполняет ход с разрешённой внутренней моделью", async () => {
  const log = new EventLog(":memory:");
  const transport = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(
      'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    ),
  );
  try {
    const bundle = await buildAgent(
      {
        ...defaultConfig(root),
        provider: "office",
        model: "demo",
        customProviders: { office: own },
      },
      { env, journal: null },
    );
    try {
      for await (const event of bundle.agent.run(Session.create(log, toAbsPath(root)), {
        text: "demo",
      })) {
        if (event.type === "error") throw Error(JSON.stringify(event));
      }
      expect(transport.mock.calls.map((c) => c[0])).toEqual([`${base}/chat/completions`]);
    } finally {
      await bundle.close();
    }
  } finally {
    transport.mockRestore();
    log.close();
  }
});

test("/providers/check сверяет адрес до ключа, NO_PROXY и обеих отправок", async () => {
  const { tmp, env: serverEnv } = makeEnv();
  const path = join(tmp, "policy.json");
  serverEnv.LUNA_PLUGIN_POLICY_FILE = path;
  writeFileSync(path, JSON.stringify({ mode: "intranet", targets: { model: [base] } }));
  mkdirSync(dirname(configPath(serverEnv)), { recursive: true });
  writeFileSync(
    configPath(serverEnv),
    `[provider.custom.other]
base_url = "${other.baseUrl}"
env_var = "TEST_MODEL_SECRET"
[provider.custom.office]
base_url = "${base}"`,
  );
  let reads = 0;
  Object.defineProperty(serverEnv, "TEST_MODEL_SECRET", {
    get() {
      reads++;
      return "synthetic";
    },
  });
  const calls: string[] = [];
  let revoke = false;
  const app = makeApp(serverEnv, {
    providerFetch: async (url, init) => {
      calls.push(url);
      expect(init.redirect).toBe("manual");
      expect(init).toMatchObject({ proxy: false });
      if (revoke) writeFileSync(path, "{");
      return url.endsWith("/models")
        ? Response.json({ data: [{ id: "demo" }] })
        : Response.json({ choices: [{ message: { content: "pong" } }] });
    },
  });
  const check = async (body: Record<string, string>) => {
    const response = await app.request("/providers/check", {
      method: "POST",
      headers: { authorization: "Bearer t", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  try {
    for (const query of [
      { provider: "other" },
      { base_url: base.replace("8443", "8444") },
      { base_url: `${base}/alt` },
      { base_url: "https://blocked.local/v1" },
      { base_url: base.replace("https://", "https://user:fake@") },
    ] as const) {
      expect(await check(query)).toMatchObject({
        ok: false,
        error: expect.stringContaining("администратор"),
      });
    }
    expect(reads).toBe(0);
    expect(serverEnv.NO_PROXY).toBeUndefined();
    expect(calls).toEqual([]);
    expect(await check({ provider: "office" })).toMatchObject({ ok: true, tools: "no" });
    expect(calls).toEqual([`${base}/models`, `${base}/chat/completions`]);
    revoke = true;
    expect(await check({ base_url: base })).toMatchObject({
      ok: false,
      error: expect.stringContaining("администратор"),
    });
    expect(calls).toEqual([`${base}/models`, `${base}/chat/completions`, `${base}/models`]);
  } finally {
    await shutdown(app);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("/providers/check сохраняет доступ к своему серверу в обычном offline, политика сужает его", async () => {
  const { tmp, env: serverEnv } = makeEnv();
  mkdirSync(dirname(configPath(serverEnv)), { recursive: true });
  writeFileSync(
    configPath(serverEnv),
    `[network]
offline=true
[provider.custom.office]
base_url="${base}"`,
  );
  const calls: string[] = [];
  const app = makeApp(serverEnv, {
    providerFetch: async (url) => {
      calls.push(url);
      return Response.redirect("https://outside.test", 307);
    },
  });
  const check = async () =>
    (
      await app.request("/providers/check", {
        method: "POST",
        headers: { authorization: "Bearer t", "content-type": "application/json" },
        body: JSON.stringify({ provider: "office" }),
      })
    ).json();
  try {
    expect(await check()).toMatchObject({ ok: false, error: "models: HTTP 307" });
    serverEnv.LUNA_PLUGIN_POLICY_FILE = file;
    expect(await check()).toMatchObject({
      ok: false,
      error: expect.stringContaining("администратор"),
    });
    expect(calls).toEqual([`${base}/models`]);
  } finally {
    await shutdown(app);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("офлайн-анализ fast проверяет политику до DNS, обычный режим сохраняет локальный DNS", async () => {
  const dns = spyOn(Bun.dns, "lookup").mockResolvedValue([]);
  const config = {
    ...defaultConfig(root),
    offline: true,
    provider: "ollama",
    fastModel: "office:demo",
    customProviders: { office: own },
  };
  const gate = new RateGate(null);
  try {
    for (const restricted of [
      env,
      { ...open, LUNA_PLUGIN_MODE: "local" },
      { ...open, LUNA_PLUGIN_POLICY_FILE: "relative" },
    ]) {
      expect(await backgroundFastTarget(config, restricted, gate, {})).toBeNull();
    }
    expect(dns).not.toHaveBeenCalled();
    expect(
      await backgroundFastTarget({ ...config, fastModel: null }, env, gate, {}),
    ).not.toBeNull();
    expect(dns).not.toHaveBeenCalled();
    dns.mockResolvedValue([{ family: 4, address: "10.0.0.1", ttl: 0 }]);
    expect(await backgroundFastTarget(config, open, gate, {})).not.toBeNull();
    expect(dns).toHaveBeenCalledTimes(1);
  } finally {
    dns.mockRestore();
  }
});

test("intranet отключает прокси для основной модели, роли и discovery, общая поставка сохраняет настройки", async () => {
  const transport = spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected fetch"));
  for (let i = 0; i < 2; i++) {
    transport
      .mockResolvedValueOnce(new Response("data: [DONE]\n\n"))
      .mockResolvedValueOnce(new Response("data: [DONE]\n\n"))
      .mockResolvedValueOnce(Response.json({ data: [{ id: "demo" }] }));
  }
  try {
    for (const settings of [env, open]) {
      const main = buildProvider("office", null, { registry, env: settings });
      const roles = rolesFromConfig(
        { roles: { fast: "office:small" }, fastModel: null },
        registry,
        settings,
      );
      const fast = roles.get("fast", main.provider, main.model);
      await run(main.provider);
      await run(fast.provider);
      expect(await listModels("office", own, { env: settings, apiKey: null })).toEqual(["demo"]);
    }
    expect(
      transport.mock.calls.map(([, init]) => (init && "proxy" in init ? init.proxy : undefined)),
    ).toEqual([false, false, false, undefined, undefined, undefined]);
  } finally {
    transport.mockRestore();
  }
});

test("HTTP_PROXY получает только контрольные запросы до и после пяти прямых запросов к модели", async () => {
  const intercepted: string[] = [];
  const direct: string[] = [];
  function stub(log: string[]) {
    return Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        log.push(path);
        if (path.endsWith("/chat/completions")) return new Response("data: [DONE]\n\n");
        return Response.json({ data: [{ id: "demo" }] });
      },
    });
  }
  const proxy = stub(intercepted);
  const model = stub(direct);
  try {
    // Изолируем переменные прокси от других тестов. Оба адреса только на loopback.
    const source = (module: string) => JSON.stringify(join(import.meta.dir, "../src", module));
    const script = `
 import {buildProvider,mergeProviders} from ${source("config/providers.ts")};
 import {rolesFromConfig} from ${source("config/roles.ts")};
 import {listModels} from ${source("config/model-discovery.ts")};
 import {checkServer} from ${source("server/provider-check.ts")};
 const env={...process.env};
 const base="http://127.0.0.1:${model.port}/v1";
 await fetch(base+"/control");
 const spec={key:"office",api:"openai_chat",defaultModel:"demo",baseUrl:base,envVar:null,options:{},project:false};
 const registry=mergeProviders({office:spec});
 const main=buildProvider("office",null,{env,registry});
 const roles=rolesFromConfig({roles:{fast:"office:small"}},registry,env);
 for(const target of [main,roles.get("fast",main.provider,main.model)]){
 for await(const event of target.provider.stream({model:target.model,system:"",messages:[],tools:[],cache:false,signal:AbortSignal.timeout(3000)})){}
 }
 await listModels("office",spec,{env,apiKey:null});
 await checkServer({base,key:null,model:"demo",label:"office"},{env,offline:false,fetch});
 await fetch(base+"/after");
 `;
    const url = `http://127.0.0.1:${proxy.port}`;
    const result = await runArgv([process.execPath, "-e", script], {
      cwd: toAbsPath(root),
      timeoutMs: 10000,
      env: { ...env, PATH: process.env.PATH, HTTP_PROXY: url, http_proxy: url },
    });
    expect(result.exitCode, result.output).toBe(0);
    expect(intercepted).toEqual(["/v1/control", "/v1/after"]);
    expect(direct).toEqual([
      "/v1/chat/completions",
      "/v1/chat/completions",
      "/v1/models",
      "/v1/models",
      "/v1/chat/completions",
    ]);
  } finally {
    await proxy.stop(true);
    await model.stop(true);
  }
}, 15000);
