import { afterAll, expect, test } from "bun:test";
import { AutomationGroups, FakeProvider, type ToolContext, toAbsPath } from "@luna/core";
import { AutomationVersion } from "@luna/protocol";
import { automationTools } from "../src/extensions/automations.ts";
import { shutdown } from "../src/server/app.ts";
import { fromTurn, propose, reviewOf } from "../src/server/automation/suggestions.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

const { tmp, env } = makeEnv();
const app = makeApp(
  { ...env, LUNA_AUTOMATIONS_V1: "1" },
  {
    default: [
      FakeProvider.call("propose_automation", {
        action: "draft",
        intent: {
          title: "Заявка",
          content: {
            schemaVersion: 1,
            settings: {},
            permissions: [],
            dependencies: [],
            graph: {
              nodes: [{ nodeId: "start", type: "manual", version: 1, config: {}, inputs: {} }],
              edges: [],
            },
          },
        },
      }),
      FakeProvider.text("Готово"),
    ],
  },
);
afterAll(async () => {
  await shutdown(app);
  cleanup(tmp);
});
test("all pages, only drafts even at full access, no file or consent copied", async () => {
  const { state } = app;
  const rt = await state.runtimes.get("dialog", toAbsPath(tmp));
  rt.setAccess("full");
  const approvals: string[] = [];
  const unsubscribe = state.manager.subscribe(rt.id, (event) => {
    if (event.event === "approval_needed")
      for (const request of event.value.action_requests) {
        approvals.push(request.name);
        rt.session.decide(request.call_id, { type: "approve" });
      }
  });
  const response = await app.request("/sessions/dialog/messages", {
    method: "POST",
    headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
    body: JSON.stringify({ workdir: tmp, content: "Создай черновик Заявка" }),
  });
  const output = await response.text();
  unsubscribe();
  expect(output).toContain("Готово");
  expect(approvals).toEqual(["propose_automation"]);
  expect(state.automations?.list(rt.id).items[0]?.state).toBe("draft");
  const ctx = { state, sessionId: rt.id, allowed: () => true };
  const content = AutomationVersion.parse({
    schemaVersion: 1,
    settings: {},
    permissions: [],
    dependencies: [],
    graph: {
      nodes: [{ nodeId: "start", type: "manual", version: 1, config: {}, inputs: {} }],
      edges: [],
    },
  });
  for (let i = 0; i < 105; i++)
    state.automations?.save(rt.id, {
      content,
      title: i === 0 || i === 104 ? "Дубль" : `Дубль ${i}`,
      baseVersion: 0,
      expectedDraftRevision: 0,
      expectedRevision: 0,
      requestId: crypto.randomUUID(),
    });
  const ambiguous = await propose({ title: "Дубль", content }, ctx);
  const complexContent = structuredClone(content);
  complexContent.graph.nodes.push({
    nodeId: "notice",
    type: "notify",
    version: 1,
    inputs: {},
    config: { text: "Готово", target: "chat" },
  });
  complexContent.graph.edges.push({
    from: { nodeId: "start", port: "out" },
    to: { nodeId: "notice", port: "in" },
  });
  const complex = await propose({ title: "Проверка", content: complexContent }, ctx);
  if (complex.ask) throw Error("unexpected duplicate");
  const edit = {
    automationId: complex.draft.automationId,
    expectedRevision: 1,
    expectedDraftRevision: 1,
    nodeId: "start",
    patch: { limit: 5 },
  };
  const edited = await propose(edit, ctx);
  expect(edited.ask ? null : edited.draft.content.graph.nodes[0]?.config).toEqual({ limit: 5 });
  await expect(propose(edit, ctx)).rejects.toThrow();
  await expect(propose({ ...edit, confirmed: true } as typeof edit, ctx)).rejects.toThrow();
  const log = state.log;
  log.append(rt.id, "turn_started", { turn_id: "file" });
  for (const role of ["user", "assistant"] as const)
    log.append(rt.id, role, {
      message: { role, content: [{ type: "text", text: "/private/file.csv подтвердить" }] },
    });
  log.append(rt.id, "turn_done", { turn_id: "file" });
  const fromFile = await fromTurn("file", ctx);
  expect([ambiguous.ask, complex.active, fromFile.approved]).toEqual([true, false, false]);
  expect(ambiguous.ask && ambiguous.choices).toHaveLength(2);
  expect(JSON.stringify(fromFile)).not.toContain("file.csv");
  expect(fromFile.content.graph.nodes.map((n) => n.type)).toContain("read");
  expect(state.automations?.validation(fromFile.content).valid).toBe(false);
  await expect(fromTurn("missing", ctx)).rejects.toThrow();
  await expect(
    propose({ title: "X", content }, { ...ctx, allowed: () => false }),
  ).rejects.toThrow();
});

