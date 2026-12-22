import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ClientConnection, client, RequestError } from "@agentclientprotocol/sdk";
import { type FakeProvider, toAbsPath } from "@luna/core";
import { type ProfileBinding, userMessage } from "@luna/protocol";
import { createAcpApp } from "../src/acp/agent.ts";
import { builtins } from "../src/profiles/presets.ts";
import { resolveProfile } from "../src/profiles/resolve.ts";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import type { SessionRuntime } from "../src/server/runtime.ts";
import { defaultTurnDeps } from "../src/server/turns.ts";
import { cleanup, type Env, makeApp, makeEnv } from "./support/server.ts";

let tmp: string;
let env: Env;
let wd: string;
let app: LunaApp;
let id: string;
let conn: ClientConnection | undefined;
const providers = new Map<string, FakeProvider>();

beforeEach(() => {
  ({ tmp, env } = makeEnv("profile-guards-"));
  mkdirSync(join(tmp, "project"));
  wd = realpathSync.native(join(tmp, "project"));
  providers.clear();
  app = makeApp(env, { providers });
  id = app.state.log.create(toAbsPath(wd));
});
afterEach(async () => {
  conn?.close();
  conn = undefined;
  await shutdown(app);
  cleanup(tmp);
});

function profile(rt: SessionRuntime, name: string): ProfileBinding {
  const record = builtins().find((r) => r.ref.id === name);
  if (!record) throw new Error(name);
  const { card } = resolveProfile(record, rt.profileContext());
  expect(card.blocked).toEqual([]);
  return { version: 1, record, reviewId: card.reviewId };
}

function childSession() {
  const child = app.state.log.create(toAbsPath(wd), { parentId: id, meta: { kind: "subagent" } });
  app.state.log.append(child, "user", { message: userMessage("CHILD_CANARY") });
  return child;
}

function request(sid: string, route: string) {
  const read = route === "history" || route === "state";
  const path = route === "history" ? "messages" : route;
  return app.request(
    `/sessions/${sid}/${path}${read ? `?workdir=${encodeURIComponent(wd)}` : ""}`,
    {
      headers: { authorization: "Bearer t", "content-type": "application/json" },
      ...(read
        ? {}
        : { method: "POST", body: JSON.stringify({ workdir: wd, line: "/fork", content: "go" }) }),
    },
  );
}
for (const route of ["messages", "history", "background", "command", "state"]) {
  test(`HTTP не открывает дочернюю сессию через ${route}`, async () => {
    const sid = childSession();
    const response = await request(sid, route);
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain("CHILD_CANARY");
    expect(app.state.runtimes.peek(sid)).toBeNull();
    expect(providers.size).toBe(0);
  });
}

async function connect(beforeTurn?: () => Promise<void>) {
  const updates: unknown[] = [];
  const acp = createAcpApp({
    env,
    log: app.state.log,
    registry: app.state.runtimes,
    trusted: () => true,
    ...(beforeTurn ? { turnDeps: { ...defaultTurnDeps(env), beforeTurn } } : {}),
  });
  const connection = client()
    .onNotification("session/update", (ctx) => {
      updates.push(ctx.params.update);
    })
    .connect(acp);
  conn = connection;
  await connection.agent.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  return {
    updates,
    load: (sessionId: string) =>
      connection.agent.request("session/load", { sessionId, cwd: wd, mcpServers: [] }),
    prompt: (sessionId: string) =>
      connection.agent.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "PRIVATE_DRAFT" }],
      }),
  };
}

test("ACP не повторяет историю исполнителя и не даёт начать ход", async () => {
  const sid = childSession();
  const acp = await connect();
  await expect(acp.load(sid)).rejects.toBeInstanceOf(RequestError);
  await expect(acp.prompt(sid)).rejects.toBeInstanceOf(RequestError);
  expect(acp.updates).toEqual([]);
  expect(app.state.runtimes.peek(sid)).toBeNull();
});

