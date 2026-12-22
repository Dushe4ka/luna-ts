import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Agent,
  LocalSandbox,
  newToolState,
  Session,
  toAbsPath,
  userConfigDir,
  Workspace,
} from "@luna/core";
import { ImportReview, PluginChange, ProbeRequest, ProbeResult } from "@luna/protocol";
import { defaultConfig } from "../src/config/config.ts";
import { mainPlugins } from "../src/plugins/bindings.ts";
import { stage } from "../src/plugins/import.ts";
import { PluginRuntime, selectRuntimeParts } from "../src/plugins/runtime.ts";
import { services } from "../src/plugins/services.ts";
import { installed, library } from "../src/plugins/store.ts";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import { mainRef } from "./support/plugin-runtime.ts";
import { makeApp, makeEnv } from "./support/server.ts";

const token = "fake_token-123456789";
const rotated = "fake_other-123456789";
const github = {
  name: "github",
  url: "https://api.githubcopilot.com/mcp/",
  oauth: false,
  scope: "user",
} as const;
const original = globalThis.fetch;
const calls: { url: string; header: string | null; method: string; redirect: string }[] = [];
let app: LunaApp, root: string, dir: string;
let response:
  | ((method: string, id?: number) => Response | Promise<Response | undefined> | undefined)
  | undefined;
const ctx = () => ({ root, env: app.state.env, sessionId: "test", config: defaultConfig(root) });
const secrets = () => (existsSync(dir) ? readdirSync(dir).map((name) => join(dir, name)) : []);
const current = () => {
  const card = installed(ctx())[0]?.card;
  if (!card) throw Error("Нет карточки");
  return { id: card.id, expectedRevision: card.revision };
};

beforeEach(() => {
  const fixture = makeEnv();
  root = fixture.tmp;
  app = makeApp(fixture.env);
  app.state.log.create(toAbsPath(root), { id: "test" });
  dir = join(userConfigDir(fixture.env), "mcp-access");
  calls.length = 0;
  response = undefined;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const req =
        input instanceof Request ? new Request(input, init) : new Request(String(input), init);
      const { id, method, params } =
        req.method === "POST"
          ? ((await req.json()) as {
              id?: number;
              method: string;
              params?: { protocolVersion: string };
            })
          : { method: req.method, id: undefined, params: undefined };
      calls.push({
        url: req.url,
        header: req.headers.get("authorization"),
        method,
        redirect: req.redirect,
      });
      const custom = await response?.(method, id);
      if (custom) return custom;
      if (req.method !== "POST") return new Response(null, { status: 405 });
      if (id === undefined) return new Response(null, { status: 202 });
      const result =
        method === "initialize"
          ? {
              protocolVersion: params?.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "mock", version: "1" },
            }
          : method === "tools/list"
            ? { tools: [{ name: "find", inputSchema: { type: "object" } }] }
            : { content: [{ type: "text", text: "found" }] };
      return Response.json({ jsonrpc: "2.0", id, result });
    },
    {
      preconnect: () => {
        throw Error("offline");
      },
    },
  );
});
afterEach(async () => {
  await shutdown(app);
  globalThis.fetch = original;
  rmSync(root, { recursive: true, force: true });
});

