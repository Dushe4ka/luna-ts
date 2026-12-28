import { afterEach, expect, test } from "bun:test";
import {
  AutomationRunner,
  AutomationRuns,
  AutomationStoreError,
  EventLog,
  FakeProvider,
  lookup,
  toAbsPath,
} from "@luna/core";
import type { AutomationVersion } from "@luna/protocol";
import { Hono } from "hono";
import { createBudget } from "../src/server/automation/budgets.ts";
import { AutomationDebug } from "../src/server/automation/debug.ts";
import { automationDebugRoutes } from "../src/server/automation/debug-routes.ts";
import { resolveEnvironment } from "../src/server/automation/environment.ts";
import type { RunContext } from "../src/server/automation/model.ts";
import { ModelCache } from "../src/server/automation/model-cache.ts";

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
  debug.stop();
  log.close();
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
test("модель только с согласием, выбранными полями и отдельным расходом", async () => {
  const { ctx, db } = setup();
  const ai = ctx.content.graph.nodes.at(-1);
  if (!ai) throw Error();
  ai.type = "ai";
  const provider = new FakeProvider([
    FakeProvider.text('[{"id":"x","value":"ok","reason":"yes"}]'),
  ]);
  const scope = {
    origin: "local",
    profileId: "main",
    connection: {
      id: "c",
      revision: "1",
      network: "local",
      purpose: "model",
      url: "http://localhost:1234",
    },
  } as const;
  const grant: RunContext["access"]["grant"] = {
    id: "g",
    revision: 1,
    version: 1,
    sessionId: "s",
    automationId: "a",
    ownerId: "o",
    projectId: "p",
    mode: "full",
    permissions: [
      { kind: "connection", resource: "c" },
      { kind: "profile", resource: "main" },
      { kind: "model", resource: "fake" },
    ],
  };
  const model: RunContext = {
    access: {
      grant,
      scope,
      current: { ...grant, ...scope },
      environment: resolveEnvironment({ env: {} }),
      policy: () => ({
        admin: "allow",
        owner: "allow",
        project: "allow",
        profile: "allow",
        node: "allow",
        tool: "allow",
      }),
    },
    runId: "r",
    nodeId: "send",
    stepId: "s",
    itemId: "x",
    signal: new AbortController().signal,
    active: () => true,
    budget: createBudget(db),
    cache: new ModelCache(),
    route: {
      provider,
      model: "fake",
      revision: "1",
      info: { ...lookup("fake"), inputPrice: 1, outputPrice: 2 },
      maxTokens: 128,
    },
    limits: {},
  };
  const access = { ...ctx, model: () => model };
  await debug.preview({ action: "run", input }, access);
  expect(provider.requests).toHaveLength(0);
  await debug.preview(
    {
      action: "run",
      input,
      model: { nodeId: "send", name: "fake", consent: true, fields: ["text"] },
    },
    access,
  );
  expect(provider.requests).toHaveLength(1);
  expect(JSON.stringify(provider.requests)).not.toContain("LEAK");
  expect(
    log
      .automationHistory()
      .records({ sessionId: "s", automationId: "a", preview: true, authorize: () => true }, 2)
      .items[0]?.model,
  ).toBe("fake");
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
