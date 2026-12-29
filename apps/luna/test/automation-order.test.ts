import { expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { LunaClient } from "@luna/client";
import { AutomationVersion, stepApprovalTicket } from "@luna/protocol";
import { shutdown } from "../src/server/app.ts";
import { ServiceDispatch } from "../src/server/automation/service-dispatch.ts";
import { reviewOf } from "../src/server/automation/suggestions.ts";
import { cleanup, makeApp, makeEnv, until } from "./support/server.ts";

test("Один заказ · входящий вебхук, исправление владельцем, таблица, одно обращение к разрешённой CRM", async () => {
  const { tmp, env } = makeEnv();
  const url = "https://office.test/reports";
  const path = join(tmp, "policy.json");
  writeFileSync(path, JSON.stringify({ mode: "intranet", targets: { result: [url] } }));
  const app = makeApp({ ...env, LUNA_PLUGIN_POLICY_FILE: path, LUNA_AUTOMATIONS_V1: "1" });
  const api = app.state.automations;
  if (!api) throw Error("automations disabled");
  const client = new LunaClient({
    baseUrl: "http://local",
    token: "t",
    fetch: async (url, init) => app.fetch(new Request(url, init)),
  });
  const local = globalThis.fetch;
  const requests: unknown[] = [];
  const transport = async (target: string | Request | URL, init?: RequestInit) => {
    if (String(target) !== url) throw Error("unexpected destination");
    requests.push(JSON.parse(String(init?.body)));
    return Response.json({ saved: true });
  };
  const network = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(transport, { preconnect: () => {} }),
  );
  try {
    const { workdir } = await client.addProject(tmp);
    const { sessionId: sid } = await client.automationScope({ kind: "project", workdir });
    const sdk = client.automations(sid);
    const route = app.state.log
      .automationStore((db) => new ServiceDispatch(app.state, db))
      .connections()[0];
    expect((await sdk.httpConnections())[0]).toMatchObject({ ...route, label: "office.test · 1" });
    expect(route).toBeDefined();
    const from = (nodeId: string, field: string) => ({ kind: "field", nodeId, field });
    const nodes = [
      { nodeId: "source", type: "webhook" },
      {
        nodeId: "check",
        type: "approval",
        config: { fields: [{ name: "amount", type: "number", editable: true }] },
        inputs: { amount: from("source", "amount") },
      },
      {
        nodeId: "write",
        type: "records",
        config: { table: "Заказы", operation: "upsert" },
        inputs: { key: from("source", "id"), value: from("check", "amount") },
      },
      {
        nodeId: "pack",
        type: "wrapJson",
        config: { arg: "amount" },
        inputs: { value: from("write", "value") },
      },
      {
        nodeId: "crm",
        type: "request",
        config: { ref: route, method: "POST" },
        inputs: { body: from("pack", "value") },
      },
    ];
    const content = AutomationVersion.parse({
      schemaVersion: 1,
      settings: {},
      dependencies: [],
      permissions: [],
      graph: {
        nodes: nodes.map((n) => ({ version: 1, config: {}, inputs: {}, ...n })),
        edges: nodes.slice(1).map((n, i) => ({
          from: { nodeId: nodes[i]?.nodeId, port: i === 1 ? "approved" : "out" },
          to: { nodeId: n.nodeId },
        })),
      },
    });
    const draft = await sdk.createDraft({
      title: "Проверка",
      expectedRevision: 0,
      baseVersion: 0,
      expectedDraftRevision: 0,
      requestId: "a",
      content,
    });
    const id = draft.automationId;
    const review = reviewOf(draft);
    expect(await sdk.validate(draft.draftId, review)).toMatchObject({ valid: true });
    await sdk.publish(draft.draftId, { ...review, confirmed: true, requestId: "b" });
    const intake = await sdk.intake(id, "source", 1, "rotate");
    const address = intake.url;
    if (!address) throw Error("missing webhook");
    const send = () =>
      local(address, {
        method: "POST",
        body: JSON.stringify({ id: "K-7", amount: 15 }),
        headers: { "Content-Type": "application/json" },
      });
    expect((await send()).status).toBe(202);
    expect((await send()).status).toBe(200);
    const approvals = api.execution.approvals;
    await until(() => approvals.list(sid, id).length === 1, 1000);
    const request = approvals.list(sid, id)[0];
    if (!request) throw Error("missing approval");
    expect(requests).toHaveLength(0);
    await sdk
      .stepApprovals(id)
      .decide({ ...stepApprovalTicket(request), decision: "approve", edits: { amount: 42 } });
    const ticket = () =>
      app.state.log.automationStore((db) =>
        db
          .query<{ stepId: string }, [string]>(
            "SELECT stepId FROM automation_steps WHERE runId=? AND status='waiting'",
          )
          .get(request.runId),
      );
    await until(() => !!ticket(), 1000);
    const step = ticket();
    if (!step) throw Error("missing step");
    const data = api.execution.runs.step(request.runId, step.stepId)?.continuation?.data;
    if (
      !data ||
      typeof data !== "object" ||
      !("reviewId" in data) ||
      typeof data.reviewId !== "string" ||
      typeof data.revision !== "number"
    )
      throw Error("no ticket");
    expect(await sdk.httpApprovals(id)).toMatchObject([
      { method: "POST", host: "office.test · 1", reviewId: data.reviewId },
    ]);
    await sdk.resolveApproval(request.runId, {
      stepId: step.stepId,
      reviewId: data.reviewId,
      revision: data.revision,
      decision: "approve",
    });
    await until(() => api.execution.history(sid, id)[0]?.status === "ok", 1000);
    expect(requests).toEqual([{ amount: 42 }]);
    expect((await sdk.table({ operation: "list", table: "Заказы" })).rows).toMatchObject([
      { key: "K-7", value: 42 },
    ]);
    expect(api.execution.history(sid, id)).toHaveLength(1);
  } finally {
    network.mockRestore();
    client.close();
    await shutdown(app);
    cleanup(tmp);
  }
});