async function post(path: string, body: object, status = 200) {
  const res = await app.request(`/sessions/test/${path}`, {
    method: "POST",
    headers: { authorization: "Bearer t", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  expect(text).not.toContain(token);
  expect(text).not.toContain(rotated);
  expect(res.status).toBe(status);
  return JSON.parse(text) as unknown;
}
async function probe(body: object) {
  return ProbeResult.parse(await post("extensions/probe", body));
}
async function apply(action: object) {
  const { confirmation } = PluginChange.parse(await post("plugins/preview-change", action));
  expect(confirmation).toBeTruthy();
  await post("plugins/apply", { ...action, confirmation });
}
async function review(req: ProbeRequest, replaceId?: string) {
  const result = await probe({ ...req, token });
  expect(result.status).toBe("connected");
  const { scope, name, url, oauth } = req;
  const body = {
    scope,
    replaceId,
    source: { kind: "direct", name, url, oauth, probeId: result.probeId },
  };
  const checked = ImportReview.parse(await post("plugins/inspect", body));
  await post("plugins/inspect", body, 409);
  return { action: "install", reviewId: checked.reviewId, parts: [`mcp:${name}`] };
}

test.each([
  ["y-mail", "https://mcp.360.yandex.net/v1/mail/mcp"],
  ["y-disk", "https://mcp.360.yandex.net/v1/disk/mcp"],
  ["y-calendar", "https://mcp.360.yandex.net/v1/calendar/mcp"],
  ["y-meet", "https://mcp.360.yandex.net/v1/telemost/mcp"],
  ["y-forms", "https://mcp.forms.yandex.net"],
  [github.name, github.url],
] as const)("явная проверка %s до установки остаётся в памяти", async (name, url) => {
  const req = { ...github, name, url };
  if (name === "y-forms" && !services.some((s) => s.key === name)) {
    await post("extensions/probe", { ...req, token }, 403);
    expect(calls).toHaveLength(0);
    return;
  }
  expect((await probe(req)).status).toBe("needs_login");
  expect(calls).toHaveLength(0);
  const result = await probe({ ...req, token });
  expect(result.tools).toEqual([`${name}_find`]);
  expect(calls.some((c) => c.method === "tools/list")).toBe(true);
  expect(
    calls.every(
      (c) =>
        c.header === `${name === "github" ? "Bearer" : "OAuth"} ${token}` &&
        c.url === new URL(url).href &&
        c.redirect === "manual" &&
        c.method !== "tools/call",
    ),
  ).toBe(true);
  expect(secrets()).toEqual([]);
  await post(
    "plugins/inspect",
    {
      scope: "project",
      source: { kind: "direct", name, url, oauth: false, probeId: result.probeId },
    },
    409,
  );
  await probe({ ...req, draftId: result.probeId, logout: true });
  await post("extensions/probe", { ...req, draftId: result.probeId }, 409);
});

test("подмена, OAuth, закрытый контур и редиректы доступа не получают", async () => {
  for (const patch of [
    { name: "other" },
    { url: `${github.url}new` },
    { url: `${github.url}?` },
    { url: "https://api.githubcopilot.com:443/mcp/" },
    { name: "y-mail", url: "https://mcp.360.yandex.net/v1/disk/mcp" },
  ])
    await post("extensions/probe", { ...github, ...patch, token }, 403);
  for (const patch of [
    { oauth: true },
    { logout: true },
    { name: " github" },
    { token: "" },
    { token: "value\r\nX: bad" },
  ])
    expect(ProbeRequest.safeParse({ ...github, token, ...patch }).success).toBe(false);
  for (const mode of ["local", "intranet"]) {
    app.state.env.LUNA_PLUGIN_MODE = mode;
    await post("extensions/probe", { ...github, token }, 403);
  }
  app.state.env.LUNA_PLUGIN_MODE = "online";
  expect(calls).toHaveLength(0);
  for (const location of [github.url, "/other", "https://other.test"]) {
    response = () => new Response(null, { status: 307, headers: { location } });
    const n = calls.length;
    expect((await probe({ ...github, token })).status).not.toBe("connected");
    expect(calls).toHaveLength(n + 1);
  }
  response = () => new Response(token, { status: 401 });
  expect((await probe({ ...github, token })).status).toBe("needs_login");
  response = (method, id) =>
    method === "tools/list"
      ? Response.json({
          jsonrpc: "2.0",
          id,
          result: { tools: [{ name: token, inputSchema: { type: "object" } }] },
        })
      : undefined;
  expect((await probe({ ...github, token })).status).not.toBe("connected");
  expect(secrets()).toEqual([]);
});

test.each([github, { ...github, name: "y-mail", url: "https://mcp.360.yandex.net/v1/mail/mcp" }])(
  "установка $name, допуск Main, вызов MCP, смена режима, отзыв и удаление",
  async (service) => {
    const scheme = service.name === "github" ? "Bearer" : "OAuth";
    const action = await review(service);
    await post("plugins/apply", action, 409);
    expect(secrets()).toEqual([]);
    await apply(action);
    const [file] = secrets();
    if (!file) throw Error("Нет секрета");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    for (const path of readdirSync(library(ctx()), { recursive: true, encoding: "utf8" })) {
      const name = join(library(ctx()), path);
      if (statSync(name).isFile()) expect(readFileSync(name, "utf8")).not.toContain(token);
    }
    expect(mainPlugins(ctx()).parts).toEqual([]);
    await apply({ action: "enable", ...current(), profile: mainRef });
    const binding = mainPlugins(ctx());
    expect(binding.blocked).toEqual([]);
    const cwd = toAbsPath(root);
    const signal = new AbortController().signal;
    const runtime = new PluginRuntime(binding, selectRuntimeParts(binding, signal), {
      cwd,
      env: ctx().env,
    });
    const agent = {} as Agent;
    const session = Session.create(app.state.log, cwd);
    const request = { ...service, packageId: current().id };
    try {
      const [tool] = await runtime.prepare(agent, session.id, signal);
      if (!tool) throw Error("Нет инструмента");
      const invoke = (q: string) =>
        tool.invoke(
          {
            agent,
            session,
            sessionId: session.id,
            callId: q,
            signal,
            workspace: new Workspace(cwd),
            state: newToolState(),
            sandbox: new LocalSandbox(),
            emit: () => {},
            operationRevision: "new",
          },
          { q },
        );
      expect((await invoke("a")).content).toEqual([{ type: "text", text: "found" }]);
      expect(calls.find((c) => c.method === "tools/call")?.header).toBe(`${scheme} ${token}`);
      response = (method) =>
        method === "tools/call" ? new Response(token, { status: 500 }) : undefined;
      const error = await invoke("b");
      expect(error.isError).toBe(true);
      expect(JSON.stringify(error)).not.toContain(token);
      response = (method, id) =>
        method === "tools/call"
          ? Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: token }] },
            })
          : undefined;
      const echo = await invoke("echo");
      expect(echo.isError).toBe(true);
      expect(JSON.stringify(echo)).not.toContain(token);
      const n = calls.length;
      app.state.env.LUNA_PLUGIN_MODE = "local";
      expect((await invoke("c")).isError).toBe(true);
      expect(calls).toHaveLength(n);
      app.state.env.LUNA_PLUGIN_MODE = "online";
      response = () => new Response(null, { status: 401 });
      expect((await probe({ ...request, token: rotated })).status).toBe("needs_login");
      expect(mainPlugins(ctx()).revision).toBe(binding.revision);
      response = undefined;
      expect((await probe(request)).status).toBe("connected");
      expect(calls.at(-1)?.header).toBe(`${scheme} ${token}`);
      expect((await probe({ ...request, token: rotated })).status).toBe("connected");
      expect(mainPlugins(ctx()).blocked.length).toBeGreaterThan(0);
      expect((await invoke("d")).isError).toBe(true);
      await probe({ ...request, logout: true });
      expect(secrets()).toEqual([]);
      expect((await probe(request)).status).toBe("needs_login");
      await probe({ ...request, token });
      await apply({ action: "remove", ...current() });
      expect(secrets()).toEqual([]);
    } finally {
      await runtime.close();
    }
  },
);

