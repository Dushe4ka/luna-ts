import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FakeProvider, SlotGate, userStateDir } from "@luna/core";
import { configPath } from "../src/config/config.ts";
import { createApp } from "../src/server/app.ts";
import { makeSessionBuild } from "../src/server/runtime.ts";
import { cleanup, type Env, makeApp, makeEnv, type Served, send, serve } from "./support/server.ts";

const realFetch = globalThis.fetch;

declare global {
  // в тестах тела ответов не типизируются: проверяются конкретные поля
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: тело ответа в тесте
    json(): Promise<any>;
  }
}

let tmp: string;
let env: Env;
let s: Served;

beforeEach(() => {
  ({ tmp, env } = makeEnv("настройки-"));
  s = serve(makeApp(env));
});
afterEach(async () => {
  await s.close();
  cleanup(tmp);
});

const get = async () => (await s.fetch("/settings")).json();
const patch = (body: unknown) =>
  s.fetch("/settings", { method: "PATCH", body: JSON.stringify(body) });
const file = () => (existsSync(configPath(env)) ? readFileSync(configPath(env), "utf8") : "");

describe("GET /settings", () => {
  test("значения по умолчанию, ключей в ответе нет", async () => {
    const body = await get();
    expect(body.offline).toBe(false);
    expect(body.access).toBe("ask");
    expect(body.max_concurrent).toBeNull();
    expect(body.max_concurrent_effective).toBe(4);
    expect(body.max_cost).toBeNull();
    // действующая папка «Личного»: конфиг → LUNA_PERSONAL_DIR → каталог состояния
    expect(body.personal_dir).toBe(join(userStateDir(env), "personal"));
    expect(body.personal_dir_source).toBe("default");
    expect(body.providers.map((p: { name: string }) => p.name)).toContain("anthropic");
    expect(JSON.stringify(body)).not.toContain("sk-");
  });

  test("ключ из файла никогда не попадает в тела GET и PATCH, только has_key", async () => {
    const secret = "sk-secret-key-123456";
    const resp = await s.fetch("/credentials", {
      method: "POST",
      json: { provider: "openai", key: secret, workdir: tmp },
    });
    expect(resp.status).toBe(200);
    const read = await s.fetch("/settings");
    const text = await read.text();
    expect(text).not.toContain(secret);
    const provider = JSON.parse(text).providers.find((p: { name: string }) => p.name === "openai");
    expect(provider.has_key).toBe(true);
    const patched = await (await patch({ offline: true })).text();
    expect(patched).not.toContain(secret);
    expect(
      JSON.parse(patched).providers.find((p: { name: string }) => p.name === "openai").has_key,
    ).toBe(true);
  });

  test("проектный .luna.toml в настройки не попадает", async () => {
    const dir = join(tmp, "проект");
    mkdirSync(dir);
    writeFileSync(join(dir, ".luna.toml"), "[network]\noffline = true\n");
    const old = process.cwd();
    process.chdir(dir);
    try {
      expect((await get()).offline).toBe(false);
    } finally {
      process.chdir(old);
    }
  });
});

