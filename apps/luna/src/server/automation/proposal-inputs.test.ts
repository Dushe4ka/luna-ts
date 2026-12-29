import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FakeProvider, Session, type ToolContext, toAbsPath } from "@luna/core";
import {
  type AutomationNode,
  type AutomationValue,
  AutomationVersion,
  userMessage,
} from "@luna/protocol";
import { cleanup, makeApp, makeEnv } from "../../../test/support/server.ts";
import { configPath } from "../../config/config.ts";
import { automationTools } from "../../extensions/automations.ts";
import { shutdown } from "../app.ts";
import { reviewOf } from "./suggestions.ts";

const literal = (value: AutomationValue) => ({ kind: "literal", value }) as const;
const expression = (text: string) => ({ kind: "expression", text }) as const;
const field = { kind: "field", nodeId: "start", field: "data" } as const;

function graph(
  type: string,
  config: AutomationNode["config"] = {},
  inputs: AutomationNode["inputs"] = {},
) {
  const start = { nodeId: "start", version: 1, type: "manual", config: {}, inputs: {} };
  const action = { nodeId: "action", version: 1, type, config, inputs };
  return AutomationVersion.parse({
    schemaVersion: 1,
    settings: {},
    dependencies: [],
    permissions: [],
    graph: {
      nodes:
        type === "signal"
          ? [
              { ...action, nodeId: "start" },
              { ...start, nodeId: "action", type: "log", config: { text: "OK" } },
            ]
          : [start, action],
      edges: [{ from: { nodeId: "start" }, to: { nodeId: "action" } }],
    },
  });
}

function fixture(online = false, answers: AutomationVersion[] = []) {
  const { tmp, env } = makeEnv("proposal-check-");
  writeFileSync(join(tmp, ".luna.toml"), '[model]\nprovider = "ollama"\nname = "fake"\n');
  const app = makeApp(
    { ...env, LUNA_AUTOMATIONS_V1: "1", LUNA_PLUGIN_MODE: online ? "online" : "local" },
    {
      default: answers.map((content) =>
        FakeProvider.text(
          JSON.stringify({
            reply: "Проверьте",
            proposal: { title: "Схема", content, changes: ["Добавлен шаг"] },
          }),
        ),
      ),
    },
  );
  const { state } = app;
  const session = Session.create(state.log, toAbsPath(tmp));
  const api = state.automations;
  if (!api) throw Error("disabled");
  const info = api.require(session.id);
  return {
    app,
    api,
    session,
    env,
    validate: (content: AutomationVersion) => api.validation(content, info),
    async [Symbol.asyncDispose]() {
      await shutdown(app);
      cleanup(tmp);
    },
  };
}

test.each(["calculate", "log", "template"])(
  "assist rejects missing %s input before showing a proposal",
  async (type) => {
    await using f = fixture(false, [graph(type)]);
    const response = await f.app.request(`/sessions/${f.session.id}/automations/assist`, {
      method: "POST",
      headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Схема",
        message: "Добавь шаг",
        content: graph("log", { text: "OK" }),
        history: [],
      }),
    });
    expect(await response.json()).toEqual({ error: "assist_invalid_response" });
    expect(response.status).toBe(502);
  },
);

const telegram = [graph("signal", { name: "telegram" }), graph("approval", { telegram: true })];
test("suggest_automation refuses invalid nodes and disabled Telegram without consuming the chat card", async () => {
  await using f = fixture();
  const { session, app, api } = f;
  expect(app.state.environment.telegram).toBeFalse();
  const ctx = { state: app.state, sessionId: session.id, allowed: () => true };
  const tool = automationTools(ctx, session, true).find((t) => t.name === "suggest_automation");
  if (!tool) throw Error("no tool");
  const suggest = (content: AutomationVersion) =>
    tool.invoke(
      {
        session,
        sessionId: session.id,
        callId: crypto.randomUUID(),
        signal: new AbortController().signal,
      } as ToolContext,
      { title: "Сценарий", summary: "Проверка", content },
    );
  for (const bad of [...telegram, graph("calculate"), graph("log"), graph("template")])
    expect((await suggest(bad)).isError).toBeTrue();
  expect((await suggest(graph("calculate", { value: 0 }))).isError).toBeFalse();
  expect(api.list(session.id).items).toEqual([]);
});

