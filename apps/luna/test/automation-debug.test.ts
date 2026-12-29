import { afterEach, expect, test } from "bun:test";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AutomationRunner,
  AutomationRuns,
  AutomationStoreError,
  EventLog,
  FakeProvider,
  type ScriptItem,
  toAbsPath,
} from "@luna/core";
import type { AutomationDraft, AutomationVersion } from "@luna/protocol";
import { Hono } from "hono";
import { shutdown } from "../src/server/app.ts";
import { createBudget } from "../src/server/automation/budgets.ts";
import { extensionDefinitions } from "../src/server/automation/catalog.ts";
import { AutomationDebug } from "../src/server/automation/debug.ts";
import { automationDebugRoutes } from "../src/server/automation/debug-routes.ts";
import { blockLibrary, pack } from "../src/server/automation/library.ts";
import { automationInbox, automationSource } from "../src/server/automation/sources.ts";
import { version as fileVersion } from "../src/server/events/files-workspace.ts";
import { cleanup, makeApp, makeEnv, seed } from "./support/server.ts";

const run = {
  sessionId: "s",
  automationId: "a",
  runId: "r",
  version: 1,
  grantId: "g",
  grantRevision: 1,
  trigger: { nodeId: "start", type: "manual" as const },
};
const content: AutomationVersion = {
  schemaVersion: 1,
  settings: {},
  permissions: [],
  dependencies: [],
  graph: {
    nodes: [
      { nodeId: "start", type: "manual", version: 1, config: {}, inputs: {} },
      { nodeId: "send", type: "notify", version: 1, config: { text: "demo" }, inputs: {} },
    ],
    edges: [{ from: { nodeId: "start", port: "out" }, to: { nodeId: "send", port: "in" } }],
  },
};
const input = { id: "x", version: 1, fields: { text: "ok", secret: "LEAK" } };
let log: EventLog;
let debug: AutomationDebug;
afterEach(() => {
  debug?.stop();
  log?.close();
});
function setup() {
  log = new EventLog(":memory:");
  log.create(toAbsPath("/tmp"), { id: "s" });
  const db = log.automationStore((db) => db);
  const runs = new AutomationRuns(db);
  const runner = new AutomationRunner(runs, { now: () => 1, authorize: () => true });
  let allowed = true;
  const version = structuredClone(content);
  const ctx = { ...run, content: version, active: () => allowed, now: () => 1 };
  debug = new AutomationDebug({ log, runner, runs, changed: () => {} });
  return {
    runs,
    runner,
    ctx,
    db,
    revoke: () => {
      allowed = false;
    },
  };
}
test("проверка, до шага, один шаг, закрепление, смена получателя и выход", async () => {
  const { runs, ctx, db } = setup();
  const before = db.query("SELECT * FROM events").all().length;
  const check = await debug.preview({ action: "check" }, ctx);
  expect(check.steps).toHaveLength(0);
  const start = await debug.preview({ action: "until", target: "send", input }, ctx);
  expect(start.steps.map((s) => s.nodeId)).toEqual(["start"]);
  expect(start.status).toBe("paused");
  const end = await debug.preview({ action: "step", id: start.id }, ctx);
  expect(end.steps.at(-1)).toMatchObject({ nodeId: "send", simulated: true });
  expect(JSON.stringify(end)).not.toContain("LEAK");
  await debug.preview({ action: "pin", id: start.id, target: "start" }, ctx);
  await debug.preview({ action: "exit", id: start.id }, ctx);
  await expect(debug.preview({ action: "step", id: start.id }, ctx)).rejects.toThrow();
  const pinned = await debug.preview({ action: "step", sample: "start" }, ctx);
  expect(pinned.steps[0]?.value).toEqual({ text: "ok" });
  const target = ctx.content.graph.nodes.at(-1);
  if (!target) throw Error();
  target.config.recipient = { kind: "recipient", ref: "other" };
  await expect(debug.preview({ action: "step", sample: "start" }, ctx)).rejects.toThrow();
  expect([
    Number(!!runs.run(start.id)),
    db.query("SELECT * FROM events").all().length - before,
    db.query("SELECT * FROM automation_runs").all().length,
    Number(!!runs.run(pinned.id)),
    check.steps.length,
  ]).toEqual([0, 0, 0, 0, 0]);
});
function contractPreview() {
  const { ctx, revoke } = setup();
  const edge = (from: string, to: string, port = "out") => ({
    from: { nodeId: from, port },
    to: { nodeId: to, port: "in" },
  });
  const amount = { kind: "field" as const, nodeId: "step2", field: "amount" };
  ctx.content.graph = {
    nodes: [
      {
        nodeId: "step1",
        type: "file",
        version: 1,
        config: { folder: ".", pattern: "*.pdf" },
        inputs: {},
      },
      {
        nodeId: "step2",
        type: "read",
        version: 1,
        config: { sourceId: "step1", extract: "amount" },
        inputs: {},
      },
      {
        nodeId: "step3",
        type: "if",
        version: 1,
        config: {},
        inputs: { condition: { kind: "expression", text: "{{step2.amount > 500000}}" } },
      },
      {
        nodeId: "step4",
        type: "approval",
        version: 1,
        config: {
          prompt: "Подтвердить сумму договора?",
          fields: [{ name: "amount", type: "number", editable: false }],
        },
        inputs: { amount },
      },
      {
        nodeId: "step5",
        type: "records",
        version: 1,
        config: { table: "Договоры", operation: "upsert" },
        inputs: { key: { kind: "field", nodeId: "step1", field: "path" }, value: amount },
      },
    ],
    edges: [
      edge("step1", "step2"),
      edge("step2", "step3"),
      edge("step3", "step4", "yes"),
      edge("step3", "step5", "no"),
    ],
  };
  const preview = (fields: Record<string, string | number>) =>
    debug.preview(
      { action: "run", source: "step1", input: { id: "example", fields } },
      {
        ...ctx,
        read: async () => {
          throw Error("Проба не должна читать файл");
        },
      },
    );
  return { preview, revoke };
}

