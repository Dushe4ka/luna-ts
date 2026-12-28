import { afterEach, expect, test } from "bun:test";
import { FakeProvider, toAbsPath } from "@luna/core";
import { AutomationVersion } from "@luna/protocol";
import { shutdown } from "../src/server/app.ts";
import { fromTurn, propose } from "../src/server/automation/suggestions.ts";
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
afterEach(async () => {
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
