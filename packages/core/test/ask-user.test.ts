import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Agent,
  AgentManager,
  type AgentOptions,
  approveAll,
  askUser,
  defineTool,
  EventLog,
  FakeProvider,
  ok,
  Policy,
  Rules,
  Session,
  type TurnInput,
  Workspace,
} from "@luna/core";
import {
  type ApprovalRequest,
  assistantMessage,
  type Message,
  resultText,
  TurnEvent,
} from "@luna/protocol";
import { z } from "zod";

let dir: string;
let workspace: Workspace;
let log: EventLog;
let session: Session;
let provider: FakeProvider;
let runs: number;
const question = { question: "Выбор?", options: ["A", "B"] };
const ask = FakeProvider.call("ask_user", question, "q");
const action = FakeProvider.call("change", {}, "q");
const answer = (...answers: string[]) => ({ type: "edit", args: { answers } });
const change = defineTool({
  name: "change",
  description: "test",
  params: z.object({}),
  mutating: true,
  describe: () => "change",
  async run() {
    runs++;
    return ok("changed");
  },
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ask-user-"));
  workspace = new Workspace(dir);
  log = new EventLog(":memory:");
  session = Session.create(log, workspace.root);
  runs = 0;
});
afterEach(() => {
  log.close();
  rmSync(dir, { recursive: true, force: true });
});

function agent(script: Message[], options: Partial<AgentOptions> = {}) {
  provider = new FakeProvider([...script, FakeProvider.text("done")]);
  return new Agent({
    workspace,
    model: "fake",
    provider,
    system: "sys",
    questionPrompt: " ask_user",
    policy: new Policy({ workspace, approvalTools: new Set(["change"]) }),
    tools: [askUser, change],
    ...options,
  });
}

async function run(
  a: Agent,
  respond?: (request: ApprovalRequest) => void,
  input: Partial<TurnInput> = {},
) {
  const events: TurnEvent[] = [];
  for await (const event of a.run(session, { text: "go", ...input })) {
    events.push(TurnEvent.parse(event));
    if (event.event === "approval_needed") {
      if (!respond) throw Error("Unexpected question");
      for (const request of event.value.action_requests) respond(request);
    }
  }
  expect(session.pendingApprovals()).toEqual([]);
  return events;
}

function result(index = 1) {
  const block = provider.requests[index]?.messages.at(-1)?.content[0];
  if (block?.type !== "tool_result") throw Error("missing result");
  return { error: block.is_error, text: resultText(block) };
}

test("даже full и автоодобрение действий ждут живой ответ в интерактивном ходе", async () => {
  const a = agent([FakeProvider.call("ask_user", { ...question, multiple: true }, "q")], {
    policy: new Policy({ workspace, access: "full" }),
    approver: approveAll,
  });
  const events = await run(a, (request) => {
    expect(request).toMatchObject({
      name: "ask_user",
      suggested_rule: "",
      args: { ...question, multiple: true },
    });
    expect(request.call_id).not.toBe("q");
    expect(session.pendingApprovals()).toEqual([request.call_id]);
    session.decide(request.call_id, answer("B", " другое "));
  });
  expect(events.at(-1)?.event).toBe("turn_done");
  expect(JSON.parse(result().text)).toEqual({ answers: ["B", "другое"] });
  expect(log.records(session.id).some((r) => r.type === "approval")).toBe(false);
});

test("правило ask не открывает второй диалог, пропуск не разрешает следующее действие", async () => {
  const policy = new Policy({
    workspace,
    rules: new Rules({ ask: ["ask_user"] }),
    approvalTools: new Set(["change", "ask_user"]),
  });
  const names: string[] = [];
  await run(agent([ask, action], { policy }), (request) => {
    names.push(request.name);
    session.decide(request.call_id, { type: "reject" });
  });
  expect(names).toEqual(["ask_user", "change"]);
  expect(JSON.parse(result().text)).toEqual({ skipped: true });
  expect(runs).toBe(0);
});

test("свой ответ не заменяет подтверждение следующего действия", async () => {
  const a = agent([ask, action]);
  const names: string[] = [];
  await run(a, ({ name, call_id }) => {
    names.push(name);
    session.decide(call_id, name === "ask_user" ? answer("да") : { type: "reject" });
  });
  expect(names).toEqual(["ask_user", "change"]);
  expect(JSON.parse(result().text)).toEqual({ answers: ["да"] });
  expect(result(2).error).toBe(true);
  expect(runs).toBe(0);
});

test("запрет вопроса сохраняется, подмена встроенного инструмента не даёт прав", async () => {
  await run(
    agent([ask], {
      policy: new Policy({ workspace, access: "full", rules: new Rules({ deny: ["ask_user"] }) }),
    }),
  );
  expect(result().error).toBe(true);
  await run(
    agent([ask], {
      tools: [{ ...change, name: "ask_user", spec: { ...change.spec, name: "ask_user" } }],
      policy: new Policy({ workspace, access: "full" }),
    }),
  );
  expect(result().error).toBe(true);
  expect(runs).toBe(0);
});

test("ответ с повторным call_id не разрешает действие, не сохраняет always", async () => {
  const a = agent([ask, action]);
  const names: string[] = [];
  let questionId = "";
  await run(a, ({ name, call_id }) => {
    names.push(name);
    const stale = { ...answer("да"), always: "change" };
    if (name === "ask_user") {
      questionId = call_id;
      session.decide(questionId, stale);
      return;
    }
    expect(() => session.decide(questionId, stale)).toThrow();
    expect(session.pendingApprovals()).toEqual([call_id]);
    session.decide(call_id, { type: "reject" });
  });
  expect(names).toEqual(["ask_user", "change"]);
  expect(result().error).toBe(true);
  expect(result(2).error).toBe(true);
  expect(a.policy.rules.allow).toEqual([]);
  expect(runs).toBe(0);
});