test("повторный импорт и откат не наследуют токен", async () => {
  await apply(await review({ ...github, scope: "project" }));
  const { id } = current();
  const [old] = secrets();
  await post("extensions/probe", { ...github, packageId: id, token }, 409);
  await apply(await review({ ...github, scope: "project" }, id));
  expect(secrets()).toHaveLength(1);
  expect(secrets()).not.toContain(old);
  await apply({ action: "rollback", ...current() });
  expect(secrets()).toEqual([]);
  expect((await probe({ ...github, scope: "project", packageId: id })).status).toBe("needs_login");
});

test.each([github, { ...github, name: "y-mail", url: "https://mcp.360.yandex.net/v1/mail/mcp" }])(
  "карточка каталога $name требует свою проверку",
  async (req) => {
    const { name, url, scope } = req;
    const review = ImportReview.parse(
      await post("plugins/inspect", { scope, source: { kind: "entry", id: `luna:${name}:1.0.0` } }),
    );
    expect(review.parts[0]?.server).toEqual({ type: "http", url, oauth: false });
    expect(calls).toHaveLength(0);
    const action = { action: "install", reviewId: review.reviewId, parts: [`mcp:${name}`] };
    await post("plugins/preview-change", action, 409);
    const { probeId } = await probe({ ...req, token });
    const updated = ImportReview.parse(
      await post("plugins/inspect", {
        scope,
        source: { kind: "review", reviewId: review.reviewId, name, probeId },
      }),
    );
    expect(secrets()).toEqual([]);
    app.state.env.LUNA_PLUGIN_MODE = "local";
    const confirmed = { ...action, reviewId: updated.reviewId };
    await post("plugins/preview-change", confirmed, 403);
    app.state.env.LUNA_PLUGIN_MODE = "online";
    await apply(confirmed);
    await apply({ action: "enable", ...current(), profile: mainRef });
    expect(mainPlugins(ctx()).parts).toHaveLength(1);
    expect((await probe({ ...req, packageId: current().id })).status).toBe("connected");
    expect(calls.at(-1)?.header).toBe(`${name === "github" ? "Bearer" : "OAuth"} ${token}`);
  },
);