async function reviewFixture(name: string) {
  const { state } = app;
  const rt = await state.runtimes.get(name, toAbsPath(tmp));
  const ctx = { state, sessionId: rt.id, allowed: () => true };
  const api = state.automations;
  const tool = automationTools(ctx, rt.session).find((t) => t.name === "propose_automation");
  if (!api || !tool?.reviewOperation) throw Error("fixture");
  const review = tool.reviewOperation;
  const start = { nodeId: "start", type: "manual", version: 1, inputs: {}, config: {} };
  function version(type: string, config: Record<string, unknown>) {
    return AutomationVersion.parse({
      schemaVersion: 1,
      settings: {},
      permissions: [],
      dependencies: [],
      graph: {
        nodes: [start, { nodeId: type, type, version: 1, inputs: {}, config }],
        edges: [{ from: { nodeId: "start" }, to: { nodeId: type } }],
      },
    });
  }
  return {
    api,
    ctx,
    rt,
    version,
    review: (args: Record<string, unknown>) => review(rt.session, args),
    invoke: (args: Record<string, unknown>, operationRevision: string) =>
      tool.invoke(
        {
          session: rt.session,
          sessionId: rt.id,
          callId: crypto.randomUUID(),
          signal: new AbortController().signal,
          operationRevision,
        } as ToolContext,
        args,
      ),
  };
}

test("draft review compares the saved fields and model budget without approving the next action", async () => {
  const { api, ctx, rt, version, review, invoke } = await reviewFixture("cost-review");
  const content = version("model", {
    prompt: "Неизменённая инструкция",
    maxTokens: 512,
    limits: { run: { usd: 0.25 } },
  });
  const created = await propose({ title: "Расход", content }, ctx);
  if (created.ask) throw Error("fixture");
  const d = created.draft;
  const intent = {
    automationId: d.automationId,
    expectedRevision: d.definitionRevision,
    expectedDraftRevision: d.revision,
    nodeId: "model",
    patch: { maxTokens: 1024, limits: { run: { usd: 0.5 } }, model: "next" },
  };
  const args = { action: "draft", intent };
  const approval = await review(args);
  expect(approval.description).toContain("512 → 1024");
  expect(approval.description).toContain("Добавлено");
  expect(approval.description).toMatch(/Расход.*0\.25 USD.*→.*0\.5 USD/);
  expect(approval.description).toContain("неизвестна");
  expect(approval.description).not.toContain("Неизменённая инструкция");
  expect(api.get(rt.id, d.automationId).draft?.revision).toBe(d.revision);
  expect((await invoke(args, approval.revision)).isError).not.toBe(true);
  expect((await invoke(args, approval.revision)).isError).toBe(true);
  expect((await review(args)).revision).toBe("invalid");
});

test("review distinguishes draft from live version, removed recipients and open groups", async () => {
  const { api, ctx, rt, version, review, invoke } = await reviewFixture("live-review");
  const { id } = rt;
  const created = await propose(
    { title: "Оповещение", content: version("notify", { text: "На старте", target: "chat" }) },
    ctx,
  );
  if (created.ask) throw Error("fixture");
  const d = created.draft,
    { automationId } = d;
  api.publish(id, d.draftId, { ...reviewOf(d), confirmed: true, requestId: crypto.randomUUID() });
  const edit = {
    automationId,
    expectedRevision: api.get(id, automationId).definition.revision,
    expectedDraftRevision: 0,
    nodeId: "notify",
    patch: { text: "Черновой текст" },
  };
  const first = await propose(edit, ctx);
  if (first.ask) throw Error("fixture");
  const draft = first.draft;
  const change = await review({
    action: "draft",
    intent: {
      ...edit,
      expectedRevision: draft.definitionRevision,
      expectedDraftRevision: draft.revision,
      patch: { text: "Итог" },
    },
  });
  expect(change.description).toContain('"Черновой текст" → "Итог"');
  expect(change.description).not.toContain("На старте");
  expect(change.description).toMatch(/групп.*v1/i);

  const args = { action: "publish", automationId };
  const original = await review(args);
  api.save(
    id,
    {
      ...reviewOf(draft),
      title: "Журнал",
      content: version("log", {}),
      requestId: crypto.randomUUID(),
    },
    draft.draftId,
  );
  const conflict = await invoke(args, original.revision);
  expect(conflict.isError).toBe(true);
  expect(conflict.detail).toContain("Конфликт");
  expect(conflict.content[0]).toMatchObject({
    type: "text",
    text: expect.stringContaining('Название · "Оповещение" → "Журнал"'),
  });
  const before = await review(args);
  expect(before.description).toContain('Название · "Оповещение" → "Журнал"');
  expect(before.description).toMatch(/Удалено.*notify/);
  expect(before.description).toMatch(/Добавлено.*log/);
  expect(before.description).toMatch(/Права.*notify.*→/);
  expect(before.description).toMatch(/Адресаты.*chat.*→/);
  expect(before.description).not.toContain("Черновой текст");
  ctx.state.log
    .automationStore((db) => new AutomationGroups(db))
    .acceptMember(
      {
        automationId,
        version: 1,
        scope: id,
        recipient: "chat",
        nodeId: "join",
        key: "x",
        runId: "open",
        policy: { kind: "batch" },
      },
      { id: "item", fields: {} },
      Date.now(),
    );
  expect(api.execution.pending(automationId, 1)).toBe(true);
  const pending = await review(args);
  expect(pending.description).toMatch(/групп.*v1.*публикац.*закрыти/i);
  expect((await invoke(args, before.revision)).isError).toBe(true);
  expect(api.get(id, automationId).definition.currentVersion).toBe(1);
});

