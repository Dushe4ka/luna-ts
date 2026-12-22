import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type ConnectionIdentity,
  connectionKey,
  FileTokenStorage,
  loginGeneration,
  toAbsPath,
  userConfigDir,
} from "@luna/core";
import { ImportReview, PluginChange, ProbeResult } from "@luna/protocol";
import { probeMcp } from "../src/extensions/probe.ts";
import { stage } from "../src/plugins/import.ts";
import { installed } from "../src/plugins/store.ts";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import { makeApp, makeEnv } from "./support/server.ts";

const req = {
  scope: "user",
  name: "notion",
  url: "https://mcp.notion.com/mcp",
  oauth: true,
} as const;
const token = "fake-oauth-only-in-draft";
const tools = [{ name: "notion_find", spec: { parameters: {} } }];
let app: LunaApp, root: string, dir: string;
const ctx = () => ({ env: app.state.env, root, sessionId: "a" });
beforeEach(() => {
  const fixture = makeEnv();
  root = fixture.tmp;
  app = makeApp(fixture.env);
  for (const id of ["a", "b"]) app.state.log.create(toAbsPath(root), { id });
  dir = join(userConfigDir(fixture.env), "mcp-tokens");
});
afterEach(async () => {
  await shutdown(app);
  rmSync(root, { force: true, recursive: true });
});
function publish(temp: string, connection: ConnectionIdentity) {
  const issuer = "https://issuer.test";
  const key = connectionKey({ ...connection, issuer, clientId: "client" });
  new FileTokenStorage(join(temp, "connections", `${key}.json`)).save({
    session: "new",
    client_info: { client_id: "client", issuer },
    tokens: { issuer, access_token: token, token_type: "Bearer" },
  });
  writeFileSync(join(temp, `${connectionKey(connection)}.binding`), key, { mode: 0o600 });
}
async function post(path: string, data: object, status = 200, id = "a") {
  const res = await app.request(`/sessions/${id}/${path}`, {
    method: "POST",
    headers: { authorization: "Bearer t", "content-type": "application/json" },
    body: JSON.stringify(data),
  });
  const text = await res.text();
  expect(text).not.toContain(token);
  expect(res.status).toBe(status);
  return JSON.parse(text) as unknown;
}
async function fresh(alias = root, name: string = req.name) {
  let temporary = "",
    identity: ConnectionIdentity | undefined;
  const out = await probeMcp(
    { ...ctx(), root: alias },
    { ...req, name },
    { mode: "online" },
    AbortSignal.timeout(2000),
    async (client, connection) => {
      temporary = client.tokenDir;
      identity = connection;
      publish(temporary, connection);
      return { status: "connected", tools };
    },
  );
  expect(temporary).not.toBe(dir);
  expect(existsSync(temporary)).toBe(false);
  if (!identity || !out.probeId) throw Error("missing draft");
  return { probeId: out.probeId, identity };
}
async function inspect(probeId: string) {
  const { scope, ...server } = req;
  return ImportReview.parse(
    await post("plugins/inspect", { scope, source: { kind: "direct", ...server, probeId } }),
  );
}
const install = (reviewId: string) => ({ action: "install", reviewId, parts: ["mcp:notion"] });
async function apply(reviewId: string, status = 200) {
  const action = install(reviewId);
  const { confirmation } = PluginChange.parse(await post("plugins/preview-change", action));
  await post("plugins/apply", { ...action, confirmation }, status);
}
function cancel(draftId: string, status = 200, id = "a") {
  return post("extensions/probe", { ...req, draftId, logout: true }, status, id);
}

test.each(["failed", "aborted", "oversize"] as const)(
  "OAuth удаляет временные файлы при %s",
  async (mode) => {
    let temporary = "";
    const ctrl = new AbortController();
    const work = probeMcp(
      ctx(),
      req,
      { mode: "online" },
      ctrl.signal,
      async (client, connection) => {
        temporary = client.tokenDir;
        publish(temporary, connection);
        if (mode === "aborted") ctrl.abort();
        return mode === "failed"
          ? { status: "failed", tools: [] }
          : { status: "connected", tools: Array(513).fill(tools[0]) };
      },
    );
    if (mode === "failed") expect((await work).status).toBe("failed");
    else await expect(work).rejects.toThrow();
    expect(temporary).toBeTruthy();
    expect(existsSync(temporary)).toBe(false);
    expect(existsSync(dir)).toBe(false);
  },
);