test("Сумма договора: 720 000 ₽ в примере ведут на согласование без файла", async () => {
  const { preview } = contractPreview();
  const result = await preview({ amount: 720000 });
  expect(result.status).toBe("ok");
  expect(result.steps.map((s) => s.nodeId)).toEqual(["step1", "step2", "step3", "step4"]);
  expect(result.steps[1]).toMatchObject({
    simulated: true,
    value: { amount: 720000, kopecks: 72000000, overMillion: false },
  });
  expect(result.steps[3]).toMatchObject({
    simulated: true,
    value: { decision: "approved", amount: 720000 },
  });
});

test("Сумма договора: ровно 500 000 ₽ идут в таблицу без записи и открытия пути", async () => {
  const { preview } = contractPreview();
  const path = "Пример.pdf";
  const result = await preview({ amount: 500000, path });
  expect(result.status).toBe("ok");
  expect(result.steps.map((s) => s.nodeId)).toEqual(["step1", "step2", "step3", "step5"]);
  expect(result.steps[3]).toMatchObject({
    simulated: true,
    value: { key: path, value: 500000, saved: false },
  });
});

test("Сумма договора: текст примера, копейки, ошибочный ввод и отзыв доступа", async () => {
  const { preview, revoke } = contractPreview();
  const result = await preview({ text: "Сумма: 1 000 000,01 ₽" });
  expect(result.steps[1]?.value).toEqual({
    amount: 1000000.01,
    kopecks: 100000001,
    overMillion: true,
  });
  await expect(preview({ path: "Пример.pdf" })).rejects.toMatchObject({
    status: 422,
    nodeId: "step2",
  });
  await expect(preview({ amount: "ошибка" })).rejects.toMatchObject({
    status: 422,
    nodeId: "step2",
  });
  revoke();
  await expect(preview({ amount: 720000 })).rejects.toMatchObject({ status: 409 });
});

