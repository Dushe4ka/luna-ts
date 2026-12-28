import { afterEach, expect, test } from "bun:test";
import { AutomationsClient } from "@luna/client";
import {
  AutomationEffects,
  AutomationRunner,
  AutomationRuns,
  AutomationStoreError,
  EventLog,
  toAbsPath,
} from "@luna/core";
import type { AutomationVersion } from "@luna/protocol";
import { Hono } from "hono";
import { automationDebugRoutes } from "../src/server/automation/debug-routes.ts";

let log: EventLog;
afterEach(() => log.close());
function setup() {
  log = new EventLog(":memory:");
  log.create(toAbsPath("/tmp"), { id: "s" });
  const db = log.automationStore((db) => db);
  const runs = new AutomationRuns(db);
  let allowed = true;
  const runner = new AutomationRunner(runs, { now: () => Date.now(), authorize: () => allowed });
  const content: AutomationVersion = {
    schemaVersion: 1,
    settings: {},
    permissions: [],
    dependencies: [],
    graph: {
      nodes: [{ nodeId: "start", type: "manual", version: 1, config: {}, inputs: {} }],
      edges: [],
    },
  };
  const scope = { sessionId: "s", ownerId: "local", projectId: "p" };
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
      ticketExpiresAt: 4000000000000,
    },
    { ...scope, automationId, id: "g", version: 1, revision: 1, mode: "ask", permissions: [] },
  );
  runner.start(
    {
      sessionId: "s",
      automationId,
      runId: "r",
      version: 1,
      grantId: "g",
      grantRevision: 1,
      trigger: { nodeId: "start", type: "manual" },
    },
    [{ nodeId: "start", stepId: "x", input: { id: "i", version: 1, fields: {} } }],
  );
  const lease = runner.claim(Date.now(), "worker");
  if (!lease || !runner.beginEffect(lease, "private-key")) throw Error("lease");
  const effects = new AutomationEffects(db);
  const { receipt } = effects.begin("private-key", "s", "digest", () => true);
  effects.finish(receipt, "unknown");
  expect(runner.commitStep(lease, { status: "uncertain" })).toBeTrue();
  const app = new Hono();
  automationDebugRoutes(
    app,
    { log },
    {
      get: (sid, id) => {
        const definition = store.get(sid, id);
        if (!definition) throw new AutomationStoreError(404, "not_found");
        return { definition, draft: null, published: content };
      },
      execution: { runs, runner, arm: () => {}, wakeReady: () => {} },
      events: { append: () => {} },
    },
  );
  const path = `/sessions/s/automations/${automationId}/runs/r/control`;
  const post = (body: unknown) => app.request(path, { method: "POST", body: JSON.stringify(body) });
  const client = new AutomationsClient("s", {
    async request(method, url, spec) {
      const response = await app.request(url, {
        method,
        ...(spec.body ? { body: JSON.stringify(spec.body) } : {}),
      });
      if (!response.ok) throw Error(String(response.status));
      return response.json();
    },
    async *stream() {},
  });
  return {
    client,
    automationId,
    post,
    runs,
    runner,
    receipt,
    effects,
    revoke: () => {
      allowed = false;
    },
  };
}
const command = {
  version: 1,
  action: "resolve",
  stepId: "x",
  attempt: 1,
  decision: "verified",
} as const;
for (const decision of ["verified", "abandon"] as const) {
  test(`control: ${decision} закрывает шаг один раз без отправки`, async () => {
    const { client, automationId, post, runner, effects, receipt } = setup();
    const details = await client.runDetails(automationId, "r");
    expect(details.active[0]).toMatchObject({ stepId: "x", attempt: 1, status: "uncertain" });
    expect(JSON.stringify(details)).not.toContain(receipt.key);
    const result = await client.control(automationId, "r", { ...command, decision });
    expect(result.status).toBe(decision === "verified" ? "ok" : "skipped");
    expect(effects.read(receipt.key)).toEqual({ ...receipt, state: "unknown", decision });
    expect((await post(command)).status).toBe(409);
    expect(effects.resolve(receipt, "s", "retry")).toBeFalse();
    expect(runner.claim(Date.now(), "another")).toBeNull();
  });
}
test("чужой шаг, подмена решения, версия, попытка и отзыв не меняют журнал", async () => {
  const { post, revoke, effects, receipt, runs } = setup();
  for (const change of [
    { decision: "retry" },
    { attempt: 0 },
    { key: "other" },
    { action: "resume" },
    { items: [] },
  ]) {
    expect((await post({ ...command, ...change })).status).toBe(422);
  }
  for (const change of [{ stepId: "other" }, { version: 2 }, { attempt: 2 }]) {
    expect((await post({ ...command, ...change })).status).toBe(409);
  }
  revoke();
  expect((await post(command)).status).toBe(409);
  expect(effects.read(receipt.key)?.decision).toBeNull();
  expect(runs.run("r")?.status).toBe("uncertain");
});
