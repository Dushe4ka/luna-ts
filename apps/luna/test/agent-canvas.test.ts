import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AccessLevel, AgentManager, EventLog, FakeProvider, toAbsPath } from "@luna/core";
import { makeSessionBuild, RuntimeRegistry } from "../src/server/runtime.ts";
import { historyEntries } from "../src/server/turns.ts";
import { cleanup, type Env, makeEnv } from "./support/server.ts";

let tmp: string;
let env: Env;
let wd: string;
let log: EventLog;
let registry: RuntimeRegistry;
let provider: FakeProvider;

beforeEach(() => {
  ({ tmp, env } = makeEnv("canvas-"));
  wd = join(tmp, "project");
  mkdirSync(wd);
  log = new EventLog(":memory:");
  log.create(toAbsPath(wd), { id: "chat" });
  registry = new RuntimeRegistry(makeSessionBuild({ env, providerFactory: () => provider }), {
    log,
    env,
    manager: new AgentManager(),
  });
});

afterEach(async () => {
  await registry.aclose();
  log.close();
  cleanup(tmp);
});

async function turn(
  calls: Record<string, unknown>[],
  opts: { access?: AccessLevel; plan?: boolean; reject?: boolean } = {},
) {
  provider = new FakeProvider([
    ...calls.map((args, i) => FakeProvider.call("canvas", args, `call-${i}`)),
    FakeProvider.text("готово"),
  ]);
  const rt = await registry.get("chat", wd);
  rt.state.access = opts.access ?? "auto";
  rt.state.plan = opts.plan ?? false;
  const { agent } = await rt.bundle();
  const approvals: string[] = [];
  const details: string[] = [];
  let turnId = "";
  for await (const event of agent.run(rt.session, { text: "Сделай документ на холсте" })) {
    if (event.event === "tool_finished") details.push(event.detail);
    if (event.event === "turn_started") turnId = event.turn_id;
    if (event.event === "approval_needed") {
      for (const request of event.value.action_requests) {
        approvals.push(request.call_id);
        rt.session.decide(request.call_id, { type: opts.reject ? "reject" : "approve" });
      }
    }
  }
  const results = rt.session.messages().flatMap((message) =>
    message.content.flatMap((block) =>
      block.type === "tool_result"
        ? [
            {
              error: block.is_error,
              text: block.content.map((p) => (p.type === "text" ? p.text : "")).join(""),
            },
          ]
        : [],
    ),
  );
  expect(results).toHaveLength(calls.length);
  return { results, turnId, approvals, details };
}

const input = { title: "План", format: "markdown", content: "🌙 Том и Том. Конец" } as const;
const create = { action: "create", ...input };

test("runtime exposes canvas, records the real turn and returns the created ID", async () => {
  const { results, turnId, approvals, details } = await turn([create, { action: "list" }], {
    access: "ask",
  });
  expect(approvals).toEqual(["call-0"]);
  const request = provider.requests[0];
  expect(request?.system).toContain("на холсте");
  expect(request?.system).toContain("suggest");
  expect(request?.system).toContain("UTF-16");
  const tool = request?.tools.find((t) => t.name === "canvas");
  expect(JSON.stringify(tool?.parameters)).toContain("before");
  const [doc] = log.canvasStore().list("chat");
  expect(turnId).toBeTruthy();
  expect(doc).toMatchObject({ ...input, turnId, changes: [] });
  expect(results[0]?.text).toContain(`[canvas:${doc?.id}]`);
  expect(details[0]).toBe(`[canvas:${doc?.id}]`);
  expect(JSON.parse(results[1]?.text ?? "")).toMatchObject([
    { id: doc?.id, version: doc?.version },
  ]);
  expect(readdirSync(wd)).toEqual([]);
});

test("two documents from one turn retain distinct markers in history", async () => {
  const { turnId, details } = await turn([create, { ...create, title: "Пример", format: "code" }]);
  const docs = log.canvasStore().list("chat");
  expect(docs).toHaveLength(2);
  expect(docs.every((doc) => doc.turnId === turnId)).toBe(true);
  const markers = historyEntries(log.records("chat")).flatMap((entry) =>
    entry.role === "tool" ? [entry.detail] : [],
  );
  expect(markers).toEqual(details);
  expect(markers).toEqual(
    [input.title, "Пример"].map(
      (title) => `[canvas:${docs.find((doc) => doc.title === title)?.id}]`,
    ),
  );
});

