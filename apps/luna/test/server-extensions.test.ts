import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { discover, loadBody, toAbsPath, userConfigDir } from "@luna/core";
import { ExtensionList, SkillDocument } from "@luna/protocol";
import { loadMcp } from "../src/extensions/mcp.ts";
import { skillSnapshot } from "../src/extensions/skills.ts";
import { switches } from "../src/extensions/switches.ts";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import { withBuiltins } from "./support/builtins.ts";
import { makeApp, makeEnv } from "./support/server.ts";

const headers = { authorization: "Bearer t", "content-type": "application/json" };
let app: LunaApp;
let tmp: string;
let project: string;
let trusted: boolean;
let built: string[];

beforeEach(() => {
  const fixture = makeEnv();
  tmp = fixture.tmp;
  project = join(tmp, "project");
  mkdirSync(project);
  trusted = true;
  built = [];
  app = makeApp(fixture.env, { built, trustCheck: () => trusted });
  app.state.log.create(toAbsPath(project), { id: "a" });
});

afterEach(async () => {
  await shutdown(app);
  rmSync(tmp, { recursive: true, force: true });
});

function request(change?: unknown, id = "a") {
  return app.request(`/sessions/${id}/extensions`, {
    headers,
    ...(change === undefined ? {} : { method: "POST", body: JSON.stringify(change) }),
  });
}

async function list(change?: unknown) {
  const response = await request(change);
  expect(response.status).toBe(200);
  return ExtensionList.parse(await response.json());
}

const connect = {
  action: "connect",
  scope: "project",
  mode: "command",
  name: "demo",
  value: "luna-nonexistent-test-command --token=private-test-value",
};

test("bearer, existing session and current project trust are required for both routes", async () => {
  expect((await app.request("/sessions/a/extensions")).status).toBe(401);
  for (const body of [undefined, connect]) {
    expect((await request(body, "missing")).status).toBe(404);
    trusted = false;
    expect((await request(body)).status).toBe(403);
  }
  trusted = true;
  expect((await list()).items).toEqual([]);
  expect(app.state.runtimes.peek("a")).toBeNull();
});

test("MCP commands stay private and dormant until a turn; disabled MCP stays dormant", async () => {
  for (const change of [
    { ...connect, mode: "bad" },
    { ...connect, mode: "url", value: "private-test-value" },
  ]) {
    const response = await request(change);
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain("private-test-value");
  }
  const result = await list(connect);
  expect(result.items[0]?.status).toBe("pending");
  expect(await (await request()).text()).not.toContain("private-test-value");
  expect(built).toEqual([]);
  const off = await list({
    action: "toggle",
    kind: "mcp",
    scope: "project",
    name: "demo",
    enabled: false,
  });
  expect(off.items[0]?.enabled).toBe(false);
  expect(off.items[0]?.status).toBe("offline");
  const runtime = await app.state.runtimes.get("a", project);
  expect((await runtime.bundle()).mcp).toBeUndefined();
});

test("project changes refresh sibling sessions next turn; user changes reach other projects too", async () => {
  const other = join(tmp, "other");
  mkdirSync(other);
  const { runtimes, env } = app.state;
  const a = await runtimes.get("a", project);
  const b = await runtimes.get("b", project);
  const c = await runtimes.get("c", other);
  for (const runtime of [a, b, c]) await runtime.bundle();
  const previous = b.currentBundle;
  const source = join(tmp, "greet");
  mkdirSync(source);
  writeFileSync(join(source, "SKILL.md"), "---\nname: greet\ndescription: Hello\n---\nHello");
  const config = userConfigDir(env);
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "config.toml"), "[network]\noffline = true\n");
  const install = { action: "install", scope: "project", value: source };
  const result = await list(install);
  expect(result.offline).toBe(true);
  expect(result.items[0]?.name).toBe("greet");
  expect([a.extensionsPending, b.extensionsPending, c.extensionsPending]).toEqual([
    true,
    true,
    false,
  ]);
  expect(b.currentBundle).toBe(previous);
  const response = await app.request("/sessions/b/messages", {
    headers,
    method: "POST",
    body: JSON.stringify({ workdir: project, content: "hello" }),
  });
  await response.text();
  expect(response.status).toBe(200);
  expect(b.currentBundle).not.toBe(previous);
  expect(b.extensionsPending).toBe(false);
  expect(built).toEqual(["a", "b", "c", "b"]);
  await list({ ...install, scope: "user" });
  expect([a.extensionsPending, b.extensionsPending, c.extensionsPending]).toEqual([
    true,
    true,
    true,
  ]);
});