for (const initial of [null, "analyst"]) {
  test(`ACP сверяет исходный reviewId (${initial}) после подготовки до старта`, async () => {
    const rt = await app.state.runtimes.get(id, wd);
    if (initial) await rt.bindProfile(profile(rt, initial));
    const replacement = profile(rt, "reviewer");
    const acp = await connect(async () => {
      app.state.log.setMeta(id, { leadProfile: replacement });
    });
    await acp.load(id);
    await acp.prompt(id);
    expect(providers.get(id)?.requests.length ?? 0).toBe(0);
    expect(app.state.log.hasEvents(id)).toBe(false);
    expect(app.state.log.info(id)?.title).not.toContain("PRIVATE_DRAFT");
  });
}

test("ACP требует заново открыть чат при смене профиля после session/load", async () => {
  const rt = await app.state.runtimes.get(id, wd);
  const acp = await connect();
  await acp.load(id);
  await rt.bindProfile(profile(rt, "analyst"));
  await acp.prompt(id);
  expect(providers.size).toBe(0);
  await acp.load(id);
  await acp.prompt(id);
  expect(providers.get(id)?.requests).toHaveLength(1);
});

test("fork с наследуемой моделью сохраняет профиль, план и меньший доступ после перезапуска", async () => {
  writeFileSync(join(wd, ".luna.toml"), '[agent]\naccess = "auto"\n');
  const reg = app.state.runtimes;
  reg.configure(id, wd, { provider: "ollama", model: "local-test", access: "ask" });
  const parent = await reg.get(id, wd);
  parent.setPlan(true);
  parent.state.pinned.add("private.txt");
  parent.state.pendingDiagnostics = "private";
  const original = profile(parent, "reviewer");
  await parent.bindProfile(original);
  const child = await parent.fork();
  await shutdown(app);
  app = makeApp(env, { providers });
  expect((await request(child.id, "state")).status).toBe(200);
  const fork = await app.state.runtimes.get(child.id, wd);
  expect(fork.binding()).toEqual(original);
  expect(fork.state).toMatchObject({
    provider: "ollama",
    model: "local-test",
    access: "ask",
    plan: true,
    pendingDiagnostics: "",
  });
  expect(fork.state.pinned.paths).toEqual([]);
  expect(fork.resolvedProfile()?.card.reviewId).toBe(original.reviewId);
  const acp = await connect();
  await acp.load(child.id);
  await acp.prompt(child.id);
  expect(providers.get(child.id)?.requests[0]?.model).toBe("local-test");
});

test("обычная ветка без привязки наследует локальные настройки, остаётся независимой", async () => {
  const reg = app.state.runtimes;
  reg.configure(id, wd, { provider: null, model: "mine", access: "edits" });
  const parent = await reg.get(id, wd);
  const branch = await parent.fork();
  const fork = await reg.get(branch.id, wd);
  expect(fork.binding()).toBeNull();
  expect(fork.state).toMatchObject({ provider: null, model: "mine", access: "edits" });
  fork.setAccess("ask");
  await reg.drop(branch.id);
  expect((await reg.get(branch.id, wd)).access()).toBe("ask");
  expect(parent.access()).toBe("edits");
});

test("ветка сохраняет исходный маршрут старого чата при смене настроек", async () => {
  const rt = await app.state.runtimes.get(id, wd);
  rt.beginTurn();
  const original = app.state.log.info(id)?.meta.initialRoute;
  expect(typeof original).toBe("string");
  app.state.log.append(id, "user", { message: userMessage("history") });
  rt.state.model = "different";
  const branch = await rt.fork();
  expect(app.state.log.info(branch.id)?.meta.initialRoute).toBe(original);
});

test("при сбое сохранения нельзя открыть ветку с доступом папки", async () => {
  const reg = app.state.runtimes;
  const parent = await reg.get(id, wd);
  parent.setAccess("ask");
  const save = spyOn(reg.store, "save").mockImplementation(() => {});
  try {
    await expect(parent.fork()).rejects.toThrow();
    expect(app.state.log.children(id)).toHaveLength(0);
  } finally {
    save.mockRestore();
  }
});