test("Telegram follows the current policy in both the chat and editor", async () => {
  await using f = fixture(true);
  f.app.state.log.append(f.session.id, "user", { message: userMessage("Чат") });
  const headers = { Authorization: "Bearer t", "Content-Type": "application/json" };
  const scope = await f.app.request("/automation-scopes", {
    method: "POST",
    headers,
    body: JSON.stringify({ kind: "project", workdir: f.api.require(f.session.id).workdir }),
  });
  const { sessionId } = (await scope.json()) as { sessionId: string };
  const info = f.api.require(sessionId);
  const response = await f.app.request(`/sessions/${sessionId}/automations/recipients`, {
    headers,
  });
  const { items } = (await response.json()) as { items: { recipient: AutomationValue }[] };
  const recipient = items[0]?.recipient;
  if (!recipient) throw Error("missing recipient");
  const editor = [
    graph("signal", { name: "telegram", recipient }),
    graph("approval", { telegram: true, recipient }),
  ];
  for (const content of editor) expect(f.api.validation(content, info).issues).toEqual([]);
  for (const content of telegram) expect(f.api.validation(content, info).valid).toBeFalse();
  for (const content of telegram) expect(f.validate(content).issues).toEqual([]);
  mkdirSync(dirname(configPath(f.env)), { recursive: true });
  writeFileSync(configPath(f.env), "[network]\noffline = true\n");
  for (const content of telegram) expect(f.validate(content).valid).toBeFalse();
  for (const content of editor) expect(f.api.validation(content, info).valid).toBeFalse();
  expect(f.validate(graph("approval", { telegram: false })).issues).toEqual([]);
  expect(f.validate(graph("signal", { name: "build" })).issues).toEqual([]);
});

test("required arguments, literal types and conditional inputs are checked on the offending node", async () => {
  await using f = fixture();
  for (const content of [
    graph("calculate", { value: "1" }),
    graph("calculate", { value: 5 }, { value: literal(false) }),
    graph("calculate", {}, { value: expression("wrong") }),
    graph("template", {}, { text: literal(42) }),
    graph("log", { text: null }),
    graph("notify", { text: " " }),
    graph("write", { path: "note.txt" }),
    graph("csv", { path: "test.csv" }),
    graph("csv", { path: "test.csv" }, { row: literal([{}]) }),
    graph("ocr", { path: "test.png", page: 0 }),
    graph("transform", { extract: "amount" }),
    graph("if", { condition: { and: [false, "absent"] } }),
    graph("filter", {}, { condition: literal(1) }),
    graph("switch", { cases: ["unbound"] }),
    graph("switch", { cases: [{ port: "yes" }] }),
    graph("sum", {}, { items: literal([]) }),
    graph("plus", {}, { value: literal(null) }),
    graph("plus", { arg: "bad" }, { value: field }),
    graph("replaceText", { arg: "" }, { text: field }),
    graph("take", { arg: "-1" }, { items: field }),
    graph("round", { arg: "9" }, { value: field }),
  ]) {
    expect(f.validate(content).issues.map((issue) => issue.nodeId)).toEqual(["action"]);
  }
});

test.each([
  ["calculate", "value", "Итого {{start.data}}", "invalid_value"],
  ["log", "text", "{{start.data * 2}}", "invalid_text"],
  ["calculate", "value", "{{upper(start.data)}}", "invalid_value"],
  ["log", "text", "{{start.data > 0}}", "invalid_text"],
  ["log", "text", '{{length(["start"].data)}}', "invalid_text"],
  ["log", "text", "{{null ?? start.data * 2}}", "invalid_text"],
  ["filter", "condition", "{{-start.data}}", "invalid_condition"],
])("proposal rejects %s.%s = %s", async (type, key, text, code) => {
  await using f = fixture();
  const result = f.validate(graph(type, {}, { [key]: expression(text) }));
  expect(result.valid).toBeFalse();
  expect(result.issues).toEqual([{ nodeId: "action", code }]);
});