test("mixed UTF-16 ranges and before produce pending suggestions, stale retries fail", async () => {
  const { id, version } = log.canvasStore().create("chat", input);
  const changes = [
    { before: "Конец", text: "Начало" },
    { start: 3, end: 6, text: "Луна" },
  ];
  const suggest = { action: "suggest", id, version, changes };
  const { results, approvals } = await turn([{ action: "read", id }, suggest, suggest], {
    access: "ask",
  });
  expect(approvals).toEqual(["call-1", "call-2"]);
  expect(JSON.parse(results[0]?.text ?? "")).toMatchObject({ id, version, content: input.content });
  expect(results[1]?.error).toBe(false);
  expect(results[2]?.error).toBe(true);
  expect(results[2]?.text).toContain("stale");
  const [doc] = log.canvasStore().list("chat");
  expect(doc?.content).toBe(input.content);
  expect(doc?.version).toBe(version + 1);
  expect(doc?.changes).toMatchObject([
    { start: 3, end: 6, text: "Луна" },
    { start: 14, end: 19, text: "Начало" },
  ]);
});

test("provider placeholders preserve exact targets, insertion and deletion", async () => {
  const doc = log.canvasStore().create("chat", input);
  const args = {
    action: "suggest",
    id: doc.id,
    version: doc.version,
    format: "markdown",
    content: "",
    title: "",
    offset: 0,
  };
  const { results } = await turn([
    {
      ...args,
      changes: [
        { start: 0, end: 0, before: "", text: "!" },
        { start: 3, end: 6, before: "", text: "Луна" },
        { start: 9, end: 12, before: "Том", text: "" },
        { start: 0, end: 0, before: "Конец", text: "Начало" },
      ],
    },
  ]);
  expect(results[0]?.error).toBe(false);
  expect(log.canvasStore().list("chat")[0]).toMatchObject({
    content: input.content,
    changes: [
      { start: 0, end: 0, text: "!" },
      { start: 3, end: 6, text: "Луна" },
      { start: 9, end: 12, text: "" },
      { start: 14, end: 19, text: "Начало" },
    ],
  });
});

test("nullable alternatives work, incomplete and ambiguous positions never guess", async () => {
  const doc = log.canvasStore().create("chat", input);
  const suggest = { action: "suggest", id: doc.id, version: doc.version };
  const { results } = await turn([
    { ...suggest, changes: [{ before: "Том", start: 0, end: 0, text: "?" }] },
    { ...suggest, changes: [{ before: "Конец", start: 14, text: "?" }] },
    { ...suggest, changes: [{ before: "Конец", start: 3, end: 6, text: "?" }] },
    {
      ...suggest,
      changes: [
        { before: null, start: 3, end: 6, text: "x" },
        { before: "Конец", start: null, end: null, text: "y" },
      ],
    },
  ]);
  expect(results.map((r) => r.error)).toEqual([true, true, true, false]);
  expect(log.canvasStore().list("chat")[0]?.changes).toMatchObject([
    { start: 3, end: 6, text: "x" },
    { start: 14, end: 19, text: "y" },
  ]);
});

test("three consecutive failures on one canvas stop further model calls and leave a visible explanation", async () => {
  const doc = log.canvasStore().create("chat", input);
  const call = {
    action: "suggest",
    id: doc.id,
    version: doc.version,
    changes: [{ before: "Том", text: "?" }],
  };
  const { results } = await turn([call, call, call]);
  expect(results.every((r) => r.error)).toBe(true);
  expect(provider.requests).toHaveLength(3);
  expect(log.canvasStore().list("chat")).toEqual([doc]);
  expect(JSON.stringify((await registry.get("chat", wd)).session.messages().at(-1))).toContain(
    "выделите",
  );
});

test("reading again resets consecutive failures and allows a corrected edit", async () => {
  const doc = log.canvasStore().create("chat", input);
  const call = {
    action: "suggest",
    id: doc.id,
    version: doc.version,
    changes: [{ before: "Том", text: "?" }],
  };
  const { results } = await turn([
    call,
    call,
    { action: "read", id: doc.id },
    call,
    { ...call, changes: [{ start: 3, end: 6, text: "!" }] },
  ]);
  expect(results.map((r) => r.error)).toEqual([true, true, false, true, false]);
});