describe("PATCH /settings", () => {
  test("свой сервер, выбор его, офлайн, предел запросов", async () => {
    const resp = await patch({
      custom: { name: "work", base_url: "http://10.0.0.12:8000/v1", default_model: "qwen3" },
      provider: "work",
      offline: true,
      max_concurrent: 2,
    });
    expect(resp.status).toBe(200);
    const body = await resp.json();
    expect(body.providers.find((p: { name: string }) => p.name === "work")).toMatchObject({
      kind: "custom",
      base_url: "http://10.0.0.12:8000/v1",
      default_model: "qwen3",
      has_key: false,
    });
    expect([body.provider, body.offline, body.max_concurrent_effective]).toEqual(["work", true, 2]);
    expect(body.model).toBe("qwen3");
    // записалось в файл: GET видит то же
    expect(await get()).toEqual(body);
  });

  test("access full без confirm_full — 400, файл не тронут", async () => {
    const resp = await patch({ access: "full" });
    expect(resp.status).toBe(400);
    expect((await resp.json()).error).toBe("confirm_full_required");
    expect(file()).toBe("");
    const ok = await patch({ access: "full", confirm_full: true });
    expect(ok.status).toBe(200);
    expect((await ok.json()).access).toBe("full");
  });

  test("неверный max_concurrent — 400 invalid_setting с текстом, ничего не записано", async () => {
    const resp = await patch({ offline: true, max_concurrent: 0 });
    expect(resp.status).toBe(400);
    const body = await resp.json();
    expect(body.error).toBe("invalid_setting");
    expect(body.detail).toContain("max_concurrent");
    expect(file()).toBe("");
  });

  test("имя сервера совпадает с пресетом — 400", async () => {
    const resp = await patch({ custom: { name: "openai", base_url: "http://x.local/v1" } });
    expect(resp.status).toBe(400);
    expect((await resp.json()).error).toBe("invalid_setting");
    const bad = await patch({ custom: { name: "Bad Name", base_url: "http://x.local/v1" } });
    expect(bad.status).toBe(400);
    const url = await patch({ custom: { name: "ok", base_url: "ftp://x" } });
    expect(url.status).toBe(400);
  });

  test("personal_dir только абсолютный", async () => {
    const rel = await patch({ personal_dir: "относительный/путь" });
    expect(rel.status).toBe(400);
    expect((await rel.json()).error).toBe("invalid_setting");
    const abs = await patch({ personal_dir: join(tmp, "личное") });
    expect(abs.status).toBe(200);
    expect(await abs.json()).toMatchObject({
      personal_dir: join(tmp, "личное"),
      personal_dir_source: "config",
    });
  });

  test("personal_dir_source: env — из LUNA_PERSONAL_DIR сервера, конфиг важнее", async () => {
    await s.close();
    env.LUNA_PERSONAL_DIR = join(tmp, "из-окружения");
    s = serve(makeApp(env));
    expect(await get()).toMatchObject({
      personal_dir: join(tmp, "из-окружения"),
      personal_dir_source: "env",
    });
    expect((await patch({ personal_dir: join(tmp, "своя") })).status).toBe(200);
    expect(await get()).toMatchObject({
      personal_dir: join(tmp, "своя"),
      personal_dir_source: "config",
    });
  });

  test("null возвращает значение по умолчанию (max_concurrent, max_cost)", async () => {
    await patch({ max_concurrent: 1, max_cost: 5 });
    expect((await get()).max_cost).toBe(5);
    const body = await (await patch({ max_concurrent: null, max_cost: null })).json();
    expect([body.max_concurrent, body.max_cost, body.max_concurrent_effective]).toEqual([
      null,
      null,
      4,
    ]);
    expect((await patch({ max_cost: -1 })).status).toBe(400);
  });

  test("неизвестное поле и неизвестный провайдер — 400, нечитаемое тело — bad_request", async () => {
    expect((await patch({ ofline: true })).status).toBe(400);
    expect((await patch({ provider: "нет-такого" })).status).toBe(400);
    const resp = await s.fetch("/settings", { method: "PATCH", body: "не json" });
    expect(resp.status).toBe(400);
    expect((await resp.json()).error).toBe("bad_request");
  });

  test("смена модели без смены провайдера; смена провайдера сбрасывает модель", async () => {
    expect((await (await patch({ model: "claude-x" })).json()).model).toBe("claude-x");
    const same = await (await patch({ provider: "anthropic" })).json();
    expect(same.model).toBe("claude-x");
    const other = await (await patch({ provider: "openai" })).json();
    expect(other.provider).toBe("openai");
    expect(other.model).not.toBe("claude-x");
    expect((await (await patch({ provider: "deepseek", model: "m1" })).json()).model).toBe("m1");
  });

  test("публикует settings_changed в /stream", async () => {
    const resp = await s.fetch("/stream");
    if (resp.body === null) throw new Error("нет тела потока");
    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    let seen = "";
    const readUntil = async (needle: string) => {
      while (!seen.includes(needle)) {
        const { done, value } = await reader.read();
        if (done) break;
        seen += dec.decode(value);
      }
    };
    await readUntil("snapshot");
    expect((await patch({ offline: true })).status).toBe(200);
    await readUntil("settings_changed");
    await reader.cancel();
    expect(seen).toContain("settings_changed");
  });

  test("удаление своего сервера: {custom: {name, remove: true}}", async () => {
    await patch({ custom: { name: "work", base_url: "http://h:1/v1" } });
    // выбранный сервер удалить нельзя
    await patch({ provider: "work" });
    const refused = await patch({ custom: { name: "work", remove: true } });
    expect(refused.status).toBe(400);
    const resp = await patch({ provider: "anthropic", custom: { name: "work", remove: true } });
    expect(resp.status).toBe(200);
    const body = await resp.json();
    expect(body.providers.some((p: { name: string }) => p.name === "work")).toBe(false);
    expect((await patch({ custom: { name: "work", remove: true } })).status).toBe(400);
  });

  test("has_key после POST /credentials для своего сервера", async () => {
    await patch({ custom: { name: "work", base_url: "http://h:1/v1" } });
    const find = async () =>
      (await get()).providers.find((p: { name: string }) => p.name === "work");
    expect((await find()).has_key).toBe(false);
    const resp = await s.fetch("/credentials", {
      method: "POST",
      json: { provider: "work", key: "local-key-12345", workdir: tmp },
    });
    expect(resp.status).toBe(200);
    expect((await find()).has_key).toBe(true);
    // повторная правка адреса не сбрасывает env_var, ключ остаётся доступным
    await patch({ custom: { name: "work", base_url: "http://h:2/v1" } });
    expect((await find()).has_key).toBe(true);
  });

  test("удаление своего сервера стирает его ключ: новый сервер с тем же именем ключа не получает", async () => {
    await patch({ custom: { name: "work", base_url: "http://h:1/v1" } });
    const saved = await s.fetch("/credentials", {
      method: "POST",
      json: { provider: "work", key: "local-key-12345", workdir: tmp },
    });
    expect(saved.status).toBe(200);
    expect((await patch({ custom: { name: "work", remove: true } })).status).toBe(200);
    const body = await (
      await patch({ custom: { name: "work", base_url: "http://другой:9/v1" } })
    ).json();
    const work = body.providers.find((p: { name: string }) => p.name === "work");
    expect(work.has_key).toBe(false);
    const creds = join(env.XDG_CONFIG_HOME as string, "luna", "credentials.toml");
    expect(existsSync(creds) ? readFileSync(creds, "utf8") : "").not.toContain("local-key-12345");
  });

  test("сервер, чья переменная ключа уже занята другим сервером, — 400", async () => {
    expect((await patch({ custom: { name: "a-b", base_url: "http://h:1/v1" } })).status).toBe(200);
    const resp = await patch({ custom: { name: "a_b", base_url: "http://h:2/v1" } });
    expect(resp.status).toBe(400);
    const body = await resp.json();
    expect(body.error).toBe("invalid_setting");
    expect(body.detail).toContain("LUNA_A_B_API_KEY");
    expect(body.detail).toContain("a-b");
    expect(file()).not.toContain("a_b");
    // правка того же сервера — не конфликт
    expect((await patch({ custom: { name: "a-b", base_url: "http://h:3/v1" } })).status).toBe(200);
  });

  test("свой сервер в локальной сети — в NO_PROXY окружения сервера, не процесса тестов", async () => {
    const saved = [process.env.NO_PROXY, process.env.no_proxy];
    try {
      expect(
        (await patch({ custom: { name: "lan", base_url: "http://10.1.2.3:8000/v1" } })).status,
      ).toBe(200);
      expect(env.NO_PROXY).toContain("10.1.2.3");
      expect(env.no_proxy).toContain("10.1.2.3");
      expect(process.env.NO_PROXY ?? "").not.toContain("10.1.2.3");
    } finally {
      for (const [name, v] of [
        ["NO_PROXY", saved[0]],
        ["no_proxy", saved[1]],
      ] as const) {
        if (v === undefined) delete process.env[name];
        else process.env[name] = v;
      }
    }
  });

  test("при старте серверы из конфига — в NO_PROXY окружения сервера", async () => {
    expect(
      (await patch({ custom: { name: "lan", base_url: "http://10.9.9.9:8000/v1" } })).status,
    ).toBe(200);
    await s.close();
    delete env.NO_PROXY;
    delete env.no_proxy;
    s = serve(makeApp(env));
    expect(String(env.NO_PROXY)).toContain("10.9.9.9");
  });

  test("сбой записи посередине: 500 write_failed и реальное состояние файла", async () => {
    // `provider` — не таблица: скаляры запишутся, запись своего сервера упадёт
    mkdirSync(dirname(configPath(env)), { recursive: true });
    writeFileSync(configPath(env), 'provider = "не таблица"\n');
    const resp = await patch({ offline: true, custom: { name: "w", base_url: "http://h:1/v1" } });
    expect(resp.status).toBe(500);
    const body = await resp.json();
    expect(body.error).toBe("write_failed");
    expect(body.detail).toContain("not a table");
    // клиент видит, что реально записано: offline уже включён, сервера нет
    expect(body.settings.offline).toBe(true);
    expect(body.settings.providers.some((p: { name: string }) => p.name === "w")).toBe(false);
  });
});