test("закрепление join.first сохраняет ответ победителя после прихода второй ветки", async () => {
  const { ctx } = setup();
  const graph = ctx.content.graph;
  graph.nodes.push(
    { nodeId: "fork", type: "parallel", version: 1, config: { branches: ["a", "b"] }, inputs: {} },
    { nodeId: "a", type: "template", version: 1, config: { text: "Первый" }, inputs: {} },
    { nodeId: "b", type: "template", version: 1, config: { text: "Второй" }, inputs: {} },
    { nodeId: "join", type: "join", version: 1, config: { mode: "first" }, inputs: {} },
  );
  const edge = (from: string, to: string, port = "out") => ({
    from: { nodeId: from, port },
    to: { nodeId: to, port: "in" },
  });
  graph.edges = [
    edge("start", "fork"),
    edge("fork", "a", "a"),
    edge("fork", "b", "b"),
    edge("a", "join"),
    edge("b", "join"),
    edge("join", "send"),
  ];
  const trial = await debug.preview({ action: "run" }, ctx);
  const arrivals = trial.steps.filter((s) => s.nodeId === "join");
  expect(arrivals).toHaveLength(2);
  expect(arrivals[0]?.value).toMatchObject({ values: [{ a: { text: "Первый" } }] });
  expect(arrivals[1]?.value).toBeNull();
  await debug.preview({ action: "pin", id: trial.id, target: "join" }, ctx);
  const next = await debug.preview({ action: "step", sample: "join" }, ctx);
  expect(next.steps[0]?.value).toEqual(arrivals[0]?.value);
});

test("живая аренда, ровно один шаг, отмена и отзыв прав", async () => {
  const { ctx, runs, runner, revoke } = setup();
  runner.start(
    run,
    ["a", "b"].map((stepId) => ({ stepId, nodeId: "start", input })),
  );
  const control = (action: "pause" | "step" | "resume" | "cancel") =>
    debug.control({ runId: "r", action, version: 1 }, ctx);
  control("pause");
  control("step");
  const lease = runner.claim(1, "one");
  if (!lease) throw Error();
  expect(lease.step.input).toEqual(input);
  expect(runner.claim(1, "two")).toBeNull();
  expect(runner.isCurrent(lease)).toBeTrue();
  runner.commitStep(lease, { status: "succeeded" });
  expect(runs.run("r")?.status).toBe("paused");
  control("resume");
  const next = runner.claim(1, "two");
  control("cancel");
  await Promise.resolve();
  expect(next?.signal.aborted).toBeTrue();
  expect(runs.run("r")?.status).toBe("cancelled");
  revoke();
  expect(() => control("resume")).toThrow();
});
test("повторяет выбранную ошибку ровно один раз, проверяет версию, сохраняет связь", () => {
  const { ctx, runner, runs } = setup();
  runner.start(run, [
    { nodeId: "start", stepId: "1", input },
    { nodeId: "start", stepId: "2", input: { ...input, id: "y" } },
  ]);
  for (const status of ["failed", "succeeded"] as const) {
    const lease = runner.claim(1, "w");
    if (!lease) throw Error();
    runner.commitStep(lease, { status });
  }
  const retry = (item: typeof input) =>
    debug.control({ action: "retry", version: 1, runId: "r", items: [item] }, ctx);
  expect(() => retry({ ...input, id: "y" })).toThrow();
  expect(() => retry({ ...input, version: 2 })).toThrow();
  expect(() => retry({ ...input, fields: { text: "changed", secret: "other" } })).toThrow();
  const next = retry(input);
  expect(next.parentRunId).toBe("r");
  expect(runs.run(next.runId)?.total).toBe(1);
  expect(() => retry(input)).toThrow();
  expect(log.automationHistory().parent(next.runId)).toBe("r");
});
test("точка остановки, повторное разрешение чтения, устаревшая проба", async () => {
  const { ctx, revoke } = setup();
  const step = await debug.preview({ action: "run", breakpoints: ["send"] }, ctx);
  expect(step.next).toBe("send");
  expect((await debug.preview({ action: "resume", id: step.id }, ctx)).status).toBe("ok");
  const req = { action: "run" as const, source: "start", read: { ref: "x", version: "1" } };
  await expect(debug.preview(req, ctx)).rejects.toThrow();
  await expect(
    debug.preview(req, {
      ...ctx,
      read: async () => {
        revoke();
        return { ...input, sourceId: "start" };
      },
    }),
  ).rejects.toThrow();
});

