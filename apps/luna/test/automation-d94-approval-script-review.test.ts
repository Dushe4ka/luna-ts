import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { LunaClient } from "@luna/client";
import { AutomationVersion, stepApprovalTicket } from "@luna/protocol";
import { configPath } from "../src/config/config.ts";
import { shutdown } from "../src/server/app.ts";
import { reviewOf } from "../src/server/automation/suggestions.ts";
import { cleanup, makeApp, makeEnv, until } from "./support/server.ts";

const dispose: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of dispose.splice(0)) await close();
});

async function scenario(code: string, seconds = 300) {
  const { tmp, env } = makeEnv("review-approval-script-");
  mkdirSync(dirname(configPath(env)), { recursive: true });
  writeFileSync(configPath(env), "[network]\noffline=true\n");
  const app = makeApp({ ...env, LUNA_AUTOMATIONS_V1: "1" });
  const client = new LunaClient({
    baseUrl: "http://local",
    token: "t",
    fetch: async (url, init) => app.fetch(new Request(url, init)),
  });
  dispose.push(async () => {
    client.close();
    await shutdown(app);
    cleanup(tmp);
  });
  expect(app.state.environment.telegram).toBeFalse();
  let lookups = 0;
  Object.assign(app.state.channels.delivery, {
    resolve: () => {
      lookups++;
      return null;
    },
  });
  const sid = await client.createSession(tmp);
  const api = client.automations(sid);
  const field = (nodeId: string, name: string) => ({ kind: "field", nodeId, field: name });
  const nodes = [
    { nodeId: "start", type: "manual" },
    {
      nodeId: "ask",
      type: "approval",
      config: { telegram: true, preview: "approved", seconds },
      inputs: { amount: { kind: "literal", value: 25 } },
    },
    {
      nodeId: "js",
      type: "script",
      config: { language: "javascript", code },
      inputs: { value: field("ask", "amount") },
    },
    {
      nodeId: "py",
      type: "script",
      config: { language: "python", code: 'return input["value"] + 1' },
      inputs: { value: field("js", "value") },
    },
  ];
  const content = AutomationVersion.parse({
    schemaVersion: 1,
    settings: { history: "full" },
    dependencies: [],
    permissions: [],
    graph: {
      nodes: nodes.map((node) => ({ version: 1, config: {}, inputs: {}, ...node })),
      edges: nodes.slice(1).map((node, i) => ({
        from: { nodeId: nodes[i]?.nodeId, port: i === 1 ? "approved" : "out" },
        to: { nodeId: node.nodeId },
      })),
    },
  });
  const draft = await api.createDraft({
    title: "Согласовать и пересчитать",
    expectedRevision: 0,
    expectedDraftRevision: 0,
    baseVersion: 0,
    requestId: "draft",
    content,
  });
  const { automationId: id, draftId } = draft;
  const review = reviewOf(draft);
  const debug = (action: "run" | "check") =>
    api.debug(id, { version: 0, draftRevision: draft.revision, action });
  const preview = () =>
    app.fetch(
      new Request(`http://local/sessions/${sid}/automations/drafts/${draftId}/preview`, {
        method: "POST",
        headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
        body: JSON.stringify(review),
      }),
    );
  const status = (runId: string) => app.state.automations?.execution.runs.run(runId)?.status;
  async function approveZero() {
    const published = await api.publish(draftId, {
      ...review,
      requestId: "publish",
      confirmed: true,
    });
    const run = await api.action(id, {
      action: "run",
      requestId: "go",
      expectedRevision: published.revision,
    });
    const { runId } = run;
    if (!runId) throw Error("Нет запуска");
    const queue = api.stepApprovals(id);
    await until(() => status(runId) === "waiting");
    const [request] = await queue.list();
    if (!request) throw Error("Запрос не появился");
    await queue.decide({
      ...stepApprovalTicket(request),
      decision: "approve",
      edits: { amount: 0 },
    });
    return runId;
  }
  return { api, id, draftId, review, debug, preview, status, approveZero, lookups: () => lookups };
}

test("D9.4 · локальное одобрение с правкой передаёт ноль в JS и Python, проба не создаёт ожидания", async () => {
  const { api, id, draftId, review, debug, status, approveZero, lookups } =
    await scenario("return input.value * 2;");
  expect(await api.validate(draftId, review)).toMatchObject({ valid: true });
  const trial = await debug("run");
  expect(trial.steps.slice(1)).toMatchObject([
    { nodeId: "ask", simulated: true, value: { decision: "approved", amount: 25 } },
    { nodeId: "js", simulated: false, value: { value: 50 } },
    { nodeId: "py", simulated: false, value: { value: 51 } },
  ]);
  expect(await api.runs(id)).toEqual([]);
  const runId = await approveZero();
  await until(() => status(runId) === "ok");
  const history = await api.history(id, { runId });
  expect(
    history.items.find((item) => item.nodeId === "py" && item.status === "succeeded")?.output,
  ).toEqual({ value: 1 });
  expect(lookups()).toBe(0);
});

test("D9.4 · деление на ноль в пробе черновика возвращает ошибку данных", async () => {
  const { preview } = await scenario("return input.value / 0;");
  const response = await preview();
  expect(response.status).toBe(422);
});

test("D9.4 · проверка отладчика отклоняет неверный синтаксис так же, как проверка публикации", async () => {
  const { api, draftId, review, debug } = await scenario("return (");
  expect(await api.validate(draftId, review)).toMatchObject({ valid: false });
  await expect(debug("check")).rejects.toMatchObject({
    nodeId: "js",
    field: "config.code",
    code: "invalid_script",
  });
});

test("D9.4 · журнал рабочего запуска сохраняет причину ошибки вычисления после согласования", async () => {
  const { api, id, status, approveZero } = await scenario("return 10 / input.value;");
  const runId = await approveZero();
  await until(() => ["failed", "partial"].includes(status(runId) ?? ""), 1500);
  const { items } = await api.history(id, { runId });
  expect(items.some((item) => item.nodeId === "py")).toBeFalse();
  const failed = items.find((item) => item.nodeId === "js" && item.status === "failed");
  expect(failed?.error).toBe("invalid_input");
});

test("D9.4 · проверка отладчика отклоняет нулевой срок ожидания согласования", async () => {
  const { api, draftId, review, debug } = await scenario("return input.value;", 0);
  expect(await api.validate(draftId, review)).toMatchObject({ valid: false });
  await expect(debug("check")).rejects.toMatchObject({ nodeId: "ask", code: "invalid_approval" });
});
