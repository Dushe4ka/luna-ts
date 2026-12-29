import { expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { LunaClient } from "@luna/client";
import { AutomationVersion, stepApprovalTicket } from "@luna/protocol";
import { configPath } from "../src/config/config.ts";
import { shutdown } from "../src/server/app.ts";
import { reviewOf } from "../src/server/automation/suggestions.ts";
import { cleanup, makeApp, makeEnv, until } from "./support/server.ts";

test("D9.4 · внутренний контур, повтор заказа и обрыв после приёма CRM, сверка после перезапуска", async () => {
  const { tmp, env } = makeEnv("order-recovery-");
  const url = "https://crm.test/orders";
  const policy = join(tmp, "policy.json");
  mkdirSync(dirname(configPath(env)), { recursive: true });
  writeFileSync(configPath(env), "[network]\noffline=false\n");
  writeFileSync(policy, JSON.stringify({ mode: "intranet", targets: { result: [url] } }));
  const settings = { ...env, LUNA_PLUGIN_POLICY_FILE: policy, LUNA_AUTOMATIONS_V1: "1" };
  let app = makeApp(settings);
  const client = new LunaClient({
    baseUrl: "http://local",
    token: "t",
    fetch: async (url, init) => app.fetch(new Request(url, init)),
  });
  const local = globalThis.fetch;
  const sent: unknown[] = [];
  const transport = async (
    target: string | Request | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    sent.push([String(target), init?.method, JSON.parse(String(init?.body))]);
    throw Object.assign(Error("connection reset"), { code: "ECONNRESET" });
  };
  const network = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(transport, { preconnect: () => {} }),
  );
  try {
    expect(app.state.environment.telegram).toBeFalse();
    expect(app.state.environment.publicNetwork).toBeFalse();
    const { sessionId } = await client.automationScope({ kind: "project", workdir: tmp });
    const sdk = client.automations(sessionId);
    const [route] = await sdk.httpConnections();
    if (!route) throw Error("Нет внутреннего маршрута CRM");
    const ref = { id: route.id, revision: route.revision };
    const from = (nodeId: string, field: string) => ({ kind: "field", nodeId, field });
    const nodes = [
      { nodeId: "order", type: "webhook" },
      {
        nodeId: "edit",
        type: "approval",
        config: { fields: [{ name: "amount", type: "number", editable: true }] },
        inputs: { amount: from("order", "amount") },
      },
      {
        nodeId: "save",
        type: "records",
        config: { operation: "upsert", table: "Заказы" },
        inputs: { key: from("order", "id"), value: from("edit", "amount") },
      },
      {
        nodeId: "body",
        type: "script",
        config: { language: "javascript", code: "return {id: input.id, amount: input.value};" },
        inputs: { id: from("save", "key"), value: from("save", "value") },
      },
      {
        nodeId: "crm",
        type: "request",
        config: { method: "POST", ref, onError: "retry" },
        inputs: { body: from("body", "value") },
      },
    ];
    const content = AutomationVersion.parse({
      schemaVersion: 1,
      settings: {},
      permissions: [],
      dependencies: [],
      graph: {
        nodes: nodes.map((node) => ({ version: 1, inputs: {}, config: {}, ...node })),
        edges: nodes.slice(1).map((node, i) => ({
          from: { nodeId: nodes[i]?.nodeId, port: i === 1 ? "approved" : "out" },
          to: { nodeId: node.nodeId },
        })),
      },
    });
    const draft = await sdk.createDraft({
      title: "Заказы",
      expectedRevision: 0,
      baseVersion: 0,
      expectedDraftRevision: 0,
      requestId: "draft",
      content,
    });
    const { automationId: id, draftId } = draft;
    const review = reviewOf(draft);
    expect(await sdk.validate(draftId, review)).toMatchObject({ valid: true });
    await sdk.publish(draftId, { ...review, confirmed: true, requestId: "publish" });
    const intake = await sdk.intake(id, "order", 1, "rotate");
    if (!intake.url || new URL(intake.url).hostname !== "127.0.0.1")
      throw Error("Нет локального адреса");
    const endpoint = intake.url;
    const post = () =>
      local(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "A-1", amount: 18 }),
      });
    expect((await post()).status).toBe(202);
    expect((await post()).status).toBe(200);
    const execution = () => app.state.automations?.execution;
    await until(() => execution()?.approvals.list(sessionId, id).length === 1, 1500);
    const queue = sdk.stepApprovals(id);
    const [ask] = await queue.list();
    if (!ask) throw Error("Нет согласования");
    const { runId } = ask;
    await queue.decide({ ...stepApprovalTicket(ask), decision: "approve", edits: { amount: 42 } });
    await until(() => execution()?.runs.run(runId)?.status === "waiting", 1500);
    const [http] = await sdk.httpApprovals(id);
    if (!http) throw Error("Нет подтверждения HTTP");
    expect(sent).toHaveLength(0);
    await sdk.resolveApproval(runId, {
      stepId: http.stepId,
      reviewId: http.reviewId,
      revision: http.revision,
      decision: "approve",
    });
    await until(() => execution()?.runs.run(runId)?.status === "uncertain", 1500);
    await shutdown(app);
    app = makeApp(settings);
    const details = await sdk.inspect(id, runId);
    expect(details.active).toMatchObject([
      { nodeId: "crm", status: "uncertain", attempt: 1, stepId: http.stepId },
    ]);
    expect((await post()).status).toBe(200);
    const resolution = {
      action: "resolve",
      decision: "verified",
      version: 1,
      stepId: http.stepId,
      attempt: 1,
    } as const;
    await sdk.control(id, runId, resolution);
    await expect(sdk.control(id, runId, resolution)).rejects.toThrow();
    expect(await sdk.runs(id)).toMatchObject([{ status: "ok" }]);
    expect(await sdk.httpApprovals(id)).toEqual([]);
    expect(await queue.list()).toEqual([]);
    expect((await sdk.table({ operation: "list", table: "Заказы" })).rows).toMatchObject([
      { key: "A-1", value: 42 },
    ]);
    expect(sent).toEqual([[url, "POST", { id: "A-1", amount: 42 }]]);
    expect(network).toHaveBeenCalledTimes(1);
  } finally {
    network.mockRestore();
    client.close();
    await shutdown(app);
    cleanup(tmp);
  }
});