test("offline_skill rejects remote sources without echoing the URL or invalidating the session", async () => {
  const config = userConfigDir(app.state.env);
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "config.toml"), "[network]\noffline = true\n");
  const runtime = await app.state.runtimes.get("a", project);
  const response = await request({
    action: "install",
    scope: "user",
    value: "https://example.invalid/repo?token=private-test-value",
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: "offline_skill" });
  expect(runtime.extensionsPending).toBe(false);
  expect((await list()).items).toEqual([]);
});

test("MCP diagnostics expose only live status and never process errors", async () => {
  await list({ ...connect, value: "missing-private-test-value-command" });
  const runtime = await app.state.runtimes.get("a", project);
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const { mcp } = await runtime.bundle();
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private-test-value");
    if (!mcp) throw new Error("missing MCP manager");
    expect((await list()).items[0]?.status).toBe("error");
    const status = spyOn(mcp, "status").mockReturnValue({ demo: "connected" });
    try {
      expect((await list()).items[0]?.status).toBe("connected");
      status.mockReturnValue({ demo: "failed: private-test-value" });
      expect(await (await request()).text()).not.toContain("private-test-value");
      expect((await list({ ...connect, scope: "user" })).items.map((i) => i.status)).toEqual([
        "offline",
        "pending",
      ]);
    } finally {
      status.mockRestore();
    }
  } finally {
    warn.mockRestore();
  }
});

test("structured argv and refs stay private, replacements are scoped and conditional", async () => {
  const path = join(project, ".luna", "mcp.json");
  // Закрываем файл до следующей атомарной замены на Windows.
  const stored = () => JSON.parse(readFileSync(path, "utf8")).mcpServers.demo;
  const input = {
    ...connect,
    value: "private tool's path",
    args: [],
    refs: { ACCESS: "PRIVATE_NAME" },
  };
  const created = await list(input);
  const replaceRevision = created.items[0]?.revision;
  expect(replaceRevision).toMatch(/^[a-f0-9]{64}$/);
  expect((await list()).items[0]?.revision).toBe(replaceRevision);
  expect(stored()).toEqual({
    command: input.value,
    args: [],
    env: { ACCESS: `\${PRIVATE_NAME}` },
  });
  expect(JSON.stringify(created)).not.toContain("private");
  expect(JSON.stringify(created)).not.toContain("PRIVATE_NAME");
  expect((await request(input)).status).toBe(400);
  const next = { ...input, replaceRevision, args: ["--label", "  two words  ", "", "a'b"] };
  for (const patch of [{ scope: "user" }, { name: "other" }]) {
    expect((await request({ ...next, ...patch })).status).toBe(409);
    await list({ ...input, ...patch });
    expect((await request({ ...next, ...patch })).status).toBe(409);
  }
  const changed = await list(next);
  expect(stored()).toMatchObject({ command: input.value, args: next.args });
  const latest = changed.items.find((i) => i.scope === "project" && i.name === "demo")?.revision;
  expect(latest).toMatch(/^[a-f0-9]{64}$/);
  expect(latest).not.toBe(replaceRevision);
  const stale = await request(next);
  expect(stale.status).toBe(409);
  expect(await stale.json()).toEqual({ error: "extension_conflict" });
  const url = {
    ...connect,
    mode: "url",
    value: "https://example.invalid/private",
    refs: { "X-Key": "PRIVATE_NAME" },
    replaceRevision: latest,
  };
  const result = await list(url);
  expect(stored()).toEqual({
    type: "http",
    url: url.value,
    headers: { "X-Key": `\${PRIVATE_NAME}` },
  });
  for (const hidden of ["private", "X-Key", "PRIVATE_NAME", "config"])
    expect(JSON.stringify(result)).not.toContain(hidden);
  expect(built).toEqual([]);
});