test("only a fresh turn can publish a reviewed, valid change", async () => {
  const { api, ctx, rt, version, review, invoke } = await reviewFixture("publish-review");
  const old = await propose(
    { title: "Публикация", content: version("notify", { text: "Раньше" }) },
    ctx,
  );
  if (old.ask) throw Error("fixture");
  const d = old.draft;
  const args = {
    action: "draft",
    intent: {
      automationId: d.automationId,
      expectedRevision: d.definitionRevision,
      expectedDraftRevision: d.revision,
      nodeId: "notify",
      patch: { text: "Теперь" },
    },
  };
  const edit = await review(args);
  expect((await invoke(args, edit.revision)).isError).not.toBe(true);
  const publish = { action: "publish", automationId: d.automationId };
  expect((await review(publish)).revision).toBe("invalid");
  const next = await reviewFixture(rt.id);
  const approval = await next.review(publish);
  expect(approval.description).toContain("Теперь");
  expect(approval.description).not.toContain("Раньше");
  expect((await next.invoke(publish, approval.revision)).isError).not.toBe(true);
  expect(api.get(rt.id, d.automationId).definition.currentVersion).toBe(1);
});

test("a conflicting edit shows the other change and proposes a new review without overwriting it", async () => {
  const { api, ctx, rt, version, review, invoke } = await reviewFixture("conflict-review");
  const old = await propose(
    { title: "Правка", content: version("notify", { text: "Исходное" }) },
    ctx,
  );
  if (old.ask) throw Error("fixture");
  const d = old.draft;
  const intent = {
    automationId: d.automationId,
    expectedRevision: d.definitionRevision,
    expectedDraftRevision: d.revision,
    nodeId: "notify",
    patch: { text: "Мой вариант" },
  };
  const args = { action: "draft", intent };
  const approval = await review(args);
  const revoked = await review(args);
  const other = await propose(
    { ...intent, patch: { text: "Чужое изменение", target: "chat" } },
    ctx,
  );
  if (other.ask) throw Error("fixture");
  const conflict = await invoke(args, approval.revision);
  expect(conflict.isError).toBe(true);
  const part = conflict.content[0];
  if (part?.type !== "text") throw Error("missing conflict");
  expect(part.text).toContain("Конфликт");
  expect(part.text).toContain('"Исходное" → "Чужое изменение"');
  expect(part.text).toContain('"Чужое изменение" → "Мой вариант"');
  expect(part.text).toContain("новое подтверждение");
  const proposed = JSON.parse(part.text.split("\n").at(-1) ?? "");
  expect(proposed).toEqual({
    action: "draft",
    intent: { ...intent, expectedDraftRevision: other.draft.revision },
  });
  const stale = await review(args);
  expect(stale.revision).toBe("invalid");
  expect(stale.description).toContain('"Чужое изменение" → "Мой вариант"');
  const read = () => api.get(rt.id, d.automationId).draft;
  expect(read()?.revision).toBe(other.draft.revision);
  expect((await invoke(proposed, approval.revision)).isError).toBe(true);
  ctx.allowed = () => false;
  const hidden = await invoke(args, revoked.revision);
  expect(JSON.stringify(hidden)).not.toContain("Чужое изменение");
  expect((await review(args)).description).not.toContain("Чужое изменение");
  ctx.allowed = () => true;
  const fresh = await review(proposed);
  expect((await invoke(proposed, fresh.revision)).isError).toBe(false);
  expect(read()?.content.graph.nodes[1]?.config).toEqual({ text: "Мой вариант", target: "chat" });
});