test("D9.4 · локальный запуск цикла, двух веток, объединения и обработки ошибки", async () => {
  const { tmp, env } = makeEnv("flow-review-");
  mkdirSync(dirname(configPath(env)), { recursive: true });
  writeFileSync(configPath(env), "[network]\noffline=true\n");
  const app = makeApp({ ...env, LUNA_AUTOMATIONS_V1: "1" });
  const client = new LunaClient({
    baseUrl: "http://local",
    token: "t",
    fetch: async (url, init) => app.fetch(new Request(url, init)),
  });
  try {
    const { sessionId } = await client.automationScope({ kind: "project", workdir: tmp });
    const sdk = client.automations(sessionId);
    expect(await sdk.httpConnections()).toEqual([]);
    const node = (nodeId: string, type: string, config: Record<string, unknown> = {}) => ({
      nodeId,
      type,
      version: 1,
      config,
      inputs: {},
    });
    const link = (a: string, b: string, port = "out") => ({
      from: { nodeId: a, port },
      to: { nodeId: b },
    });
    const content = AutomationVersion.parse({
      schemaVersion: 1,
      settings: { history: "full" },
      dependencies: [],
      permissions: [],
      graph: {
        nodes: [
          node("start", "manual"),
          node("repeat", "loop", { kind: "repeat", count: 2 }),
          node("item", "script", { language: "javascript", code: "return 2;" }),
          node("fork", "parallel", { branches: ["a", "b"] }),
          node("left", "script", { language: "python", code: "return 4" }),
          node("right", "script", { language: "javascript", code: "return 5;" }),
          node("merge", "join", { mode: "all" }),
          node("bad", "script", { language: "python", code: "return 1 / 0", onError: "branch" }),
          node("recover", "script", { language: "python", code: "return 42" }),
        ],
        edges: [
          link("start", "repeat"),
          link("repeat", "item", "body"),
          link("repeat", "fork", "done"),
          link("fork", "left", "a"),
          link("fork", "right", "b"),
          link("left", "merge"),
          link("right", "merge"),
          link("merge", "bad"),
          link("bad", "recover", "error"),
        ],
      },
    });
    const draft = await sdk.createDraft({
      title: "Проверка ветвей",
      expectedRevision: 0,
      baseVersion: 0,
      expectedDraftRevision: 0,
      requestId: "draft",
      content,
    });
    const { automationId: id, draftId } = draft;
    const review = reviewOf(draft);
    const result = await sdk.validate(draftId, review);
    expect(result.issues).toEqual([]);
    const version = await sdk.publish(draftId, {
      ...review,
      confirmed: true,
      requestId: "publish",
    });
    const { runId } = await sdk.action(id, {
      action: "run",
      requestId: "run",
      expectedRevision: version.revision,
    });
    if (!runId) throw Error("Нет запуска");
    await until(() => !!app.state.automations?.execution.runs.run(runId)?.finishedAt, 1500);
    const { items } = await sdk.history(id, { runId });
    const output = (key: string) =>
      items.filter((i) => i.nodeId === key && i.status === "succeeded").map((i) => i.output);
    expect(output("item")).toEqual([{ value: 2 }, { value: 2 }]);
    expect(output("left")).toEqual([{ value: 4 }]);
    expect(output("right")).toEqual([{ value: 5 }]);
    expect(output("recover")).toEqual([{ value: 42 }]);
  } finally {
    client.close();
    await shutdown(app);
    cleanup(tmp);
  }
});