test("FastMCP appends argv and preserves external edits on revision conflict", async () => {
  const path = join(project, ".luna", "mcp.json");
  const input = {
    ...connect,
    mode: "fastmcp",
    value: "demo script.py",
    args: ["--transport", "stdio"],
    refs: { TOKEN: "SOURCE" },
  };
  const replaceRevision = (await list(input)).items[0]?.revision;
  const doc = await Bun.file(path).json();
  expect(doc.mcpServers.demo).toEqual({
    command: "fastmcp",
    args: ["run", input.value, ...input.args],
    env: { TOKEN: `\${SOURCE}` },
  });
  doc.mcpServers.demo.env.TOKEN = "changed outside";
  writeFileSync(path, JSON.stringify(doc));
  expect((await request({ ...input, replaceRevision })).status).toBe(409);
  expect(await Bun.file(path).json()).toEqual(doc);
  expect(await (await request()).text()).not.toContain("changed outside");
});

test("oversized replacement never makes the existing MCP config unreadable", async () => {
  const original = await list(connect);
  const response = await request({
    ...connect,
    replaceRevision: original.items[0]?.revision,
    args: Array(128).fill("x".repeat(8192)),
  });
  expect(response.status).toBe(400);
  expect(await list()).toEqual(original);
});

test("встроенные расширения требуют включения и доступны офлайн во всех проектах", async () => {
  const { env } = app.state;
  const config = userConfigDir(env);
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "config.toml"), "[network]\noffline = true\n");
  await withBuiltins(async (skill, server) => {
    const catalog = await list();
    expect(catalog.offline).toBe(true);
    expect(catalog.builtins).toHaveLength(2);
    expect(catalog.builtins?.every((i) => !i.enabled)).toBe(true);
    expect(catalog.builtins?.every((item) => !("body" in item) && !("path" in item))).toBe(true);
    const toggle = { action: "builtin", kind: "skill", name: skill.name, enabled: true };
    expect((await request({ ...toggle, name: "unregistered" })).status).toBe(400);
    expect((await request({ ...toggle, scope: "project" })).status).toBe(400);
    const other = join(tmp, "other");
    mkdirSync(other);
    const snapshot = () => skillSnapshot(other, env, switches(other, env)).dirs();
    expect(discover(snapshot())).toHaveLength(0);
    await list(toggle);
    expect(loadBody(skill.name, snapshot())).toBe(skill.body);
    expect(discover(snapshot())[0]?.path).toBe(skill.path);
    await list({ ...toggle, enabled: false });
    expect(discover(snapshot())).toHaveLength(0);

    const mcp = { action: "builtin", kind: "mcp", name: server.name, enabled: true } as const;
    const active = () => switches(other, env)({ kind: mcp.kind, name: mcp.name, scope: "builtin" });
    expect(active()).toBe(false);
    const on = await list(mcp);
    expect(on.builtins?.find((item) => item.name === server.name)).toMatchObject({
      enabled: true,
      status: "pending",
    });
    expect(active()).toBe(true);
    await list({ ...mcp, enabled: false });
    expect(active()).toBe(false);
    expect(loadMcp(other, env)).toEqual({});
  });
});

test("встроенный MCP не заменяет одноимённую команду из проекта", async () => {
  await withBuiltins(async (_, { name }) => {
    await list({ ...connect, name });
    const item = (await list()).builtins?.find((i) => i.name === name);
    expect(item?.shadowed).toBe(true);
    expect((await request({ action: "builtin", kind: "mcp", name, enabled: true })).status).toBe(
      400,
    );
    expect(loadMcp(project, app.state.env)[name]?.command).toBe("luna-nonexistent-test-command");
  });
});