test("повторная проверка получает только свой временный вход, отмена до просмотра", async () => {
  const { probeId } = await fresh();
  const next = await probeMcp(
    ctx(),
    { ...req, draftId: probeId },
    { mode: "online" },
    AbortSignal.timeout(2000),
    async (client, connection) => {
      expect(loginGeneration(connection, client.tokenDir)).toBeTruthy();
      return { status: "connected", tools };
    },
  );
  if (!next.probeId) throw Error("missing draft");
  await cancel(probeId, 409);
  await cancel(next.probeId);
  expect(existsSync(dir)).toBe(false);
});

test.each(["probe", "review"])(
  "после применения отмена по %s не трогает установленный вход",
  async (kind) => {
    const initial = await fresh();
    await apply((await inspect(initial.probeId)).reviewId);
    const login = loginGeneration(initial.identity, dir);
    expect(login).toBeTruthy();
    await cancel(initial.probeId, 409);
    const start = ImportReview.parse(
      await post("plugins/inspect", {
        scope: "user",
        source: { kind: "entry", id: "luna:notion:1.0.0" },
      }),
    );
    const { probeId, identity } = await fresh();
    const review = ImportReview.parse(
      await post("plugins/inspect", {
        scope: "user",
        source: { kind: "review", reviewId: start.reviewId, name: req.name, probeId },
      }),
    );
    const action = install(review.reviewId);
    const { confirmation } = PluginChange.parse(await post("plugins/preview-change", action));
    const id = kind === "probe" ? probeId : review.reviewId;
    await cancel(id, 409, "b");
    await post("extensions/probe", { ...req, name: "other", draftId: id, logout: true }, 409);
    expect(ProbeResult.parse(await cancel(id)).status).toBe("needs_login");
    await post("plugins/apply", { ...action, confirmation }, 409);
    expect(loginGeneration(identity, dir)).toBeUndefined();
    expect(loginGeneration(initial.identity, dir)).toBe(login);
    expect(installed(ctx())).toHaveLength(1);
    expect(readdirSync(join(dir, "connections"))).toHaveLength(1);
  },
);

test("истечение одноразовой проверки и просмотра не публикует вход", async () => {
  const a = await fresh(),
    b = await fresh();
  const { reviewId } = await inspect(b.probeId);
  const now = Date.now;
  try {
    Date.now = () => now() + 601000;
    await post("plugins/preview-change", install(reviewId), 409);
    const { scope, ...server } = req;
    await post(
      "plugins/inspect",
      { scope, source: { kind: "direct", ...server, probeId: a.probeId } },
      409,
    );
  } finally {
    Date.now = now;
  }
  expect(existsSync(dir)).toBe(false);
});

test("сбой публикации не заменяет существующую привязку и не оставляет новый файл", async () => {
  const { probeId, identity } = await fresh();
  const review = await inspect(probeId);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${connectionKey(identity)}.binding`);
  writeFileSync(path, "existing");
  await apply(review.reviewId, 400);
  expect(await Bun.file(path).text()).toBe("existing");
  expect(readdirSync(join(dir, "connections"))).toEqual([]);
  expect(installed(ctx())).toEqual([]);
});

test("тот же проект через симлинк принимает проверку в исходной сессии", async () => {
  const alias = join(root, "alias");
  symlinkSync(root, alias, "junction");
  const { probeId } = await fresh(alias);
  const review = await inspect(probeId);
  await cancel(review.reviewId);
});

test("при частичной установке сохраняется только выбранный вход", async () => {
  const { scope, url } = req;
  const parts = [req.name, "other"].map((name) => ({
    kind: "mcp" as const,
    name,
    server: { type: "http" as const, url, oauth: true },
  }));
  let review = await stage(ctx(), {
    scope,
    origin: "local",
    tree: new Map([
      [
        "mcp.json",
        new TextEncoder().encode(
          JSON.stringify({
            mcpServers: Object.fromEntries(parts.map((part) => [part.name, part.server])),
          }),
        ),
      ],
    ]),
    manifest: { name: "multi", format: "mcp", description: "", version: "1", issues: [], parts },
  });
  const a = await fresh(),
    b = await fresh(root, "other");
  for (const [name, probeId] of [
    [req.name, a.probeId],
    ["other", b.probeId],
  ] as const) {
    review = ImportReview.parse(
      await post("plugins/inspect", {
        scope,
        source: { kind: "review", reviewId: review.reviewId, name, probeId },
      }),
    );
  }
  await apply(review.reviewId);
  expect(loginGeneration(a.identity, dir)).toBeTruthy();
  expect(loginGeneration(b.identity, dir)).toBeUndefined();
  expect(readdirSync(join(dir, "connections"))).toHaveLength(1);
});