test("доступ из конфига не закрепляется за новой веткой", async () => {
  const reg = app.state.runtimes;
  writeFileSync(join(wd, ".luna.toml"), '[agent]\naccess = "auto"\n');
  const parent = await reg.get(id, wd);
  expect(parent.access()).toBe("auto");
  parent.setPlan(true);
  const fork = await parent.fork();
  writeFileSync(join(wd, ".luna.toml"), '[agent]\naccess = "ask"\n');
  const loaded = await reg.get(fork.id, wd);
  expect(loaded.state.access).toBeNull();
  expect(loaded.access()).toBe("ask");
});

test("старый снимок с удалённым пакетом не разрешает следующий ход", async () => {
  const rt = await app.state.runtimes.get(id, wd);
  const snapshot = profile(rt, "analyst");
  snapshot.record.spec.plugins = ["pkg:gone"];
  await rt.bindProfile(snapshot);
  expect(rt.displayState().profile?.status).toBe("blocked");
  expect(() => rt.resolvedProfile()).toThrow();
  expect(providers.size).toBe(0);
});

test("неявный Main сбрасывает активный бандл после отзыва даже при изменении индекса другим процессом", async () => {
  const { seed, notes, revoke, mainRef } = await import("./support/plugin-runtime.ts");
  const rt = await app.state.runtimes.get(id, wd);
  const ctx = { ...rt.profileContext(), sessionId: id };
  const empty = await rt.bundle();
  await seed(ctx, [mainRef], [notes]);
  const active = await rt.bundle();
  expect(active).not.toBe(empty);
  expect(active.agent.systemPrompt(rt.session)).toContain("Report notes");
  await revoke(ctx);
  const next = await rt.bundle();
  expect(next).not.toBe(active);
  expect(next.agent.systemPrompt(rt.session)).not.toContain("Report notes");
});

test("история неявного Main не открывается добавленному MCP даже после fork", async () => {
  const { seed, direct, mainRef } = await import("./support/plugin-runtime.ts");
  const rt = await app.state.runtimes.get(id, wd);
  rt.beginTurn();
  app.state.log.append(id, "user", { message: userMessage("private") });
  await seed({ ...rt.profileContext(), sessionId: id }, [mainRef], [direct]);
  expect(() => rt.beginTurn()).toThrow();
  const fork = await rt.fork();
  const next = await app.state.runtimes.get(fork.id, wd);
  expect(() => next.beginTurn()).toThrow();
});

test("избранное и изменение прав соседнего профиля сохраняют явную привязку", async () => {
  const { seed, notes, mainRef } = await import("./support/plugin-runtime.ts");
  const { installed } = await import("../src/plugins/store.ts");
  const { changePlugin } = await import("../src/plugins/lifecycle.ts");
  const rt = await app.state.runtimes.get(id, wd);
  const ctx = { ...rt.profileContext(), sessionId: id };
  const other = { scope: "user" as const, id: "other" };
  await seed(ctx, [mainRef, other], [notes]);
  await rt.bindProfile(profile(rt, "main"));
  const ref = () => ({ id: "package0", expectedRevision: installed(ctx)[0]?.card.revision ?? "" });
  await changePlugin(ctx, { action: "favorite", value: true, ...ref() });
  expect(rt.displayState().profile?.status).toBe("ready");
  await changePlugin(ctx, { action: "disable", profile: other, ...ref() });
  expect(rt.displayState().profile?.status).toBe("ready");
  await changePlugin(ctx, { action: "disable", profile: mainRef, ...ref() });
  await changePlugin(ctx, { action: "enable", profile: mainRef, ...ref() });
  expect(rt.displayState().profile?.status).toBe("blocked");
});