test("вопрос не вытесняет параллельное подтверждение с тем же ID модели", async () => {
  const other = session.expectDecision("q");
  await run(agent([ask]), ({ call_id }) => {
    session.decide(call_id, answer("А"));
    expect(session.pendingApprovals()).toEqual(["q"]);
    session.decide("q", { type: "reject" });
  });
  expect(await other).toEqual({ type: "reject" });
  expect(JSON.parse(result().text)).toEqual({ answers: ["А"] });
});

test("даже точная копия ID прошлого вопроса в вызове модели не разрешает действие", async () => {
  let previous = "";
  await run(agent([ask]), ({ call_id }) => {
    previous = call_id;
    session.decide(previous, answer("А"));
  });
  const events = await run(agent([FakeProvider.call("change", {}, previous)]), ({ call_id }) => {
    expect(call_id).not.toBe(previous);
    expect(() => session.decide(previous, answer("А"))).toThrow();
    session.decide(call_id, { type: "approve" });
  });
  const ids = events.flatMap((event) => {
    if (event.event === "approval_needed") return event.value.action_requests.map((r) => r.call_id);
    if (event.event === "tool_started" || event.event === "tool_finished") return [event.call_id];
    return [];
  });
  expect(ids).toHaveLength(3);
  expect(new Set(ids).size).toBe(1);
  expect(provider.requests[1]?.messages.at(-1)?.content[0]).toMatchObject({ call_id: previous });
  expect(runs).toBe(1);
});

test("обязательное подтверждение survey_submit принимает edit с полем answers", async () => {
  const survey = defineTool({
    name: "survey_submit",
    description: "test",
    params: z.object({ answers: z.array(z.string()) }),
    async run({ answers }) {
      runs++;
      return ok(JSON.stringify(answers));
    },
  });
  const submit = FakeProvider.call(survey.name, { answers: ["A"] }, "q");
  const a = agent([submit, ask, submit], {
    tools: [askUser, { ...survey, requiresApproval: true }],
  });
  let previous = "";
  await run(a, ({ name, call_id }) => {
    if (name === "ask_user") {
      previous = call_id;
      session.decide(call_id, answer("A"));
    } else {
      if (previous) expect(() => session.decide(previous, answer("A"))).toThrow();
      session.decide(call_id, answer("B"));
    }
  });
  expect(result()).toEqual({ error: false, text: '["B"]' });
  expect(result(3)).toEqual(result());
  expect(runs).toBe(2);
});

test("ошибки формата ответа не становятся выбором или разрешением", async () => {
  for (const decision of [
    { type: "approve", always: "change" },
    answer(),
    answer(" "),
    answer("A", "B"),
    answer("x".repeat(4001)),
    { type: "edit", args: { answers: [1] } },
    { type: "edit", args: { answers: ["A"], path: "test" } },
  ]) {
    const a = agent([ask]);
    await run(a, (request) => session.decide(request.call_id, decision));
    expect(result().error).toBe(true);
    expect(a.policy.rules.allow).toEqual([]);
  }
});

test("multiple принимает все шесть вариантов и один свой ответ без повторов", async () => {
  const options = ["1", "2", "3", "4", "5", "6"];
  const message = FakeProvider.call("ask_user", { ...question, options, multiple: true });
  const answers = [...options, "x".repeat(4000)];
  await run(agent([message]), ({ call_id }) => session.decide(call_id, answer(...answers)));
  expect(JSON.parse(result().text)).toEqual({ answers });
  for (const invalid of [
    ["1", " 1 "],
    ["a", "b"],
    [...answers, "8"],
  ]) {
    await run(agent([message]), ({ call_id }) => session.decide(call_id, answer(...invalid)));
    expect(result().error).toBe(true);
  }
});

test("некорректные вопросы и смешанные пачки отклоняются до подтверждений", async () => {
  for (const message of [
    FakeProvider.call("ask_user", { question: " " }),
    assistantMessage([...ask.content, ...FakeProvider.call("change", {}, "other").content]),
    assistantMessage([...ask.content, ...FakeProvider.call("ask_user", question, "other").content]),
  ]) {
    await run(agent([message], { policy: new Policy({ access: "full" }) }));
    expect(result().error).toBe(true);
    expect(runs).toBe(0);
  }
});

test("отмена и закрытие генератора снимают ожидание, позднее решение отклоняется", async () => {
  let id = "";
  const events = await run(agent([ask]), (request) => {
    id = request.call_id;
    session.cancelTurn();
  });
  expect(events.at(-1)?.event).toBe("cancelled");
  expect(() => session.decide(id, answer("A"))).toThrow();
  for await (const e of agent([ask]).run(session, { text: "again" })) {
    if (e.event === "approval_needed") break;
  }
  expect(session.pendingApprovals()).toEqual([]);
});

test("без ввода, в фоне и по расписанию нет ни схемы, ни ожидания, ни подсказки", async () => {
  for (const input of [{ interactive: false }, { background: true }, { scheduled: true }]) {
    await run(agent([ask]), undefined, input);
    expect(provider.requests[0]?.tools.map((t) => t.name)).not.toContain("ask_user");
    expect(provider.requests[0]?.system).not.toContain("ask_user");
    expect(result().error).toBe(true);
  }
});

test("отсоединённый запуск без слушателей не ждёт ответа", async () => {
  const manager = new AgentManager({ unattendedMs: 50 });
  try {
    manager.start(agent([ask]), session, "go");
    expect((await manager.wait(session.id)).status).toBe("done");
    expect(result().error).toBe(true);
    expect(session.pendingApprovals()).toEqual([]);
  } finally {
    await manager.shutdown();
  }
});
