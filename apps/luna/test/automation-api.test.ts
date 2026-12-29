import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { LunaClient } from "@luna/client";
import { cleanup, makeApp, makeEnv, type Served, serve } from "./support/server.ts";

let tmp: string,
  server: Served,
  session: string,
  client: LunaClient,
  app: ReturnType<typeof makeApp>;
beforeEach(async () => {
  const config = makeEnv("automation-api-");
  tmp = config.tmp;
  app = makeApp({ ...config.env, LUNA_AUTOMATIONS_V1: "1" });
  server = serve(app);
  client = new LunaClient({ baseUrl: server.base, token: "t" });
  session = await client.createSession(tmp);
});
afterEach(async () => {
  await server.close();
  cleanup(tmp);
});
function request(path: string, body?: unknown, id = session, method = body ? "POST" : "GET") {
  return fetch(`${server.base}/sessions/${id}/automations${path}`, {
    method,
    headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}
const content = {
  schemaVersion: 1,
  settings: {},
  permissions: [],
  dependencies: [],
  graph: {
    nodes: [
      { nodeId: "start", type: "manual", version: 1, config: {}, inputs: {} },
      {
        nodeId: "message",
        type: "notify",
        version: 1,
        config: { target: "chat", text: "Проверка" },
        inputs: {},
      },
    ],
    edges: [{ from: { nodeId: "start", port: "out" }, to: { nodeId: "message", port: "in" } }],
  },
};
const create = {
  title: "Локальная проверка",
  content,
  requestId: "create",
  baseVersion: 0,
  expectedRevision: 0,
  expectedDraftRevision: 0,
};

test("two clients publish, repeat and run once, cannot see another chat or fake an owner", async () => {
  const created = await request("/drafts", create);
  expect(created.status).toBe(200);
  const draft = (await created.json()) as {
    draftId: string;
    automationId: string;
    revision: number;
    definitionRevision: number;
  };
  const { draftId, automationId } = draft;
  const target = `/drafts/${draftId}`;
  const command = {
    automationId,
    expectedRevision: draft.definitionRevision,
    baseVersion: 0,
    expectedDraftRevision: draft.revision,
  };
  const preview = await request(`${target}/preview`, command);
  expect(preview.status).toBe(200);
  expect(await preview.json()).toMatchObject({ valid: true, executedSteps: 2, simulatedSteps: 1 });
  expect(await client.automations(session).preview(draftId, command)).toMatchObject({
    valid: true,
    executedSteps: 2,
    simulatedSteps: 1,
  });
  expect(
    app.state.log.automationStore((db) =>
      db.query("SELECT payload FROM events WHERE type='luna_notice'").all(),
    ),
  ).toEqual([]);
  expect(await (await request(`/${automationId}/runs`)).json()).toMatchObject({ runs: [] });
  const confirmation = { ...command, requestId: "publish", confirmed: true };
  const publish = await request(`${target}/publish`, confirmation);
  const repeat = await request(`${target}/publish`, confirmation);
  expect(await repeat.json()).toEqual(await publish.json());
  const stale = await request(`${target}/publish`, { ...confirmation, requestId: "other" });
  const invalid = await request("/drafts", { ...create, ownerId: "somebody" });
  expect([publish.status, stale.status, invalid.status]).toEqual([200, 409, 422]);
  const id2 = await client.createSession(tmp);
  expect((await request(`/${automationId}`, undefined, id2)).status).toBe(404);
  const input = { action: "run", requestId: "run", expectedRevision: 2 };
  const action = `/${automationId}/actions`;
  const run = await request(action, input);
  expect(run.status).toBe(200);
  expect(await (await request(action, input)).json()).toEqual(await run.json());
  const runs = (await (await request(`/${automationId}/runs`)).json()) as { runs: unknown[] };
  expect(runs.runs).toHaveLength(1);
});
test("draft can be incomplete, preview never runs arbitrary code, unconfirmed publication is rejected", async () => {
  const unsafe = {
    ...content,
    graph: { nodes: [{ ...content.graph.nodes[0], type: "code" }], edges: [] },
  };
  const response = await request("/drafts", { ...create, content: unsafe });
  expect(response.status).toBe(200);
  const d = (await response.json()) as {
    draftId: string;
    automationId: string;
    revision: number;
    definitionRevision: number;
  };
  const path = `/drafts/${d.draftId}`;
  const cmd = {
    automationId: d.automationId,
    expectedRevision: d.definitionRevision,
    baseVersion: 0,
    expectedDraftRevision: d.revision,
  };
  expect((await request(`${path}/preview`, cmd)).status).toBe(422);
  expect((await request(`${path}/publish`, { ...cmd, requestId: "p" })).status).toBe(422);
});

test("a real local trigger reaches a single persisted notice offline, without a model", async () => {
  const saved = (await (await request("/drafts", create)).json()) as {
    draftId: string;
    automationId: string;
    revision: number;
    definitionRevision: number;
  };
  const response = await request(`/drafts/${saved.draftId}/publish`, {
    automationId: saved.automationId,
    requestId: "p",
    expectedRevision: saved.definitionRevision,
    baseVersion: 0,
    expectedDraftRevision: saved.revision,
    confirmed: true,
  });
  expect(response.status).toBe(200);
  const action = `/${saved.automationId}/actions`;
  const body = { action: "run", requestId: "only", expectedRevision: 2 };
  expect((await request(action, body)).status).toBe(200);
  expect((await request(action, body)).status).toBe(200);
  for (let i = 0; i < 5; i++) await new Promise<void>((done) => setImmediate(done));
  const history = await (await request(`/${saved.automationId}/runs`)).json();
  expect(history).toMatchObject({ runs: [{ status: "ok" }] });
  const notices = app.state.log.automationStore((db) =>
    db.query("SELECT payload FROM events WHERE session_id=? AND type='luna_notice'").all(session),
  );
  expect(notices).toHaveLength(1);
  expect(JSON.stringify(notices)).toContain("Проверка");
});

test("catalog, list and resource paths reject malformed pagination and extra components", async () => {
  expect(await (await request("")).json()).toEqual({ items: [], seq: 0 });
  expect((await request("?offset=-1")).status).toBe(422);
  expect((await request("/catalog/invalid")).status).toBe(404);
  expect((await request("/drafts/bad/publish/extra", {})).status).toBe(404);
});

async function activate(graph: unknown) {
  const response = await request("/drafts", { ...create, content: { ...content, graph } });
  expect(response.status).toBe(200);
  const d = (await response.json()) as {
    automationId: string;
    draftId: string;
    revision: number;
    definitionRevision: number;
  };
  const cmd = {
    automationId: d.automationId,
    expectedDraftRevision: d.revision,
    expectedRevision: d.definitionRevision,
    baseVersion: 0,
  };
  const review = await (await request(`/drafts/${d.draftId}/validate`, cmd)).json();
  expect(review).toMatchObject({ issues: [], valid: true });
  const pub = await request(`/drafts/${d.draftId}/publish`, {
    ...cmd,
    requestId: "publish",
    confirmed: true,
  });
  expect(pub.status).toBe(200);
  return d.automationId;
}
const edge = (a: string, b: string, port = "out") => ({
  from: { nodeId: a, port },
  to: { nodeId: b, port: "in" },
});
test("ten inputs, one filtered, one batch continuation, one chat notice", async () => {
  const id = await activate({
    nodes: [
      content.graph.nodes[0],
      {
        nodeId: "select",
        type: "if",
        version: 1,
        config: {},
        inputs: { condition: { kind: "field", nodeId: "start", field: "pass" } },
      },
      { nodeId: "batch", type: "collect", version: 1, config: {}, inputs: {} },
      content.graph.nodes[1],
    ],
    edges: [edge("start", "select"), edge("select", "batch", "yes"), edge("batch", "message")],
  });
  const res = await request(`/${id}/actions`, {
    action: "run",
    expectedRevision: 2,
    requestId: "one",
    items: Array.from({ length: 10 }, (_, n) => ({ id: String(n), fields: { pass: n !== 3 } })),
  });
  expect(res.status).toBe(200);
  for (let i = 0; i < 10; i++) await new Promise<void>((done) => setImmediate(done));
  const read = (sql: string) => app.state.log.automationStore((db) => db.query(sql).all());
  expect(read("SELECT count,state FROM automation_groups")).toEqual([{ count: 9, state: "sent" }]);
  expect(read("SELECT payload FROM events WHERE type='luna_notice'")).toHaveLength(1);
});

test("planner emits the same local signal twice, only one run executes", async () => {
  const id = await activate({
    nodes: [
      { ...content.graph.nodes[0], type: "signal", config: { name: "build" } },
      content.graph.nodes[1],
    ],
    edges: content.graph.edges,
  });
  const { state } = app;
  const event = { name: "build", id: "revision 4", text: "done" };
  // D9.3 must neither acknowledge nor queue events for a disabled owner.
  const { automations, ...disabled } = state;
  expect(automations).toBeDefined();
  expect(state.planner.emitEvent(disabled, session, event)).toBe(0);
  expect(await (await request(`/${id}/runs`)).json()).toMatchObject({ runs: [] });
  expect(state.planner.emitEvent(state, session, event)).toBe(1);
  expect(state.planner.emitEvent(state, session, event)).toBe(0);
  for (let i = 0; i < 3; i++) await new Promise<void>((done) => setImmediate(done));
  expect(await (await request(`/${id}/runs`)).json()).toMatchObject({ runs: [{ status: "ok" }] });
});
const block = (nodeId: string, type: string, config: unknown = {}) => ({
  nodeId,
  type,
  config,
  inputs: {},
  version: 1,
});
test("a local reminder still fires with no heavy slot available", async () => {
  const slots = spyOn(app.state.planner, "automationSlots").mockReturnValue(0);
  try {
    await activate({
      nodes: [block("start", "delay", { seconds: 2 }), content.graph.nodes[1]],
      edges: content.graph.edges,
    });
    app.state.planner.tick(app.state, Date.now() + 2100);
    for (let t = 0; t < 10; t++) await new Promise<void>((done) => setImmediate(done));
    const notices = app.state.log.automationStore((db) =>
      db.query("SELECT payload FROM events WHERE type='luna_notice'").all(),
    );
    expect(notices).toHaveLength(1);
  } finally {
    slots.mockRestore();
  }
});
async function countNotices(id: string) {
  const res = await request(`/${id}/actions`, {
    requestId: "run",
    expectedRevision: 2,
    action: "run",
  });
  expect(res.status).toBe(200);
  for (let t = 0; t < 10; t++) await new Promise<void>((done) => setImmediate(done));
  return app.state.log.automationStore((db) =>
    db.query("SELECT payload FROM events WHERE type='luna_notice'").all(session),
  );
}
for (const [mode, count] of [
  ["all", 1],
  ["first", 1],
  ["each", 2],
] as const)
  test(`parallel joins send the expected total: ${mode}`, async () => {
    const id = await activate({
      nodes: [
        content.graph.nodes[0],
        block("fork", "parallel", { branches: ["a", "b"] }),
        block("a", "transform"),
        block("b", "transform"),
        block("merge", "join", { mode }),
        content.graph.nodes[1],
      ],
      edges: [
        edge("start", "fork"),
        edge("fork", "a", "a"),
        edge("fork", "b", "b"),
        edge("a", "merge"),
        edge("b", "merge"),
        edge("merge", "message"),
      ],
    });
    expect(await countNotices(id)).toHaveLength(count);
  });
test("repeat invokes the body three times and exit once", async () => {
  const id = await activate({
    nodes: [
      content.graph.nodes[0],
      block("loop", "loop", { kind: "repeat", count: 3 }),
      block("body", "notify", { text: "Body" }),
      content.graph.nodes[1],
    ],
    edges: [edge("start", "loop"), edge("loop", "body", "body"), edge("loop", "message", "done")],
  });
  expect(await countNotices(id)).toHaveLength(4);
});
test("first successful branch cancels a sleeping sibling without waiting", async () => {
  const id = await activate({
    nodes: [
      content.graph.nodes[0],
      block("fork", "parallel", { branches: ["a", "b"] }),
      block("a", "wait", { seconds: 30 }),
      block("b", "transform"),
      block("merge", "join", { mode: "first" }),
      content.graph.nodes[1],
    ],
    edges: [
      edge("start", "fork"),
      edge("fork", "a", "a"),
      edge("fork", "b", "b"),
      edge("a", "merge"),
      edge("b", "merge"),
      edge("merge", "message"),
    ],
  });
  expect(await countNotices(id)).toHaveLength(1);
  expect(await (await request(`/${id}/runs`)).json()).toMatchObject({ runs: [{ status: "ok" }] });
  expect(
    app.state.log.automationStore((db) => db.query("SELECT * FROM automation_waits").all()),
  ).toHaveLength(0);
});

test("offline local file is read, bound and written once, even across a duplicate request", async () => {
  const { writeFileSync, readFileSync, existsSync } = await import("node:fs");
  writeFileSync(`${tmp}/input.txt`, "Привет от Луны");
  const id = await activate({
    nodes: [
      content.graph.nodes[0],
      block("read", "read", { path: "input.txt" }),
      {
        ...block("save", "write", { path: "output.txt" }),
        inputs: { text: { kind: "field", nodeId: "read", field: "text" } },
      },
    ],
    edges: [edge("start", "read"), edge("read", "save")],
  });
  const path = `/${id}/actions`;
  const req = { requestId: "one", expectedRevision: 2, action: "run" };
  expect((await request(path, req)).status).toBe(200);
  expect((await request(path, req)).status).toBe(200);
  // Переименование файла опережает фиксацию квитанции и завершение запуска.
  const api = client.automations(session);
  for (let t = 0; t < 200; t++) {
    const [run] = await api.runs(id);
    if (run?.finishedAt != null) break;
    await Bun.sleep(5);
  }
  expect(existsSync(`${tmp}/output.txt`)).toBe(true);
  expect(readFileSync(`${tmp}/output.txt`, "utf8")).toBe("Привет от Луны");
  expect(await (await request(`/${id}/runs`)).json()).toMatchObject({ runs: [{ status: "ok" }] });
});

test("a project deny added after publication applies to a manual run", async () => {
  const { mkdirSync, writeFileSync, existsSync } = await import("node:fs");
  const id = await activate({
    nodes: [content.graph.nodes[0], block("w", "write", { path: "disabled.txt", text: "text" })],
    edges: [edge("start", "w")],
  });
  mkdirSync(`${tmp}/.luna`, { recursive: true });
  writeFileSync(`${tmp}/.luna/permissions.toml`, 'deny = ["write_file:disabled.txt"]');
  await countNotices(id);
  for (let n = 0; n < 100; n++) {
    const { runs } = (await (await request(`/${id}/runs`)).json()) as {
      runs: { status: string }[];
    };
    if (!["running", "ready"].includes(runs[0]?.status ?? "")) break;
    await Bun.sleep(5);
  }
  expect(existsSync(`${tmp}/disabled.txt`)).toBe(false);
});
test("a folder is observed on shared deadlines, only a stable new file fires", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  mkdirSync(`${tmp}/box`, { recursive: true });
  const id = await activate({
    nodes: [
      block("start", "file", { folder: "box", pattern: "*.txt", intervalSeconds: 10 }),
      content.graph.nodes[1],
    ],
    edges: content.graph.edges,
  });
  const { state } = app;
  const tick = async () => {
    state.log.automationStore((db) =>
      db.run("UPDATE automation_wakes SET at=? WHERE kind='schedule'", [Date.now() - 1]),
    );
    state.planner.wake(state);
    for (let n = 0; n < 10; n++) await Bun.sleep(4);
  };
  state.planner.start(state);
  await tick();
  writeFileSync(`${tmp}/box/new.txt`, "Данные");
  await tick();
  await tick();
  await tick();
  expect(await (await request(`/${id}/runs`)).json()).toMatchObject({ runs: [{ status: "ok" }] });
});
test("strict collection holds a partial group when a required value is missing", async () => {
  const id = await activate({
    nodes: [
      content.graph.nodes[0],
      {
        ...block("check", "if"),
        inputs: { condition: { kind: "field", nodeId: "start", field: "pass" } },
      },
      block("batch", "collect", { strict: true }),
      content.graph.nodes[1],
    ],
    edges: [edge("start", "check"), edge("check", "batch", "yes"), edge("batch", "message")],
  });
  const res = await request(`/${id}/actions`, {
    action: "run",
    expectedRevision: 2,
    requestId: "one",
    items: Array.from({ length: 10 }, (_, n) => ({
      id: String(n),
      fields: n === 8 ? {} : { pass: true },
    })),
  });
  expect(res.status).toBe(200);
  for (let t = 0; t < 10; t++) await new Promise<void>((done) => setImmediate(done));
  const get = (sql: string) => app.state.log.automationStore((db) => db.query(sql).all());
  expect(get("SELECT count,state,failed FROM automation_groups")).toEqual([
    { count: 9, state: "hold", failed: 1 },
  ]);
  expect(get("SELECT * FROM events WHERE type='luna_notice'")).toHaveLength(0);
});
test("a filtered branch cannot leave its sibling waiting for join", async () => {
  const id = await activate({
    nodes: [
      content.graph.nodes[0],
      block("fork", "parallel", { branches: ["a", "b"] }),
      { ...block("a", "filter"), inputs: { condition: { kind: "literal", value: false } } },
      block("b", "transform"),
      block("merge", "join"),
      content.graph.nodes[1],
    ],
    edges: [
      edge("start", "fork"),
      edge("fork", "a", "a"),
      edge("fork", "b", "b"),
      edge("a", "merge"),
      edge("b", "merge"),
      edge("merge", "message"),
    ],
  });
  expect(await countNotices(id)).toHaveLength(1);
});
test("client loads catalog, current version, per-step history and stats without a provider", async () => {
  const api = client.automations(session);
  expect(await api.available()).toBeTrue();
  expect((await api.catalog()).some((c) => c.type === "interval")).toBeTrue();
  const id = await activate(content.graph);
  expect((await api.details(id)).definition.title).toEqual(create.title);
  expect((await api.versions(id)).length).toBe(1);
  const result = await api.action(id, { action: "run", expectedRevision: 2, requestId: "one" });
  expect(result.ok).toBeTrue();
  await new Promise<void>((done) => setImmediate(done));
  expect(await api.runs(id)).toMatchObject([{ status: "ok" }]);
  const records = await request(`/${id}/history`);
  expect(records.status).toBe(200);
  expect(((await records.json()) as { items: unknown[] }).items).toHaveLength(2);
  expect(await (await request(`/${id}/stats`)).json()).toMatchObject({ runs: 1 });
});

test("saving into a watched folder does not trigger the same rule again", async () => {
  const { mkdirSync, writeFileSync, existsSync } = await import("node:fs");
  mkdirSync(`${tmp}/box`);
  const id = await activate({
    nodes: [
      block("start", "file", { folder: "box", pattern: "*.txt", intervalSeconds: 10 }),
      block("save", "write", { path: "box/out.txt", text: "generated" }),
    ],
    edges: [edge("start", "save")],
  });
  const { state } = app;
  const tick = async () => {
    state.log.automationStore((db) =>
      db.run("UPDATE automation_wakes SET at=? WHERE kind='schedule'", [Date.now() - 1]),
    );
    state.planner.wake(state);
    await Bun.sleep(55);
  };
  state.planner.start(state);
  await tick();
  writeFileSync(`${tmp}/box/source.txt`, "data");
  for (let i = 0; i < 6; i++) await tick();
  expect(existsSync(`${tmp}/box/out.txt`)).toBe(true);
  expect(await (await request(`/${id}/runs`)).json()).toMatchObject({ runs: [{ status: "ok" }] });
});

test("invalid calculate input fails instead of reaching delivery", async () => {
  const id = await activate({
    nodes: [
      content.graph.nodes[0],
      block("numbers", "calculate", { value: "not numeric" }),
      content.graph.nodes[1],
    ],
    edges: [edge("start", "numbers"), edge("numbers", "message")],
  });
  await countNotices(id);
  await Bun.sleep(50);
  expect(await (await request(`/${id}/runs`)).json()).toMatchObject({
    runs: [{ status: "failed" }],
  });
});
test("successful collection continues only through its normal output", async () => {
  const id = await activate({
    nodes: [
      content.graph.nodes[0],
      block("batch", "collect"),
      content.graph.nodes[1],
      block("failure", "notify", { target: "chat", text: "error path" }),
    ],
    edges: [edge("start", "batch"), edge("batch", "message"), edge("batch", "failure", "error")],
  });
  const notices = await countNotices(id);
  expect(notices).toHaveLength(1);
  expect(JSON.stringify(notices)).not.toContain("error path");
});
test("an absent grouping key keeps all strict batches of that node on hold", async () => {
  const id = await activate({
    nodes: [
      content.graph.nodes[0],
      {
        ...block("batch", "collect", { strict: true }),
        inputs: { key: { kind: "field", nodeId: "start", field: "city" } },
      },
      content.graph.nodes[1],
    ],
    edges: [edge("start", "batch"), edge("batch", "message")],
  });
  const res = await request(`/${id}/actions`, {
    action: "run",
    expectedRevision: 2,
    requestId: "missing-key",
    items: [
      { id: "1", fields: { city: "A" } },
      { id: "2", fields: {} },
      { id: "3", fields: { city: "B" } },
    ],
  });
  expect(res.status).toBe(200);
  for (let t = 0; t < 10; t++) await new Promise<void>((done) => setImmediate(done));
  const get = (sql: string) => app.state.log.automationStore((db) => db.query(sql).all());
  expect(get("SELECT * FROM events WHERE type='luna_notice'")).toHaveLength(0);
  expect(get("SELECT state FROM automation_groups WHERE state='hold' AND count=1")).toHaveLength(2);
});
test("strict keyed collection holds a partial group when a required value is missing", async () => {
  const id = await activate({
    nodes: [
      content.graph.nodes[0],
      {
        ...block("check", "if"),
        inputs: { condition: { kind: "field", nodeId: "start", field: "pass" } },
      },
      {
        ...block("batch", "collect", { strict: true }),
        inputs: { key: { kind: "field", nodeId: "start", field: "city" } },
      },
      content.graph.nodes[1],
    ],
    edges: [edge("start", "check"), edge("check", "batch", "yes"), edge("batch", "message")],
  });
  const res = await request(`/${id}/actions`, {
    action: "run",
    expectedRevision: 2,
    requestId: "one",
    items: Array.from({ length: 10 }, (_, n) => ({
      id: String(n),
      fields: n === 8 ? { city: "A" } : { pass: true, city: "A" },
    })),
  });
  expect(res.status).toBe(200);
  for (let t = 0; t < 10; t++) await new Promise<void>((done) => setImmediate(done));
  const get = (sql: string) => app.state.log.automationStore((db) => db.query(sql).all());
  expect(get("SELECT count,state,failed FROM automation_groups")).toEqual([
    { count: 9, state: "hold", failed: 1 },
  ]);
  expect(get("SELECT * FROM events WHERE type='luna_notice'")).toHaveLength(0);
  const group = ((await (await request(`/${id}/groups`)).json()) as { items: { id: string }[] })
    .items[0];
  if (!group) throw Error("missing held group");
  const resolve = `/${id}/groups/${group.id}`;
  const release = { action: "partial", version: 1, confirmed: true };
  expect((await request(resolve, { ...release, confirmed: false })).status).toBe(422);
  expect((await request(resolve, { ...release, version: 2 })).status).toBe(409);
  expect((await request(resolve, release, await client.createSession(tmp))).status).toBe(404);
  expect((await request(resolve, release)).status).toBe(200);
  expect((await request(resolve, release)).status).toBe(409);
  for (let t = 0; t < 10; t++) await new Promise<void>((done) => setImmediate(done));
  expect(get("SELECT * FROM events WHERE type='luna_notice'")).toHaveLength(1);
});
test("preview of a filtered branch cannot leave its sibling waiting for join", async () => {
  const id = await activate({
    nodes: [
      content.graph.nodes[0],
      block("fork", "parallel", { branches: ["a", "b"] }),
      { ...block("a", "filter"), inputs: { condition: { kind: "literal", value: false } } },
      block("b", "transform"),
      block("merge", "join"),
      content.graph.nodes[1],
    ],
    edges: [
      edge("start", "fork"),
      edge("fork", "a", "a"),
      edge("fork", "b", "b"),
      edge("a", "merge"),
      edge("b", "merge"),
      edge("merge", "message"),
    ],
  });
  const response = await request(`/${id}/debug`, {
    version: 1,
    action: "run",
    input: { id: "one", version: 1, fields: {} },
  });
  expect(await response.json()).toMatchObject({
    steps: expect.arrayContaining([
      expect.objectContaining({ nodeId: "message", simulated: true }),
    ]),
  });
});
test("legacy runs endpoint hides expired history and obsolete grants", async () => {
  const id = await activate(content.graph);
  await countNotices(id);
  const runs = async () =>
    ((await (await request(`/${id}/runs`)).json()) as { runs: unknown[] }).runs;
  expect(await runs()).toHaveLength(1);
  app.state.log.automationStore((db) =>
    db.run("UPDATE automation_runs SET finishedAt=1 WHERE automationId=?", [id]),
  );
  expect(await runs()).toHaveLength(0);
  app.state.log.automationStore((db) =>
    db.run(
      "UPDATE automation_runs SET finishedAt=?,grantRevision=grantRevision+1 WHERE automationId=?",
      [Date.now(), id],
    ),
  );
  expect(await runs()).toHaveLength(0);
});
for (const named of [false, true])
  test(`a reusable block keeps pinned fields after library change (expression=${named})`, async () => {
    const draft = {
      name: "Текст",
      icon: "note",
      description: "repeatable",
      category: "Мои",
      scope: "project",
      favorite: false,
      dependencies: [],
      inputs: [{ name: "in", nodeId: "format", port: "in" }],
      outputs: [
        { name: "out", nodeId: "format", port: "out" },
        { name: "summary", nodeId: "format", port: "text" },
      ],
      source: {
        kind: "graph",
        graph: { nodes: [block("format", "template", { text: "first" })], edges: [] },
      },
    };
    const saved = await request("/library/publish", { draft, confirmed: true });
    expect(saved.status).toBe(200);
    const ref = (await saved.json()) as { blockId: string; digest: string; version: number };
    const key = `block.${ref.blockId}.${ref.digest}`;
    const cards = await client.automations(session).catalog();
    expect(cards.filter((c) => c.type === key)).toHaveLength(1);
    expect(cards.find((c) => c.type === key)?.unavailable).toBeUndefined();
    const id = await activate({
      nodes: [
        content.graph.nodes[0],
        block("format", key),
        {
          ...block("finish", "notify", { target: "chat" }),
          inputs: {
            text: named
              ? { kind: "expression", text: '{{format.summary}} {{["format"].summary}}' }
              : { kind: "field", nodeId: "format", field: "text" },
          },
        },
      ],
      edges: [edge("start", "format"), edge("format", "finish")],
    });
    draft.source.graph.nodes = [block("format", "template", { text: "second" })];
    expect(
      (await request("/library/publish", { draft, previous: ref, confirmed: true })).status,
    ).toBe(200);
    const notices = await countNotices(id);
    expect(JSON.stringify(notices)).toContain(named ? "first first" : "first");
    expect(JSON.stringify(notices)).not.toContain("second");
  });

test("service blocks are registered but an unbound connection cannot publish or send", async () => {
  const cards = await client.automations(session).catalog();
  for (const name of ["request", "email", "calendar"])
    expect(cards.find((c) => c.type === name)).toMatchObject({ type: name, requires: ["network"] });
  expect(cards.find((c) => c.type === "request")?.unavailable).toBeUndefined();
  const graph = {
    nodes: [
      content.graph.nodes[0],
      block("external", "request", { ref: { id: "none", revision: "old" } }),
    ],
    edges: [edge("start", "external")],
  };
  const response = await request("/drafts", { ...create, content: { ...content, graph } });
  const draft = (await response.json()) as {
    draftId: string;
    automationId: string;
    revision: number;
    definitionRevision: number;
  };
  const result = await request(`/drafts/${draft.draftId}/validate`, {
    automationId: draft.automationId,
    expectedDraftRevision: draft.revision,
    expectedRevision: draft.definitionRevision,
    baseVersion: 0,
  });
  expect(await result.json()).toMatchObject({
    valid: false,
    issues: [{ nodeId: "external", code: "unavailable_block" }],
  });
  expect((await request("/catalog/refresh", { type: "missing", confirmed: true })).status).toBe(
    422,
  );
});

test("library expressions resolve an inner label before assigning private node ids", async () => {
  const draft = {
    name: "Два шага",
    icon: "note",
    description: "steps",
    category: "Мои",
    scope: "project",
    favorite: false,
    dependencies: [],
    inputs: [{ name: "in", nodeId: "first", port: "in" }],
    outputs: [{ name: "out", nodeId: "second", port: "out" }],
    source: {
      kind: "graph",
      graph: {
        nodes: [
          { ...block("first", "template", { text: "hello" }), label: "Earlier" },
          {
            ...block("second", "template"),
            inputs: { text: { kind: "expression", text: "{{Earlier.text}}" } },
          },
        ],
        edges: [edge("first", "second")],
      },
    },
  };
  const saved = await request("/library/publish", { draft, confirmed: true });
  expect(saved.status).toBe(200);
  const ref = (await saved.json()) as { blockId: string; digest: string };
  const id = await activate({
    nodes: [
      content.graph.nodes[0],
      block("call", `block.${ref.blockId}.${ref.digest}`),
      {
        ...block("finish", "notify", { target: "chat" }),
        inputs: { text: { kind: "field", nodeId: "call", field: "text" } },
      },
    ],
    edges: [edge("start", "call"), edge("call", "finish")],
  });
  expect(JSON.stringify(await countNotices(id))).toContain("hello");
});

test("a confirmed block upgrade stages selected drafts only in the owning session", async () => {
  const sdk = client.automations(session);
  const draft = {
    name: "Сумма",
    description: "Сложить",
    icon: "plus",
    category: "Данные",
    scope: "project",
    favorite: true,
    inputs: [],
    outputs: [],
    dependencies: [],
    source: { kind: "description" },
  } as const;
  const publishBlock = async (description: string, previous?: unknown) => {
    const result = await request("/library/publish", {
      draft: { ...draft, description },
      confirmed: true,
      previous,
    });
    expect(result.status).toBe(200);
    return (await result.json()) as import("@luna/protocol").BlockRef;
  };
  const v1 = await publishBlock("Сложить");
  const v2 = await publishBlock("Сложить два числа", v1);
  const created = await request("/drafts", {
    ...create,
    content: {
      ...content,
      dependencies: [v1],
      graph: { nodes: [block("sum", `block.${v1.blockId}.${v1.digest}`)], edges: [] },
    },
  });
  expect(created.status).toBe(200);
  const { automationId, draftId } = (await created.json()) as {
    automationId: string;
    draftId: string;
  };
  const rev = {
    automationId,
    expectedDraftId: draftId,
    expectedRevision: 1,
    expectedDraftRevision: 1,
  };
  const body = {
    ref: v2,
    automationIds: [automationId],
    confirmed: true as const,
    requestId: "upgrade1",
    revisions: [rev],
  };
  const path = "/library/upgrade";
  expect((await request(path, { ...body, confirmed: false })).status).toBe(422);
  expect((await request(path, body, await client.createSession(tmp))).status).toBe(404);
  expect(
    (
      await request(path, {
        ...body,
        automationIds: [automationId, "missing"],
        revisions: [rev, { ...rev, automationId: "missing" }],
      })
    ).status,
  ).toBe(404);
  expect(
    (
      await request(path, {
        ...body,
        revisions: [{ ...rev, expectedDraftId: null, expectedDraftRevision: 0 }],
      })
    ).status,
  ).toBe(409);
  expect(
    (await request(path, { ...body, revisions: [{ ...rev, expectedRevision: 3 }] })).status,
  ).toBe(409);
  expect(
    (await request(path, { ...body, revisions: [{ ...rev, expectedDraftId: "another" }] })).status,
  ).toBe(409);
  expect(await sdk.blockUsages(v1)).toEqual([automationId]);
  const changed = await sdk.proposeUpgrade(body);
  expect(changed[0]?.content.dependencies).toEqual([v2]);
  expect(changed[0]?.content.graph.nodes[0]).toMatchObject({
    type: `block.${v2.blockId}.${v2.digest}`,
    version: 2,
  });
  expect(await sdk.blockUsages(v2)).toEqual([automationId]);
  const seq = app.state.automations?.events.seq(session);
  expect(await sdk.proposeUpgrade(body)).toEqual(changed);
  expect(app.state.automations?.events.seq(session)).toBe(seq);
  expect((await request(path, { ...body, ref: v1 })).status).toBe(409);
  expect((await sdk.details(automationId)).draft?.revision).toBe(2);
});