test.each(["if", "filter"])("%s rejects a condition input ignored by config", async (type) => {
  await using f = fixture();
  const condition = expression("{{start.amount > 500000}}");
  for (const content of [
    graph(type, { condition: true }, { condition }),
    graph(type, { condition: false }, { condition: field }),
    graph(type, { condition: "paid" }, { paid: literal(true), condition }),
  ]) {
    expect(f.validate(content).issues).toEqual([{ nodeId: "action", code: "invalid_condition" }]);
    expect(f.api.validation(content, f.api.require(f.session.id), "stored").issues).toEqual([]);
  }
  for (const content of [
    graph(type, { condition: true }),
    graph(type, { condition: false }),
    graph(type, { condition: null }, { condition }),
    graph(type, { condition: "condition" }, { condition }),
    graph(type, { condition: { and: ["paid", { not: "condition" }] } }, { paid: field, condition }),
  ])
    expect(f.validate(content).issues).toEqual([]);
});

test("event filters consume text but cannot override a condition input", async () => {
  await using f = fixture();
  const event = {
    type: "event",
    source: { type: "signal", name: "build" },
    condition: { type: "contains", text: "OK" },
    intervalSeconds: 60,
  };
  const config = { condition: { event } };
  expect(f.validate(graph("filter", config, { text: field })).issues).toEqual([]);
  const ignored = graph("filter", config, { text: field, condition: literal(false) });
  expect(f.validate(ignored).issues).toEqual([{ nodeId: "action", code: "invalid_condition" }]);
});

function withRead(
  type: string,
  inputs: AutomationNode["inputs"],
  config: AutomationNode["config"] = {},
) {
  const content = graph(type, {}, inputs);
  content.graph.nodes.splice(1, 0, {
    nodeId: "doc",
    label: "Документ",
    type: "read",
    version: 1,
    config: { path: "invoice.pdf", ...config },
    inputs: {},
  });
  content.graph.edges = [
    { from: { nodeId: "start", port: "out" }, to: { nodeId: "doc", port: "in" } },
    { from: { nodeId: "doc", port: "out" }, to: { nodeId: "action", port: "in" } },
  ];
  return content;
}

test("proposals reject required read.amount by resolved ID on the consuming step", async () => {
  await using f = fixture();
  const condition = expression("{{doc.amount > 500000}}");
  for (const content of [
    withRead("if", { condition }),
    withRead("filter", { condition: expression("{{500000 < Документ.amount}}") }),
    withRead("if", { condition: expression('{{["doc"]["amount"] >= 500000}}') }),
    withRead("if", {
      condition: { ...expression("{{bill.amount > 0}}"), refs: [{ name: "bill", nodeId: "doc" }] },
    }),
    withRead("if", { condition }, { as: "file", extract: "amount" }),
    withRead("calculate", { value: { kind: "field", nodeId: "doc", field: "amount" } }),
    withRead("log", { text: expression("Сумма {{doc.amount}}") }),
    withRead("if", { condition: expression("{{(doc.amount > 500000) ?? false}}") }),
    withRead("if", { condition: expression("{{true && doc.amount > 0}}") }),
    withRead("if", { condition: expression("{{false || doc.amount > 0}}") }),
  ]) {
    expect(f.validate(content).issues).toEqual([{ nodeId: "action", code: "missing_field" }]);
    expect(f.api.validation(content, f.api.require(f.session.id), "stored").issues).toEqual([]);
  }
});

test("read.amount allows extraction, defaults, lazy branches and other sources", async () => {
  await using f = fixture();
  for (const text of [
    "{{(doc.amount ?? 0) > 500000}}",
    "{{(doc.amount ?? start.amount ?? 0) > 500000}}",
    "{{(start.amount ?? doc.amount) > 500000}}",
    "{{false && doc.amount > 500000}}",
    "{{start.paid || doc.amount > 500000}}",
    '{{contains(doc.text, "doc.amount")}}',
    "{{start.amount > 500000}}",
  ])
    expect(f.validate(withRead("if", { condition: expression(text) })).issues).toEqual([]);
  const condition = expression("{{doc.amount > 500000}}");
  const pinned = { ...condition, refs: [{ name: "doc", nodeId: "start" }] };
  const fallback = { kind: "field", nodeId: "doc", field: "amount", default: 0 } as const;
  expect(f.validate(withRead("if", { condition: pinned })).issues).toEqual([]);
  expect(f.validate(withRead("if", { condition }, { extract: "amount" })).issues).toEqual([]);
  expect(f.validate(withRead("calculate", { value: fallback })).issues).toEqual([]);
});