test("испорченная запись пакета блокирует зависимый профиль, а не посторонний чат", async () => {
  const { seed, notes } = await import("./support/plugin-runtime.ts");
  const { readFileSync } = await import("node:fs");
  const { library } = await import("../src/plugins/store.ts");
  const { ProfileStore } = await import("../src/profiles/store.ts");
  const rt = await app.state.runtimes.get(id, wd);
  const ctx = { ...rt.profileContext(), sessionId: id };
  const template = builtins()[0];
  if (!template) throw Error();
  const record = new ProfileStore(env).save(wd, "project", {
    ...template.spec,
    plugins: ["pkg:package0"],
  });
  await seed(ctx, [record.ref], [notes], 1, true);
  const index = join(library(ctx), "index.json");
  const json = JSON.parse(readFileSync(index, "utf8"));
  json.entries[0].current.manifest.format = "invalid";
  writeFileSync(index, JSON.stringify(json));
  expect(resolveProfile(record, ctx).card.missing.join()).toContain("pkg:package0");
  const other = join(tmp, "second");
  mkdirSync(other);
  const second = await app.state.runtimes.get(app.state.log.create(toAbsPath(other)), other);
  second.beginTurn();
  const bundle = await second.bundle();
  for await (const _ of bundle.agent.run(second.session, { text: "go" })) {
  }
  expect(providers.get(second.id)?.requests).toHaveLength(1);
});

test("четыре холодных чата ждут MCP вне слотов ходов, обычный чат отвечает сразу", async () => {
  const { seed, direct, mainRef } = await import("./support/plugin-runtime.ts");
  const { McpManager } = await import("@luna/core");
  const rt = await app.state.runtimes.get(id, wd);
  await seed({ ...rt.profileContext(), sessionId: id }, [mainRef], [direct], 1, true);
  const gate = Promise.withResolvers<void>();
  const start = spyOn(McpManager.prototype, "start").mockImplementation(async () => {
    await gate.promise;
    return [];
  });
  const ids = [id, ...Array.from({ length: 3 }, () => app.state.log.create(toAbsPath(wd)))];
  const requests = ids.map((sid) => request(sid, "background"));
  const other = join(tmp, "other");
  mkdirSync(other);
  const ordinary = app.state.log.create(toAbsPath(other));
  try {
    for (let i = 0; i < 100 && (start.mock.calls.length < 2 || providers.size < 4); i++)
      await Bun.sleep(5);
    expect(start.mock.calls.length).toBe(2);
    expect((await request(id, "background")).status).toBe(409);
    const response = await app.request(`/sessions/${ordinary}/background`, {
      method: "POST",
      headers: { authorization: "Bearer t", "content-type": "application/json" },
      body: JSON.stringify({ workdir: other, content: "go" }),
    });
    expect(response.ok).toBe(true);
    for (let i = 0; i < 100 && !providers.get(ordinary)?.requests.length; i++) await Bun.sleep(5);
    expect(providers.get(ordinary)?.requests).toHaveLength(1);
    expect(start.mock.calls.length).toBe(2);
  } finally {
    gate.resolve();
    await Promise.allSettled(requests);
    await app.state.manager.shutdown();
    start.mockRestore();
  }
});

test("отмена при сборке бандла останавливает подготовку до запуска MCP", async () => {
  const { seed, direct, mainRef } = await import("./support/plugin-runtime.ts");
  const { McpManager } = await import("@luna/core");
  const rt = await app.state.runtimes.get(id, wd);
  await seed({ ...rt.profileContext(), sessionId: id }, [mainRef], [direct]);
  const start = spyOn(McpManager.prototype, "start").mockResolvedValue([]);
  try {
    rt.beginTurn();
    const pending = rt.bundle().catch((error: unknown) => error);
    const cancelled = rt.cancelPreparation();
    const result = await pending;
    expect(cancelled).toBe(true);
    expect(result).toBeInstanceOf(Error);
    expect(start).not.toHaveBeenCalled();
    expect(rt.cancelPreparation()).toBe(false);
  } finally {
    start.mockRestore();
  }
});
