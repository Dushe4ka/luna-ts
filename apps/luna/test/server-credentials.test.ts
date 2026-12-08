/** `POST /credentials`: ключ сохраняется в обход команд (никогда текстом команды). */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { credentialsPath, getApiKey, loadCredentials } from "../src/config/credentials.ts";
import { cleanup, type Env, makeApp, makeEnv, type Served, serve, turn } from "./support/server.ts";

const SECRET = "sk-ant-TOPSECRET-4242";

let tmp: string;
let env: Env;
let wd: string;
let served: Served | null = null;

beforeEach(() => {
  ({ tmp, env } = makeEnv("ключи-"));
  wd = join(tmp, "проект");
  mkdirSync(wd);
});
afterEach(async () => {
  await served?.close();
  served = null;
  cleanup(tmp);
});

const start = (trustCheck: ((w: string) => boolean) | null = () => true) => {
  const app = makeApp(env, { trustCheck });
  served = serve(app);
  return { app, s: served };
};

const set = (
  s: Served,
  opts: { provider?: string; key?: string; headers?: Record<string, string> } = {},
) =>
  s.fetch("/credentials", {
    method: "POST",
    json: { workdir: wd, provider: opts.provider ?? "anthropic", key: opts.key ?? SECRET },
    ...(opts.headers ? { headers: opts.headers } : {}),
  });