test("proposal accepts matching expression types and unknown runtime values", async () => {
  await using f = fixture();
  const pinned = {
    ...expression("{{length(Источник.data)}}"),
    refs: [{ name: "Источник", nodeId: "start" }],
  };
  for (const content of [
    graph("calculate", {}, { value: expression("{{start.data * 2}}") }),
    graph("log", {}, { text: expression("Итого {{start.data}}") }),
    graph("log", {}, { text: expression("{{upper(start.data)}}") }),
    graph("calculate", {}, { value: pinned }),
    graph("filter", {}, { condition: expression("{{start.data > 0}}") }),
    graph("calculate", {}, { value: expression("{{start.data}}") }),
    graph("log", {}, { text: expression("{{start.data}}") }),
    graph("log", {}, { text: expression("{{start.data ?? 0}}") }),
    graph("plus", {}, { value: expression("{{start.data * 2}}") }),
    graph("transform", { extract: "amount" }, { text: expression("{{trim(start.data)}}") }),
  ])
    expect(f.validate(content).issues).toEqual([]);
  expect(f.validate(graph("log", {}, { text: pinned })).issues).toEqual([
    { nodeId: "action", code: "invalid_text" },
  ]);
});

test("defaults, zero, false, expressions and references survive proposal validation", async () => {
  await using f = fixture();
  for (const content of [
    graph("calculate", { value: 0 }),
    graph("calculate", { value: 0 }, { value: literal(null) }),
    graph("calculate", {}, { value: expression("{{2 * 3}}") }),
    graph("calculate", {}, { value: field }),
    graph("log", { text: "OK" }),
    graph("template", {}, { text: expression("Итого {{start.data}}") }),
    graph("notify", {}, { text: field }),
    graph("write", { path: "note.txt", text: "" }),
    graph("csv", { path: "test.csv" }, { row: literal({ value: 0 }) }),
    graph("transform", { extract: "amount" }, { row: field }),
    graph("transform", { extract: "amount" }, { row: literal({ Сумма: 10 }) }),
    graph("if", { condition: { not: "x" } }, { x: literal(false) }),
    graph("switch", { cases: ["x"] }, { x: field }),
    graph("default"),
    graph("plus", {}, { value: literal(0) }),
  ])
    expect(f.validate(content).issues).toEqual([]);
});

test("loop arguments match the selected kind even with both exits connected", async () => {
  await using f = fixture();
  function loop(config: AutomationNode["config"], inputs: AutomationNode["inputs"] = {}) {
    const content = graph("loop", config, inputs);
    for (const port of ["body", "done"]) {
      content.graph.nodes.push({
        type: "log",
        nodeId: port,
        version: 1,
        config: { text: port },
        inputs: {},
      });
      content.graph.edges.push({
        from: { nodeId: "action", port },
        to: { nodeId: port, port: "in" },
      });
    }
    return f.validate(content).issues;
  }
  for (const kind of ["repeat", "each", "while", "until", "unknown"])
    expect(loop({ kind })).toEqual([{ nodeId: "action", code: "invalid_loop" }]);
  expect(loop({ kind: "repeat", count: 1001 })).not.toEqual([]);
  expect(loop({ kind: "repeat", count: 0 })).toEqual([]);
  expect(loop({ kind: "repeat" }, { count: expression("{{length(start.data)}}") })).toEqual([]);
  expect(loop({ kind: "each" }, { items: expression("{{length(start.data)}}") })).toEqual([
    { nodeId: "action", code: "invalid_loop" },
  ]);
  expect(loop({ kind: "each" }, { items: field })).toEqual([]);
  expect(loop({ kind: "while" }, { condition: literal(false) })).toEqual([]);
});

test("stored drafts keep local approval fallback and runtime error routing", async () => {
  await using f = fixture();
  for (const content of [
    graph("approval", { telegram: true }),
    graph("calculate", { onError: "skip" }),
  ]) {
    expect(f.validate(content).valid).toBeFalse();
    const draft = f.api.save(f.session.id, {
      title: "Сценарий",
      requestId: crypto.randomUUID(),
      baseVersion: 0,
      expectedRevision: 0,
      expectedDraftRevision: 0,
      content,
    });
    expect(f.api.validate(f.session.id, draft.draftId, reviewOf(draft)).issues).toEqual([]);
  }
});