test("локальные HTTP-обработчики читают текущий запуск, ограничивают чат и управляют исполнителем", async () => {
  const { db, runs, runner } = setup();
  const scope = { sessionId: "s", ownerId: "owner", projectId: "project" };
  const store = log.automations();
  const d = store.draft({
    ...scope,
    title: "Demo",
    content,
    requestId: "create",
    expectedRevision: 0,
    baseVersion: 0,
    expectedDraftRevision: 0,
  });
  const { automationId, draftId } = d;
  store.publish(
    {
      ...scope,
      automationId,
      draftId,
      requestId: "publish",
      expectedRevision: d.definitionRevision,
      baseVersion: 0,
      expectedDraftRevision: d.revision,
      ticketId: "publish",
      ticketExpiresAt: 4_000_000_000_000,
    },
    { ...scope, automationId, id: "g", version: 1, revision: 1, mode: "ask", permissions: [] },
  );
  runner.start({ ...run, automationId }, [{ nodeId: "start", stepId: "1", input }]);
  const app = new Hono();
  const service = {
    get: (id: string, key: string) => {
      const definition = store.get(id, key);
      if (!definition) throw new AutomationStoreError(404, "not_found");
      return { definition, draft: null, published: content };
    },
    execution: { runs, runner, arm: () => {}, wakeReady: () => {} },
    events: { append: () => {} },
  };
  const api = automationDebugRoutes(app, { log }, service);
  const root = `/sessions/s/automations/${automationId}`;
  const send = (path: string, body: unknown) =>
    app.request(root + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  expect((await app.request(`${root}/runs/r`)).status).toBe(200);
  expect((await app.request(`${root.replace("/s/", "/other/")}/runs/r`)).status).toBe(404);
  expect((await send("/runs/r/control", { action: "pause", version: 1 })).status).toBe(200);
  expect(runs.run("r")?.status).toBe("paused");
  expect((await send("/runs/r/control", { action: "step", version: 2 })).status).toBe(409);
  expect((await send("/debug", { action: "step", version: 1 })).status).toBe(200);
  expect((await app.request(`${root}/history?limit=invalid`)).status).toBe(422);
  expect(await (await app.request(`${root}/history`)).json()).toMatchObject({ items: [] });
  expect(await (await app.request(`${root}/history?view=runs`)).json()).toMatchObject({
    items: [{ status: "paused" }],
  });
  expect((await app.request(`${root}/stats`)).status).toBe(200);
  db.run("DELETE FROM automation_grants");
  expect((await app.request(`${root}/runs/r`)).status).toBe(404);
  api.stop();
});

test("остановка освобождает пробы и запрещает новое исполнение", async () => {
  const { ctx } = setup();
  await debug.preview({ action: "step" }, ctx);
  debug.stop();
  await expect(debug.preview({ action: "run" }, ctx)).rejects.toThrow();
});
test("история видит активные запуски и учитывает списание за шаг однократно", () => {
  const { runner, db } = setup();
  const budget = createBudget(db);
  const history = log.automationHistory();
  const filter = { sessionId: "s", automationId: "a", authorize: () => true };
  runner.start(
    run,
    ["a", "b"].map((stepId) => ({ stepId, nodeId: "start", input })),
  );
  expect(
    history.runs({ ...filter, status: "ready", source: "start", nodeId: "start" }, 1).items[0]
      ?.runId,
  ).toBe("r");
  expect(history.runs({ ...filter, authorize: () => false }, 1).items).toHaveLength(0);
  expect(budget).toBeDefined();
  db.run("INSERT INTO automation_spend VALUES('sp','c','a','r','start','k',1,55,2.5,'{}',1)");
  for (let i = 0; i < 2; i++) {
    const lease = runner.claim(1, "worker");
    if (!lease) throw Error();
    runner.commitStep(lease, { status: "succeeded" });
  }
  expect(history.stats(filter)).toMatchObject({ cost: 2.5, tokens: 55 });
  expect(history.runs(filter, 91 * 86400000).items).toHaveLength(0);
});

test("явная замена исчезнувшего входа требует ID неуспешного шага", () => {
  const { runner, ctx, runs } = setup();
  runner.start(run, [{ nodeId: "start", stepId: "lost", input: { id: "old", fields: {} } }]);
  const lease = runner.claim(1, "worker");
  if (!lease) throw Error();
  runner.commitStep(lease, { status: "failed" });
  const cmd = { runId: "r", action: "retry" as const, version: 1, items: [input] };
  expect(() => debug.control(cmd, ctx)).toThrow();
  expect(() => debug.control({ ...cmd, replaceStep: "other" }, ctx)).toThrow();
  const next = debug.control({ ...cmd, replaceStep: "lost" }, ctx);
  expect(runs.run(next.runId)?.total).toBe(1);
});

test("закрытие журнала прекращает пробу даже без явного stop", async () => {
  const { ctx } = setup();
  const step = await debug.preview({ action: "step" }, ctx);
  log.close();
  await expect(debug.preview({ action: "step", id: step.id }, ctx)).rejects.toThrow();
});

function previewServer(
  answer: ScriptItem = FakeProvider.text('[{"id":"preview","value":"done","reason":"ok"}]'),
) {
  const { tmp, env } = makeEnv("debug-");
  const fake = new FakeProvider([answer]);
  const app = makeApp(
    { ...env, LUNA_AUTOMATIONS_V1: "1", LUNA_PLUGIN_MODE: "online" },
    { wrap: () => fake },
  );
  const state = app.state;
  const sid = seed(state.log, tmp, "private history");
  const post = (path: string, body: unknown) =>
    app.request(`/sessions/${sid}/automations/${path}`, {
      method: "POST",
      headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const graph = structuredClone(content.graph);
  const [start, node] = graph.nodes;
  if (!start || !node) throw Error();
  node.config = { target: "chat", text: "demo" };
  async function save() {
    const res = await post("drafts", {
      title: "test",
      requestId: "draft",
      baseVersion: 0,
      expectedRevision: 0,
      expectedDraftRevision: 0,
      content: { ...content, graph },
    });
    expect(res.status).toBe(200);
    const d = (await res.json()) as AutomationDraft;
    const id = d.automationId;
    return {
      id,
      preview: (body: object, draft = false) =>
        post(`${id}/debug`, {
          ...body,
          ...(draft ? { version: 0, draftRevision: d.revision } : { version: 1 }),
        }),
      async publish() {
        const published = await post(`drafts/${d.draftId}/publish`, {
          requestId: "publish",
          baseVersion: 0,
          expectedRevision: d.definitionRevision,
          expectedDraftRevision: d.revision,
          automationId: id,
          confirmed: true,
        });
        expect(published.status).toBe(200);
      },
    };
  }
  return {
    tmp,
    state,
    sid,
    app,
    post,
    save,
    fake,
    graph,
    start,
    node,
    async [Symbol.asyncDispose]() {
      await shutdown(app);
      cleanup(tmp);
    },
  };
}
test("архив сохраняет доступ к истории до отзыва прав и запрещает пробы и управление", async () => {
  await using f = previewServer();
  const d = await f.save();
  await d.publish();
  const { log, automations } = f.state;
  const grant = log.automations().grant(f.sid, d.id, 1);
  if (!grant || !automations) throw Error();
  const { runner } = automations.execution;
  runner.start(
    {
      ...run,
      sessionId: f.sid,
      automationId: d.id,
      grantId: grant.id,
      grantRevision: grant.revision,
    },
    [{ nodeId: "start", stepId: "1", input }],
  );
  const lease = runner.claim(Date.now(), "test");
  if (!lease) throw Error();
  runner.commitStep(lease, { status: "succeeded" });
  const get = (path: string) =>
    f.app.request(`/sessions/${f.sid}/automations/${d.id}/${path}`, {
      headers: { Authorization: "Bearer t" },
    });
  const expected = { items: [{ runId: "r", nodeId: "start" }] };
  expect(await (await get("history")).json()).toMatchObject(expected);
  const archive = await f.post(`${d.id}/actions`, {
    requestId: "archive",
    action: "archive",
    expectedRevision: 2,
  });
  expect(archive.status).toBe(200);
  expect(log.automations().get(f.sid, d.id)?.state).toBe("archived");
  const history = await get("history");
  expect(history.status).toBe(200);
  expect(await history.json()).toMatchObject(expected);
  expect(await (await get("history?view=runs")).json()).toMatchObject({ items: [{ runId: "r" }] });
  expect(await (await get("stats")).json()).toMatchObject({ runs: 1 });
  expect((await get("runs/r")).status).toBe(200);
  expect((await d.preview({ action: "run" })).status).toBe(404);
  const resume = await f.post(`${d.id}/runs/r/control`, { action: "resume", version: 1 });
  expect(resume.status).toBe(404);
  log.automationStore((db) => db.run("DELETE FROM automation_grants WHERE automationId=?", [d.id]));
  expect((await get("runs/r")).status).toBe(404);
  expect(await (await get("history")).json()).toMatchObject({ items: [] });
  expect(await (await get("stats")).json()).toMatchObject({ runs: 0 });
});

test("проба раскрывает библиотечный блок в черновике и публикации", async () => {
  await using f = previewServer();
  const { node, graph } = f;
  node.type = "template";
  node.config = { text: "demo" };
  const lib = blockLibrary(f.state, f.sid);
  for (const name of ["inner", "outer"]) {
    const ref = lib.publish(
      pack({
        graph,
        selection: ["send"],
        name,
        category: "Demo",
        scope: "project",
        icon: "note",
        description: "text",
        favorite: false,
      }),
    );
    node.type = "block";
    node.config = { ...ref };
  }
  const d = await f.save();
  for (const draft of [true, false]) {
    if (!draft) await d.publish();
    const res = await d.preview({ action: "run" }, draft);
    expect(await res.json()).toMatchObject({
      steps: [{ nodeId: "start" }, { nodeId: expect.stringMatching(/^i_/) }],
    });
  }
});
test("проба компилирует доступное расширение и только имитирует вызов", async () => {
  await using f = previewServer();
  const dir = join(f.tmp, ".luna", "skills", "demo");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), "---\nname: demo\ndescription: Demo\n---\nTest");
  const action = extensionDefinitions(f.state, f.sid)[0];
  if (!action) throw Error("no action");
  f.node.type = action.type;
  f.node.config = {};
  const d = await f.save();
  expect(await (await d.preview({ action: "run" }, true)).json()).toMatchObject({
    steps: [{ nodeId: "start" }, { nodeId: "send", simulated: true }],
  });
  expect(f.fake.requests).toHaveLength(0);
});
test("чтение только принятой версии своего файла внутри маски без продвижения курсора", async () => {
  await using f = previewServer();
  f.start.type = "file";
  f.start.config = { pattern: "*.txt" };
  f.node.type = "read";
  f.node.config = { sourceId: "start" };
  const d = await f.save();
  await d.publish();
  const ref = automationSource(f.state.log, f.sid, d.id, "start");
  const inbox = automationInbox(f.state.log);
  const items = ["hello.txt", "outside.csv"].map((path) => {
    writeFileSync(join(f.tmp, path), "test");
    return { id: path, version: fileVersion(path, statSync(join(f.tmp, path))), fields: { path } };
  });
  inbox.acceptPage(ref, {
    batchId: "batch",
    page: 0,
    items,
    cursor: "one",
    last: true,
    now: Date.now(),
  });
  const pending = await d.preview({
    action: "step",
    source: "start",
    read: { ref: "hello.txt", version: items[0]?.version },
  });
  expect(await pending.json()).toMatchObject({ steps: [{ value: { path: "hello.txt" } }] });
  expect(inbox.pending(ref)?.batchId).toBe("batch");
  inbox.drain("batch");
  expect(f.state.automations?.execution.runner.pause("batch")).toBeTrue();
  const before = inbox.position(ref);
  const read = (item: (typeof items)[number], version = item.version) =>
    d.preview({ action: "run", source: "start", read: { ref: item.id, version } });
  const [first, other] = items;
  if (!first || !other) throw Error();
  expect(await (await read(first)).json()).toMatchObject({
    steps: [{ value: { path: "hello.txt" } }, { simulated: true, value: { text: "" } }],
  });
  expect((await read(other)).ok).toBeFalse();
  expect((await read(first, "stale")).ok).toBeFalse();
  const step = await d.preview({
    action: "step",
    source: "start",
    read: { ref: first.id, version: first.version },
  });
  const { id } = (await step.json()) as { id: string };
  expect((await d.preview({ action: "pin", id, target: "start" })).ok).toBeTrue();
  expect((await d.preview({ action: "step", sample: "start" })).ok).toBeTrue();
  mkdirSync(join(f.tmp, ".luna"), { recursive: true });
  const permissions = join(f.tmp, ".luna", "permissions.toml");
  writeFileSync(permissions, 'deny = ["read_file:hello.txt"]\n');
  expect((await read(first)).ok).toBeFalse();
  expect((await d.preview({ action: "step", sample: "start" })).ok).toBeFalse();
  writeFileSync(permissions, "");
  expect((await read(first)).ok).toBeTrue();
  writeFileSync(join(f.tmp, "hello.txt"), "different");
  expect((await d.preview({ action: "resume", id })).ok).toBeFalse();
  expect((await d.preview({ action: "step", sample: "start" })).ok).toBeFalse();
  expect((await read(first)).ok).toBeFalse();
  expect(inbox.position(ref)).toEqual(before);
  expect(f.state.log.records(f.sid).filter((r) => r.type === "luna_notice")).toHaveLength(0);
});
test("опубликованная проба вызывает общую модель только с явным выбором и списанием", async () => {
  await using f = previewServer();
  f.node.type = "ai";
  f.node.config = { prompt: "Проверь", cache: true };
  const d = await f.save();
  const model = { nodeId: "send", name: "wrong", consent: true, fields: ["text"] };
  const req = {
    action: "run",
    input: {
      id: "privateItem",
      version: "privateRev",
      fields: { text: "selected", other: "omitted" },
    },
    model,
  };
  expect((await d.preview(req, true)).ok).toBeFalse();
  await d.publish();
  expect((await d.preview(req)).ok).toBeFalse();
  const grant = f.state.log.automations().grant(f.sid, d.id, 1);
  const permitted = grant?.permissions.find((p) => p.kind === "model");
  if (permitted?.kind !== "model") throw Error("missing model");
  model.name = permitted.resource;
  for (const change of [{ consent: false }, { fields: ["missing"] }, { nodeId: "unknown" }])
    expect((await d.preview({ ...req, model: { ...model, ...change } })).ok).toBeFalse();
  expect((await d.preview({ ...req, action: "check" })).ok).toBeTrue();
  expect((await d.preview({ action: "run" })).ok).toBeTrue();
  expect(f.fake.requests).toHaveLength(0);
  const response = await d.preview(req);
  const sent = JSON.stringify(f.fake.requests);
  expect(sent).toContain("selected");
  expect(sent).not.toMatch(/privateItem|privateRev|omitted|private history/);
  expect(await response.json()).toMatchObject({
    steps: [{ nodeId: "start" }, { simulated: false, value: "done" }],
  });
  f.state.log.automationStore((db) =>
    db.run("DELETE FROM automation_grants WHERE automationId=?", [d.id]),
  );
  expect((await d.preview(req)).ok).toBeFalse();
  expect(f.fake.requests).toHaveLength(1);
  expect(f.fake.requests.flatMap((r) => r.tools)).toEqual([]);
  expect(
    f.state.log
      .automationHistory()
      .records(
        { sessionId: f.sid, automationId: d.id, preview: true, authorize: () => true },
        Date.now(),
      ).items[0]?.model,
  ).toBe(model.name);
  expect(
    f.state.log.automationStore((db) =>
      db.query("SELECT * FROM automation_spend WHERE automation=? AND settled=1").all(d.id),
    ),
  ).toHaveLength(1);
});

async function publishPreviewModel(f: ReturnType<typeof previewServer>) {
  const d = await f.save();
  await d.publish();
  const grant = f.state.log.automations().grant(f.sid, d.id, 1);
  const permitted = grant?.permissions.find((p) => p.kind === "model");
  if (permitted?.kind !== "model") throw Error("missing model");
  const model = { nodeId: "send", name: permitted.resource, consent: true, fields: ["text"] };
  const filter = { sessionId: f.sid, automationId: d.id, authorize: () => true };
  return { d, model, filter };
}

for (const [kind, answer] of [
  ["некорректный JSON", '{"privateReply":'],
  ["чужой идентификатор", '[{"id":"other","value":"privateReply","reason":"ok"}]'],
  ["пустой ответ", ""],
] as const)
  test(`оплаченная проба учитывает расход один раз при ошибке — ${kind}`, async () => {
    await using f = previewServer(FakeProvider.text(answer));
    f.node.type = "ai";
    f.node.config = { prompt: "Проверь" };
    const { d, model, filter } = await publishPreviewModel(f);
    const { log } = f.state;
    const response = await d.preview({ action: "run", input, model });
    expect(response.status).toBe(422);
    expect(await response.text()).not.toContain("privateReply");
    expect(f.fake.requests).toHaveLength(1);
    const charges = log.automationStore((db) =>
      db
        .query<{ usd: number; tokens: number; settled: number }, [string]>(
          "SELECT usd,tokens,settled FROM automation_spend WHERE automation=?",
        )
        .all(d.id),
    );
    expect(charges).toEqual([{ usd: expect.any(Number), tokens: 15, settled: 1 }]);
    const paid = charges[0]?.usd;
    expect(paid).toBeGreaterThan(0);
    const history = log.automationHistory();
    expect(history.stats(filter)).toMatchObject({
      previewCost: paid,
      cost: 0,
      tokens: 0,
      runs: 0,
      unknown: 0,
    });
    const { items } = history.records({ ...filter, preview: true });
    expect(items).toMatchObject([
      {
        nodeId: "send",
        status: "failed",
        error: "invalid_response",
        model: model.name,
        tokens: 15,
        cost: paid,
      },
    ]);
    expect(items[0]?.input).toBeUndefined();
    expect(items[0]?.output).toBeUndefined();
    expect(JSON.stringify(items)).not.toContain("privateReply");
    expect(history.records(filter).items).toHaveLength(0);
  });

test("некорректный ответ без usage оставляет резерв без подтверждённого расхода", async () => {
  await using f = previewServer([
    { type: "text_delta", text: "{" },
    { type: "stop", reason: "end" },
  ]);
  f.node.type = "ai";
  f.node.config = { prompt: "Проверь" };
  const { d, model, filter } = await publishPreviewModel(f);
  const { log } = f.state;
  expect((await d.preview({ action: "run", input, model })).status).toBe(422);
  expect(
    log.automationStore((db) =>
      db.query("SELECT settled FROM automation_spend WHERE automation=?").all(d.id),
    ),
  ).toEqual([{ settled: 0 }]);
  expect(log.automationHistory().records({ ...filter, preview: true }).items).toHaveLength(0);
});

for (const type of ["model", "ai"]) {
  test(`проба черновика поддерживает ${type} без вызова провайдера`, async () => {
    await using f = previewServer();
    f.node.type = type;
    f.node.config = { prompt: "Проверить" };
    const d = await f.save();
    expect((await d.preview({ action: "check" }, true)).status).toBe(200);
    const result = await d.preview({ action: "run", input }, true);
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({
      steps: [{ nodeId: "start" }, { nodeId: "send", simulated: true }],
    });
    expect(f.fake.requests).toHaveLength(0);
  });
}

for (const [source, next, pattern] of [
  ["file", "summarize", "*.pdf"],
  ["file", "summarize", "*.md"],
  ["schedule", "checklist", "Задачи.txt"],
] as const) {
  test(`проба ${pattern} → read → ${next} передаёт текст примера без доступа к диску`, async () => {
    await using f = previewServer();
    f.start.type = source;
    f.start.config = source === "file" ? { pattern } : { rule: { type: "repeat", time: "09:00" } };
    f.node.type = "read";
    f.node.config = source === "file" ? { sourceId: "start" } : { path: pattern };
    f.graph.nodes.push({
      nodeId: "result",
      type: next,
      version: 1,
      config: next === "summarize" ? { prompt: "Решения" } : { arg: "Сегодня" },
      inputs: {
        [next === "summarize" ? "text" : "value"]: { kind: "field", nodeId: "send", field: "text" },
      },
    });
    f.graph.edges.push({
      from: { nodeId: "send", port: "out" },
      to: { nodeId: "result", port: "in" },
    });
    const d = await f.save();
    for (const text of ["", "Проверить смету"]) {
      const fields = text ? { text } : {};
      const result = await d.preview({ action: "run", input: { id: "example", fields } }, true);
      expect(result.status).toBe(200);
      expect(await result.json()).toMatchObject({
        status: "ok",
        steps: [
          { nodeId: "start" },
          { simulated: true, value: { text } },
          {
            nodeId: "result",
            value: { text: next === "summarize" ? text : `Сегодня\n- [ ] ${text}` },
          },
        ],
      });
    }
    expect(f.fake.requests).toHaveLength(0);
  });
}

test("нулевой бюджет блока не допускает пробный запрос", async () => {
  await using f = previewServer();
  f.node.type = "model";
  f.node.config = { prompt: "Проверь", limits: { block: { tokens: 0 } } };
  const { d, model, filter } = await publishPreviewModel(f);
  expect((await d.preview({ action: "run", input, model })).ok).toBeFalse();
  expect(f.fake.requests).toHaveLength(0);
  expect(f.state.log.automationHistory().records({ ...filter, preview: true }).items).toHaveLength(
    0,
  );
});