describe("POST /credentials", () => {
  test("requires the bearer token", async () => {
    const { s } = start();
    const resp = await fetch(`${s.base}/credentials`, {
      method: "POST",
      body: JSON.stringify({ workdir: wd, provider: "anthropic", key: SECRET }),
    });
    expect(resp.status).toBe(401);
    expect(existsSync(credentialsPath(env))).toBe(false);
  });

  test.skipIf(process.platform === "win32")("stores the key 0600, stripped", async () => {
    const { s } = start();
    const resp = await set(s, { key: `  ${SECRET}\n` });
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ ok: true, provider: "anthropic" });
    expect(getApiKey("anthropic", env)).toBe(SECRET);
    expect(statSync(credentialsPath(env)).mode & 0o777).toBe(0o600);
    expect(Object.values(process.env)).not.toContain(SECRET);
  });

  const BAD: Array<[unknown, unknown, string]> = [
    ["nope", SECRET, "unknown_provider"],
    ["ollama", SECRET, "key_not_needed"],
    ["anthropic", "   ", "empty_key"],
    ["anthropic", "sk-a\nb", "bad_key"],
    ["anthropic", "sk a", "bad_key"],
    ["anthropic", "sk-\ud800", "bad_key"],
    ["anthropic", null, "bad_request"],
    [null, SECRET, "bad_request"],
  ];
  for (const [provider, key, code] of BAD) {
    test(`rejects bad input with 4xx: ${code} (${JSON.stringify(provider)})`, async () => {
      const { s } = start();
      // JSON.stringify пишет одиночный суррогат как \ud800, как любой JSON-клиент
      const resp = await s.fetch("/credentials", {
        method: "POST",
        body: JSON.stringify({ workdir: wd, provider, key }),
      });
      expect(resp.status).toBe(400);
      const text = await resp.text();
      expect(JSON.parse(text)).toEqual({ error: code });
      expect(text).not.toContain(SECRET);
      expect(existsSync(credentialsPath(env))).toBe(false);
    });
  }

  test("a malformed body is 400", async () => {
    const { s } = start();
    const resp = await s.fetch("/credentials", { method: "POST", body: `{not json ${SECRET}` });
    expect(resp.status).toBe(400);
    expect(await resp.text()).not.toContain(SECRET);
  });

  test("an untrusted workdir is refused", async () => {
    const { s } = start(() => false);
    expect((await set(s)).status).toBe(403);
    expect(existsSync(credentialsPath(env))).toBe(false);
  });

  test("without workdir the key is saved even with trust checking on (user registry)", async () => {
    // клиент без проекта (чистая установка десктопа): доверие не нужно — проектный конфиг
    // не читается вовсе
    const { s } = start(() => false);
    const resp = await s.fetch("/credentials", {
      method: "POST",
      json: { provider: "anthropic", key: SECRET },
    });
    expect(resp.status).toBe(200);
    const text = await resp.text();
    expect(JSON.parse(text)).toEqual({ ok: true, provider: "anthropic" });
    expect(text).not.toContain(SECRET);
    expect(getApiKey("anthropic", env)).toBe(SECRET);
  });

  test("without workdir a custom provider from a user config is known", async () => {
    mkdirSync(join(env.XDG_CONFIG_HOME as string, "luna"), { recursive: true });
    writeFileSync(
      join(env.XDG_CONFIG_HOME as string, "luna", "config.toml"),
      '[provider.custom.work]\nenv_var = "LUNA_WORK_API_KEY"\nbase_url = "http://10.0.0.1:1/v1"\n',
    );
    const { s } = start(() => false);
    const resp = await s.fetch("/credentials", {
      method: "POST",
      json: { provider: "work", key: SECRET },
    });
    expect(resp.status).toBe(200);
    expect(getApiKey("work", env)).toBe(SECRET);
  });

  test("without workdir a provider defined only in a project config is unknown", async () => {
    writeFileSync(
      join(wd, ".luna.toml"),
      '[provider.custom.mylocal]\nenv_var = "MYLOCAL_API_KEY"\nbase_url = "http://localhost:1/v1"\n',
    );
    const old = process.cwd();
    process.chdir(wd);
    try {
      const { s } = start(() => true);
      const resp = await s.fetch("/credentials", {
        method: "POST",
        json: { provider: "mylocal", key: SECRET },
      });
      expect(resp.status).toBe(400);
      const text = await resp.text();
      expect(JSON.parse(text)).toEqual({ error: "unknown_provider" });
      expect(text).not.toContain(SECRET);
      expect(existsSync(credentialsPath(env))).toBe(false);
    } finally {
      process.chdir(old);
    }
  });

  test("a custom provider from the project config", async () => {
    writeFileSync(
      join(wd, ".luna.toml"),
      '[provider.custom.mylocal]\nenv_var = "MYLOCAL_API_KEY"\nbase_url = "http://localhost:1/v1"\n',
    );
    const { s } = start();
    const resp = await set(s, { provider: "mylocal" });
    expect(resp.status).toBe(200);
    expect(getApiKey("mylocal", env)).toBe(SECRET);
    expect(loadCredentials(env).mylocal?.base_url).toBe("http://localhost:1/v1");
  });

  test("the key never leaks into logs, events, history or other files", async () => {
    // `/provider` с эффектом `need_key` — команда фазы 4b; здесь — ключ, затем ход сессии
    const warn = spyOn(console, "warn");
    const error = spyOn(console, "error");
    const log = spyOn(console, "log");
    try {
      const { app, s } = start();
      expect((await set(s)).status).toBe(200);
      await turn(app, "t1", wd, "hi");
      const history = JSON.stringify(app.state.log.records("t1"));
      expect(history).not.toContain(SECRET);
      const printed = [...warn.mock.calls, ...error.mock.calls, ...log.mock.calls]
        .flat()
        .map(String)
        .join("\n");
      expect(printed).not.toContain(SECRET);
    } finally {
      warn.mockRestore();
      error.mockRestore();
      log.mockRestore();
    }
    await served?.close();
    const home = env.HOME as string;
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
      );
    for (const path of walk(home)) {
      if (path === credentialsPath(env)) continue;
      expect(readFileSync(path).includes(Buffer.from(SECRET)), path).toBe(false);
    }
  });

  test("test_key_then_switch_never_leaks_into_logs_events_or_history", async () => {
    const warn = spyOn(console, "warn");
    const error = spyOn(console, "error");
    const log = spyOn(console, "log");
    const { app, s } = start();
    const command = (line: string) =>
      s.fetch("/sessions/t1/command", { method: "POST", json: { workdir: wd, line } });
    try {
      // провайдер по умолчанию — anthropic, ключа ещё нет
      const first = (await (await command("/provider anthropic")).json()) as {
        effects: { need_key?: { provider: string } };
      };
      expect(first.effects.need_key?.provider).toBe("anthropic");
      expect((await set(s)).status).toBe(200);
      const second = (await (await command("/provider anthropic")).json()) as {
        effects: unknown;
      };
      expect(second.effects).toEqual({ provider: "anthropic" });
      const state = (await (
        await s.fetch(`/sessions/t1/state?workdir=${encodeURIComponent(wd)}`)
      ).json()) as { provider: string };
      const messages = await s.fetch(`/sessions/t1/messages?workdir=${encodeURIComponent(wd)}`);
      expect(messages.status).toBe(200);
      const history = await messages.text();
      expect(state.provider).toBe("anthropic");
      expect(history).not.toContain(SECRET);
      expect(JSON.stringify(app.state.log.records("t1"))).not.toContain(SECRET);
      const printed = [...warn.mock.calls, ...error.mock.calls, ...log.mock.calls]
        .flat()
        .map(String)
        .join("\n");
      expect(printed).not.toContain(SECRET);
    } finally {
      warn.mockRestore();
      error.mockRestore();
      log.mockRestore();
    }
    await served?.close();
    // выбор запомнен в config.toml, ключ — только в credentials.toml
    expect(readFileSync(join(env.XDG_CONFIG_HOME as string, "luna", "config.toml"), "utf8")).toBe(
      '[model]\nprovider = "anthropic"\n',
    );
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
      );
    for (const path of [...walk(env.HOME as string), ...walk(wd)]) {
      if (path === credentialsPath(env)) continue;
      expect(readFileSync(path).includes(Buffer.from(SECRET)), path).toBe(false);
    }
  });

  test("an oversized body is refused unread", async () => {
    const { s } = start();
    const resp = await set(s, { key: "k".repeat(9000) });
    expect(resp.status).toBe(413);
    expect(await resp.json()).toEqual({ error: "too_large" });
    expect(existsSync(credentialsPath(env))).toBe(false);
  });

  test("an oversized body without a content-length is refused too", async () => {
    const { s } = start();
    const chunk = new TextEncoder().encode("k".repeat(4096));
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ < 4) controller.enqueue(chunk);
        else controller.close();
      },
    });
    const resp = await s.fetch("/credentials", { method: "POST", body, duplex: "half" } as never);
    expect(resp.status).toBe(413);
    expect(existsSync(credentialsPath(env))).toBe(false);
  });

  test("an unexpected storage failure is 500 without the key", async () => {
    // файл ключей не читается: на его месте каталог
    mkdirSync(credentialsPath(env), { recursive: true });
    const { s } = start();
    const resp = await set(s);
    expect(resp.status).toBe(500);
    const text = await resp.text();
    expect(JSON.parse(text)).toEqual({ error: "cannot_store" });
    expect(text).not.toContain(SECRET);
  });
  test("an unreadable project config falls back to the built-in providers", async () => {
    mkdirSync(join(wd, ".luna.toml")); // EISDIR: loadConfig оборачивает в LunaConfigError
    const { s } = start();
    const resp = await set(s);
    expect(resp.status).toBe(200);
    expect(getApiKey("anthropic", env)).toBe(SECRET);
  });

  test("an unhandled error logs only its name", async () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const { app, s } = start();
      app.get("/boom", () => {
        throw new Error(`boom ${SECRET}`);
      });
      const resp = await s.fetch("/boom");
      expect(resp.status).toBe(500);
      expect(await resp.json()).toEqual({ error: "internal_error" });
      const printed = error.mock.calls.flat().map(String).join("\n");
      expect(printed).toContain("Error");
      expect(printed).not.toContain(SECRET);
    } finally {
      error.mockRestore();
    }
  });
});