describe("офлайн без перезагрузки сессии", () => {
  test("после включения сети существующий чат снова предлагает поиск", async () => {
    await s.close();
    const providers = new Map<string, FakeProvider>();
    s = serve(
      makeApp(env, { providers, default: [FakeProvider.text("ок"), FakeProvider.text("ок")] }),
    );
    const wd = join(tmp, "сеть");
    mkdirSync(wd);
    expect((await patch({ offline: true })).status).toBe(200);
    const { id } = await (
      await s.fetch("/sessions", { method: "POST", json: { workdir: wd } })
    ).json();
    const tools = () =>
      providers
        .get(id)
        ?.requests.at(-1)
        ?.tools.map((t) => t.name);
    await send(s, id, wd, "до");
    expect(tools()).not.toContain("web_search");
    expect((await patch({ offline: false })).status).toBe(200);
    await send(s, id, wd, "после");
    expect(tools()).toContain("web_search");
  });
  test("web_search уже собранного агента отказывает после PATCH offline", async () => {
    await s.close();
    s = serve(
      makeApp(env, {
        default: [
          FakeProvider.text("собран"),
          FakeProvider.call("web_search", { query: "погода" }, "q1"),
          FakeProvider.text("ок"),
        ],
      }),
    );
    // сеть в тестах запрещена: если бы поиск пошёл в сеть — тест упал бы здесь
    const spy = spyOn(globalThis, "fetch").mockImplementation(((
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith(s.base)) return realFetch(input, init);
      return Promise.reject(new Error(`network in tests: ${url}`));
    }) as typeof fetch);
    const wd = join(tmp, "проект");
    mkdirSync(wd);
    try {
      const { id } = await (
        await s.fetch("/sessions", { method: "POST", body: JSON.stringify({ workdir: wd }) })
      ).json();
      await send(s, id, wd, "первый ход собирает агента");
      expect((await patch({ offline: true })).status).toBe(200);
      const { events } = await send(s, id, wd, "найди");
      const done = events.find((e) => e.event === "tool_finished");
      expect(done?.ok).toBe(false);
      expect(String(done?.detail)).toContain("offline");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("SlotGate", () => {
  test("PATCH пересчитывает размер общего SlotGate", async () => {
    const slots = new SlotGate(4);
    const app = createApp({
      token: "t",
      env,
      slots,
      trustCheck: () => true,
      build: makeSessionBuild({ env, slots }),
    });
    const served = serve(app);
    try {
      const resp = await served.fetch("/settings", {
        method: "PATCH",
        body: JSON.stringify({ max_concurrent: 1 }),
      });
      expect(resp.status).toBe(200);
      expect(slots.size).toBe(1);
      await served.fetch("/settings", {
        method: "PATCH",
        body: JSON.stringify({ max_concurrent: null }),
      });
      expect(slots.size).toBe(4);
      // свой сервер по умолчанию — 2
      await served.fetch("/settings", {
        method: "PATCH",
        body: JSON.stringify({ custom: { name: "w", base_url: "http://h:1/v1" }, provider: "w" }),
      });
      expect(slots.size).toBe(2);
    } finally {
      await served.close();
    }
  });
});

test("result проверяет адрес по политике даже при offline=false", async () => {
  const url = "https://inside.test/output";
  env.LUNA_PLUGIN_POLICY_FILE = join(tmp, "policy.json");
  writeFileSync(
    env.LUNA_PLUGIN_POLICY_FILE,
    JSON.stringify({ mode: "intranet", targets: { result: [url] } }),
  );
  const check = async (url: string) =>
    (await s.fetch("/settings/result", { method: "POST", json: { url } })).json();
  expect((await get()).offline).toBe(false);
  expect(await check(url)).toEqual({ allowed: true });
  expect(await check(`${url}2`)).toEqual({ allowed: false });
  expect(await check("https://outside.test")).toEqual({ allowed: false });
  env.LUNA_PLUGIN_MODE = "local";
  expect(await check(url)).toEqual({ allowed: false });
});

test("нагрузка автоматизаций сохраняется отдельно от лимита модели", async () => {
  const before = await get();
  expect(before.automation_capacity).toEqual({ mode: "balanced" });
  expect((await patch({ automation_capacity: { mode: "custom", limit: 0 } })).ok).toBe(false);
  expect((await patch({ automation_capacity: { mode: "custom", limit: 7 } })).ok).toBe(true);
  expect(await get()).toMatchObject({
    automation_capacity: { mode: "custom", limit: 7 },
    max_concurrent: before.max_concurrent,
  });
  expect((await patch({ automation_capacity: { mode: "eco" } })).ok).toBe(true);
  expect((await get()).automation_capacity).toEqual({ mode: "eco" });
});