function skillRequest(input: unknown) {
  return app.request("/sessions/a/extensions/skill", {
    method: "POST",
    headers,
    body: JSON.stringify(input),
  });
}
test("редактор сохраняет метаданные, CRLF и отвергает устаревшие правки", async () => {
  for (const scope of ["project", "user"]) {
    const dir = join(
      scope === "project" ? join(project, ".luna") : userConfigDir(app.state.env),
      "skills",
      "audit",
    );
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "SKILL.md");
    const header = "---\r\nname: audit\r\ndescription: Test\r\ncustom: true\r\n---\r\n";
    writeFileSync(file, `${header}body`);
    const ref = { scope, name: "audit" };
    const doc = SkillDocument.parse(await (await skillRequest({ ...ref, action: "read" })).json());
    expect(doc.body).toBe("body");
    const save = { ...ref, action: "save", body: "one\ntwo", revision: doc.revision };
    expect((await skillRequest(save)).status).toBe(200);
    expect(readFileSync(file, "utf8")).toBe(`${header}one\r\ntwo`);
    expect((await skillRequest(save)).status).toBe(409);
    expect((await skillRequest({ ...save, action: "reset" })).status).toBe(400);
  }
});
test("встроенный скил можно изменить без включения, затем восстановить", async () => {
  await withBuiltins(async (skill) => {
    const ref = { scope: "builtin", name: skill.name };
    const doc = SkillDocument.parse(await (await skillRequest({ ...ref, action: "read" })).json());
    expect(doc.body).toBe(skill.body);
    const custom = SkillDocument.parse(
      await (
        await skillRequest({ ...ref, action: "save", body: "Проверь B2", revision: doc.revision })
      ).json(),
    );
    expect(custom.customized).toBe(true);
    const { env } = app.state;
    const snapshot = () => skillSnapshot(project, env, switches(project, env)).dirs();
    expect(discover(snapshot())).toHaveLength(0);
    await list({ action: "builtin", kind: "skill", name: ref.name, enabled: true });
    expect(loadBody(ref.name, snapshot())).toBe("Проверь B2");
    expect(
      (await skillRequest({ ...ref, action: "reset", revision: custom.revision })).status,
    ).toBe(200);
    expect(loadBody(ref.name, snapshot())).toBe(doc.body);
  });
});
test("редактор требует доверия и блокирует пути и ссылки за пределы папки", async () => {
  const query = { scope: "project", name: "audit", action: "read" };
  trusted = false;
  expect((await skillRequest(query)).status).toBe(403);
  trusted = true;
  for (const name of ["..", "../bad", "a\\b", "X:evil"])
    expect((await skillRequest({ ...query, name })).status).toBe(400);
  if (process.platform === "win32") return;
  const folder = join(project, ".luna", "skills");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(tmp, "SKILL.md"), "---\nname: audit\ndescription: Test\n---\nprivate");
  symlinkSync(tmp, join(folder, "audit"));
  const response = await skillRequest(query);
  expect(response.status).toBe(400);
  expect(await response.text()).not.toContain("private");
});

test("service test: local и intranet запрещают адрес ещё до старта менеджера", async () => {
  const { Hono } = await import("hono");
  const { McpManager } = await import("@luna/core");
  const { extensionRoutes } = await import("../src/server/extensions.ts");
  const routes = new Hono();
  const service = {
    name: "demo",
    prefix: "DEMO_",
    ping: "demo_ping",
    title: "Demo",
    description: "Demo",
    url: "https://inside.test",
  };
  const python = join(tmp, "python", "python.exe");
  const script = join(tmp, "demo-mcp", "server.py");
  mkdirSync(join(tmp, "python"));
  mkdirSync(join(tmp, "demo-mcp"));
  writeFileSync(join(tmp, "edition.txt"), "closed");
  writeFileSync(python, "stub");
  writeFileSync(script, "");
  const launcher = {
    command: python,
    cwd: tmp,
    args: ["-E", "-s", "-X", "utf8", script],
    sha256: new Bun.CryptoHasher("sha256").update("stub").digest("hex"),
    env: ["DEMO_BASE_URL", "DEMO_VERIFY_SSL", "DEMO_TIMEOUT", "DEMO_SESSION_FILE"],
  };
  extensionRoutes(routes, app.state, { root: tmp, service, servers: [], skills: [] });
  const requestService = (op: unknown) =>
    routes.request("/sessions/a/extensions/service", {
      method: "POST",
      headers,
      body: JSON.stringify(op),
    });
  const read = await requestService({ action: "read" });
  expect(read.status).toBe(200);
  const { revision } = (await read.json()) as { revision: string };
  const start = spyOn(McpManager.prototype, "start").mockResolvedValue([]);
  try {
    app.state.env.LUNA_PLUGIN_POLICY_FILE = join(tmp, "policy.json");
    for (const mode of ["local", "intranet"]) {
      writeFileSync(
        join(tmp, "policy.json"),
        JSON.stringify({
          mode,
          targets: { mcp: [service.url] },
          launchers: mode === "local" ? [] : [launcher],
        }),
      );
      const response = await requestService({
        action: "test",
        revision,
        auth: "none",
        url: "https://outside.test",
        verify: true,
        ca: "",
        user: "",
        timeout: 60,
        secret: "",
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "service_unavailable" });
    }
    expect(start).not.toHaveBeenCalled();
  } finally {
    start.mockRestore();
  }
});