test("импортированный двойник не принимает проверку и не получает сохранённый секрет", async () => {
  await apply(await review(github));
  const { name, url, scope } = github;
  const copy = await stage(ctx(), {
    scope,
    origin: "local",
    tree: new Map(),
    manifest: {
      name,
      version: "1",
      description: "",
      issues: [],
      format: "mcp",
      parts: [{ name, kind: "mcp", server: { type: "http", url, oauth: false } }],
    },
  });
  const { probeId } = await probe({ ...github, token });
  await post(
    "plugins/inspect",
    { scope, source: { kind: "review", reviewId: copy.reviewId, name, probeId } },
    403,
  );
  await apply({ action: "install", reviewId: copy.reviewId, parts: ["mcp:github"] });
  const packageId = installed(ctx()).find((item) => item.card.origin === "local")?.card.id;
  expect(packageId).toBeTruthy();
  await post("extensions/probe", { ...github, packageId, token }, 403);
  await probe({ ...github, packageId });
  expect(calls.at(-1)?.header).toBeNull();
});

test("запоздалая проверка не восстанавливает токен после выхода", async () => {
  await apply(await review(github));
  const req = { ...github, packageId: current().id };
  const ready = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  response = async (method, id) => {
    if (method === "tools/list") {
      ready.resolve();
      await resume.promise;
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { tools: [{ name: "find", inputSchema: { type: "object" } }] },
      });
    }
  };
  const pending = post("extensions/probe", { ...req, token: rotated }, 409);
  await ready.promise;
  try {
    await probe({ ...req, logout: true });
  } finally {
    resume.resolve();
  }
  await pending;
  expect(secrets()).toEqual([]);
});

test.skipIf(process.platform === "win32")(
  "подмена токена в файле аннулирует допуск профиля",
  async () => {
    await apply(await review(github));
    await apply({ action: "enable", ...current(), profile: mainRef });
    const [path] = secrets();
    if (!path) throw Error("Нет секрета");
    const before = mainPlugins(ctx());
    const data = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...data, token: rotated }));
    const after = mainPlugins(ctx());
    expect(after.revision).not.toBe(before.revision);
    expect(after.parts).toHaveLength(0);
    expect(after.blocked.length).toBeGreaterThan(0);
    await apply({ action: "remove", ...current() });
    expect(secrets()).toEqual([]);
  },
);

test.each(services.filter((service) => !service.oauth))(
  "витрина $key · проверка и передача реального состава профилю без сетевых вызовов",
  async ({ key: name, url }) => {
    const scope = "user";
    const req = { scope, name, url, oauth: false } as const;
    const entry = ImportReview.parse(
      await post("plugins/inspect", {
        scope,
        source: { kind: "entry", id: "luna:" + name + ":1.0.0" },
      }),
    );
    expect(calls).toHaveLength(0);
    const auth = entry.parts[0]?.connectionId?.startsWith("token:");
    const result = await probe({ ...req, ...(auth ? { token } : {}) });
    expect(result.status).toBe("connected");
    expect(result.tools.length).toBeGreaterThan(0);
    const verified = ImportReview.parse(
      await post("plugins/inspect", {
        scope,
        source: { kind: "review", name, probeId: result.probeId, reviewId: entry.reviewId },
      }),
    );
    expect(verified.parts[0]?.fingerprint).toBe(result.fingerprint);
    expect(verified.parts[0]?.issue).toBeUndefined();
    const action = { action: "install", reviewId: verified.reviewId, parts: ["mcp:" + name] };
    await apply(action);
    expect(mainPlugins(ctx()).parts).toHaveLength(0);
    await apply({ action: "enable", ...current(), profile: mainRef });
    expect(mainPlugins(ctx()).blocked).toEqual([]);
    expect(mainPlugins(ctx()).parts).toHaveLength(1);
    expect(calls.every((c) => c.method !== "tools/call" && c.url === new URL(url).href)).toBe(true);
    expect(secrets().length).toBe(auth ? 1 : 0);
  },
);
