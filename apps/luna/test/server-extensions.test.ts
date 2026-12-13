import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { toAbsPath, userConfigDir } from "@luna/core";
import { ExtensionList } from "@luna/protocol";
import { type LunaApp, shutdown } from "../src/server/app.ts";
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
  const stored = async () => (await Bun.file(path).json()).mcpServers.demo;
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
  expect(await stored()).toEqual({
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
  expect(await stored()).toMatchObject({ command: input.value, args: next.args });
  const latest = changed.items.find((i) => i.scope === "project" && i.name === "demo")?.revision;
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
  expect(await stored()).toEqual({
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