test("invalid changes are atomic, including ambiguous overlapping matches", async () => {
  const doc = log.canvasStore().create("chat", { ...input, content: "🌙aaa" });
  const suggest = { action: "suggest", id: doc.id, version: doc.version };
  const { results } = await turn([
    ...["aa", "missing", ""].map((before) => ({
      ...suggest,
      changes: [
        { start: 0, end: 2, text: "" },
        { before, text: "b" },
      ],
    })),
    { ...suggest, changes: [{ start: 1, end: 2, text: "x" }] },
    { ...suggest, changes: [{ before: "aaa", start: 2, end: 4, text: "" }] },
    {
      ...suggest,
      changes: [
        { before: "aaa", text: "x" },
        { start: 3, end: 5, text: "" },
      ],
    },
    { ...suggest, changes: [{ start: 0, end: 7, text: "x" }] },
    { ...suggest, changes: [{ before: "aaa" }] },
    { action: "suggest", id: doc.id, changes: [{ before: "aaa", text: "x" }] },
    { action: "review", id: doc.id },
    { action: "save", id: doc.id, content: "x" },
  ]);
  expect(results.every((r) => r.error)).toBe(true);
  expect(results[0]?.text).toContain("ambiguous");
  expect(results[1]?.text).toContain("not found");
  expect(log.canvasStore().list("chat")).toEqual([doc]);
});

test("the model cannot supply session/turn IDs or access another session by document ID", async () => {
  log.create(toAbsPath(wd), { id: "other" });
  const doc = log.canvasStore().create("other", input);
  const { results } = await turn([
    { action: "list" },
    { action: "read", id: doc.id },
    {
      action: "suggest",
      id: doc.id,
      version: doc.version,
      changes: [{ before: "Конец", text: "" }],
    },
    { action: "list", sessionId: "other" },
    { ...create, turnId: "wrong" },
  ]);
  expect(results[0]?.text).toBe("[]");
  expect(results.slice(1).every((r) => r.error && !r.text.includes(input.content))).toBe(true);
  expect(log.canvasStore().list("other")).toEqual([doc]);
  expect(log.canvasStore().list("chat")).toEqual([]);
});

test("plan mode permits reads and denies writes even at full access", async () => {
  const doc = log.canvasStore().create("chat", input);
  const { results } = await turn(
    [
      { action: "list" },
      { action: "read", id: doc.id },
      create,
      {
        action: "suggest",
        id: doc.id,
        version: doc.version,
        changes: [{ before: "Конец", text: "" }],
      },
    ],
    { access: "full", plan: true },
  );
  expect(results.map((r) => r.error)).toEqual([false, false, true, true]);
  expect(log.canvasStore().list("chat")).toEqual([doc]);
});

test("explicit deny applies to all canvas actions", async () => {
  mkdirSync(join(wd, ".luna"));
  writeFileSync(join(wd, ".luna", "permissions.toml"), 'deny = ["canvas:*"]');
  const { results } = await turn([create, { action: "list" }], { access: "full" });
  expect(results.every((r) => r.error && r.text.includes("permission rule"))).toBe(true);
  expect(log.canvasStore().list("chat")).toEqual([]);
});

test("rejected creation leaves the canvas empty", async () => {
  const { approvals } = await turn([create], { access: "ask", reject: true });
  expect(approvals).toEqual(["call-0"]);
  expect(log.canvasStore().list("chat")).toEqual([]);
});

test("long reads continue at a UTF-16 boundary without spilling into the workspace", async () => {
  const content = `${"x".repeat(15_999)}🌙${"\t".repeat(16_000)}`;
  const { id } = log.canvasStore().create("chat", { ...input, content });
  const { results } = await turn([
    { action: "read", id },
    { action: "read", id, offset: 15_999 },
  ]);
  const [first, second] = results.map((r) => JSON.parse(r.text));
  expect(first.nextOffset).toBe(15_999);
  expect(first.content + second.content).toBe(content.slice(0, second.nextOffset));
  expect(readdirSync(wd)).toEqual([]);
});
