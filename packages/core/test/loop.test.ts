import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Agent,
  type AgentOptions,
  type ApprovalDecision,
  type Approver,
  approveAll,
  buildContext,
  builtinTools,
  defineTool,
  EventLog,
  FakeProvider,
  LunaError,
  ok,
  PathLocks,
  Policy,
  ProviderError,
  Rules,
  rejectAll,
  runArgv,
  Session,
  type Tool,
  toAbsPath,
  UndoJournal,
  Workspace,
} from "@luna/core";
import {
  type ApprovalRequest,
  assistantMessage,
  type Message,
  messageText,
  type TurnEvent,
  TurnEvent as TurnEventSchema,
} from "@luna/protocol";
import { z } from "zod";
import { BEGIN_TURN, END_TURN } from "../src/util/turnctl.ts";

let dir: string;
let log: EventLog;
let ws: Workspace;
let sid: string;
let session: Session;

// каталог состояния /undo — вне проекта (внутри него undo выключается)
let stateDir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "цикл-"));
  stateDir = mkdtempSync(join(tmpdir(), "цикл-state-"));
  writeFileSync(join(dir, "a.txt"), "alpha\n");
  writeFileSync(join(dir, "b.txt"), "beta\n");
  ws = new Workspace(dir);
  log = new EventLog(":memory:");
  sid = log.create(ws.root);
  session = Session.open(log, sid);
});
/**
 * Удалить временный каталог с повторами. Windows: убитый процесс (sleep в Git Bash) ещё
 * держит рабочую папку — на CI дольше, чем покрывают `maxRetries` самого `rmSync` (EBUSY).
 * Повторяем с паузой до ~10 с, не блокируя цикл событий.
 */
async function removeTree(path: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const busy = code === "EBUSY" || code === "EPERM" || code === "ENOTEMPTY";
      if (!busy || attempt >= 20) throw err;
      await Bun.sleep(500);
    }
  }
}

// таймаут хука по умолчанию (5 с) меньше бюджета повторов `removeTree`
afterEach(async () => {
  await removeTree(dir);
  await removeTree(stateDir);
}, 25_000);

/** Агент для теста; `undo` — журнал /undo сессии теста (`session.undoJournal`). */
function agent(
  provider: FakeProvider,
  { undo, ...extra }: Partial<AgentOptions> & { undo?: UndoJournal } = {},
): Agent {
  if (undo !== undefined) session = Session.open(log, sid, { undo });
  return new Agent({
    provider,
    model: "m",
    system: "sys",
    tools: builtinTools(),
    workspace: ws,
    policy: new Policy({ workspace: ws }),
    ...extra,
  });
}
/** Ход целиком; каждое событие обязано проходить zod-схему протокола. */
async function turn(a: Agent, text: string, signal?: AbortSignal): Promise<TurnEvent[]> {
  const out: TurnEvent[] = [];
  for await (const e of a.run(session, { text }, signal)) {
    TurnEventSchema.parse(e);
    out.push(e);
  }
  return out;
}
/** Текст результата инструмента `callId` из журнала. */
function resultText(callId: string): { text: string; isError: boolean } {
  for (const r of [...log.records(sid)].reverse()) {
    if (r.type !== "tool_results") continue;
    const message = r.payload.message as {
      content: Array<{ call_id: string; is_error: boolean; content: Array<{ text?: string }> }>;
    };
    const block = message.content.find((b) => b.call_id === callId);
    if (block) {
      return { text: block.content.map((c) => c.text ?? "").join(""), isError: block.is_error };
    }
  }
  throw new Error(`no result for ${callId}`);
}
const notices = (events: TurnEvent[], level?: string) =>
  events.flatMap((e) =>
    e.event === "notice" && (level === undefined || e.level === level) ? [e.text] : [],
  );
const asked = (events: TurnEvent[]) =>
  events.flatMap((e) =>
    e.event === "approval_needed" ? e.value.action_requests.map((r) => r.call_id) : [],
  );
const names = (events: TurnEvent[]) => events.map((e) => e.event);

describe("Agent.run", () => {
  test("provider citations split across deltas never reach the stream or journal", async () => {
    const plain = "Псков [афиша](https://example.org) [S1] turn0search1 \uE200other\uE201";
    const raw =
      "Псков \uE200cite\uE202turn0search1\uE202turn2view3\uE201" +
      plain.slice(6) +
      "\uE200cite\uE202turn1search0\uE201";
    const events = await turn(
      agent(new FakeProvider([Array.from(raw, (text) => ({ type: "text_delta" as const, text }))])),
      "go",
    );
    expect(events.flatMap((e) => (e.event === "text_delta" ? [e.text] : [])).join("")).toBe(plain);
    expect(log.records(sid).find((r) => r.type === "assistant")?.payload.message).toEqual(
      FakeProvider.text(plain),
    );
  });

  test("a provider marker cut off at the token limit does not leak into the reply", async () => {
    const fake = new FakeProvider([FakeProvider.text("Ответ\uE200cite\uE202turn0search")]);
    const events = await turn(agent(fake), "go");
    expect(events.flatMap((e) => (e.event === "text_delta" ? [e.text] : [])).join("")).toBe(
      "Ответ",
    );
  });

  test("plain answer", async () => {
    const events = await turn(agent(new FakeProvider([FakeProvider.text("hi")])), "hello");
    expect(names(events)).toEqual(["turn_started", "text_delta", "usage_delta", "turn_done"]);
    expect(events.at(-1)).toMatchObject({
      stop_reason: "end",
      cost: null,
      usage: { input: 10, output: 5 },
    });
    expect(log.records(sid).map((r) => r.type)).toEqual([
      "turn_started",
      "user",
      "assistant",
      "turn_done",
    ]);
  });

  test("tool call, then the model sees the result", async () => {
    const fake = new FakeProvider([
      FakeProvider.call("read_file", { file_path: "a.txt" }),
      FakeProvider.text("done"),
    ]);
    const events = await turn(agent(fake), "read a");
    expect(names(events)).toContain("tool_started");
    expect(events.find((e) => e.event === "tool_finished")).toMatchObject({
      ok: true,
      name: "read_file",
    });
    const second = fake.requests[1]?.messages.at(-1);
    expect(second?.role).toBe("tool");
    expect(JSON.stringify(second)).toContain("alpha");
    expect(fake.requests[0]?.tools.map((t) => t.name)).toContain("edit_file");
    expect(asked(events)).toEqual([]);
  });

  test("parallel calls run and results keep call order", async () => {
    const both = assistantMessage([
      { type: "tool_call", id: "c1", name: "read_file", args: { file_path: "a.txt" }, extra: {} },
      { type: "tool_call", id: "c2", name: "read_file", args: { file_path: "b.txt" }, extra: {} },
    ]);
    const fake = new FakeProvider([both, FakeProvider.text("ok")]);
    await turn(agent(fake), "read both");
    const results = fake.requests[1]?.messages
      .at(-1)
      ?.content.map((b) => (b as { call_id: string }).call_id);
    expect(results).toEqual(["c1", "c2"]);
  });

  test("unknown tool and invalid JSON become error results; the turn goes on", async () => {
    const fake = new FakeProvider([
      FakeProvider.call("teleport", {}),
      [
        { type: "tool_call_start", index: 0, id: "c9", name: "ls" },
        { type: "tool_call_delta", index: 0, argsJson: "{bad" },
        { type: "stop", reason: "tool_use" },
      ],
      FakeProvider.text("sorry"),
    ]);
    const events = await turn(agent(fake), "go");
    const finished = events.filter((e) => e.event === "tool_finished");
    expect(finished.map((e) => (e as { ok: boolean }).ok)).toEqual([false, false]);
    expect(events.at(-1)?.event).toBe("turn_done");
  });

  test("mutating tools are rejected by rejectAll and run with approveAll", async () => {
    const script = () => [
      FakeProvider.call("write_file", { file_path: "n.txt", content: "x" }),
      FakeProvider.text("ok"),
    ];
    const rejected = await turn(agent(new FakeProvider(script()), { approver: rejectAll }), "w");
    expect(rejected.find((e) => e.event === "tool_finished")).toMatchObject({ ok: false });
    expect(resultText("call_write_file").text).toBe(
      "rejected by the user: write_file needs approval; rerun with --yes to allow changes",
    );
    expect(() => readFileSync(join(dir, "n.txt"))).toThrow();
    await turn(agent(new FakeProvider(script()), { approver: approveAll }), "write");
    expect(readFileSync(join(dir, "n.txt"), "utf8")).toBe("x");
  });

  test("max steps", async () => {
    const fake = new FakeProvider([FakeProvider.call("ls", {}), FakeProvider.call("ls", {})]);
    const events = await turn(agent(fake, { maxSteps: 2 }), "loop");
    expect(notices(events, "warn")).toEqual(["stopped after max_steps=2 model calls"]);
    expect(events.at(-1)).toMatchObject({ event: "turn_done", stop_reason: "max_steps" });
  });

  test("provider error ends the turn consistently; the next turn works", async () => {
    const fake = new FakeProvider([
      [new ProviderError("bad key", "auth", 401)],
      FakeProvider.text("back"),
    ]);
    const a = agent(fake);
    const first = await turn(a, "one");
    expect(first.at(-1)).toMatchObject({ event: "error", kind: "auth" });
    expect(log.records(sid).at(-1)?.type).toBe("turn_error");
    expect((await turn(a, "two")).at(-1)?.event).toBe("turn_done");
  });

  test("a non-ProviderError from the provider ends the turn with an error event", async () => {
    const fake = new FakeProvider([[new TypeError("boom")], FakeProvider.text("back")]);
    const a = agent(fake);
    const first = await turn(a, "one");
    expect(first.at(-1)).toMatchObject({ event: "error", kind: "unknown" });
    expect(log.records(sid).at(-1)?.type).toBe("turn_error");
    expect((await turn(a, "two")).at(-1)?.event).toBe("turn_done");
  });

  test("cancel before the model call closes nothing dangling and the next turn works", async () => {
    const fake = new FakeProvider([FakeProvider.text("fine")]);
    const a = agent(fake);
    const ac = new AbortController();
    ac.abort();
    expect((await turn(a, "x", ac.signal)).at(-1)?.event).toBe("cancelled");
    expect((await turn(a, "y")).at(-1)?.event).toBe("turn_done");
  });

  test("a throwing approver rejects the call instead of crashing the turn", async () => {
    const fake = new FakeProvider([
      FakeProvider.call("execute", { command: "echo hi" }, "c1"),
      FakeProvider.text("ok"),
    ]);
    const events = await turn(
      agent(fake, {
        approver: async () => {
          throw new Error("nope");
        },
      }),
      "go",
    );
    expect(events.find((e) => e.event === "tool_finished")).toMatchObject({ ok: false });
    expect(resultText("c1")).toEqual({
      text: "approval failed: nope; the call was not run",
      isError: true,
    });
    expect(events.at(-1)?.event).toBe("turn_done");
  });

  test("cancel during a tool: cancelled event, patched context, next turn works", async () => {
    const fake = new FakeProvider([
      FakeProvider.call("execute", { command: "sleep 20" }),
      FakeProvider.text("again"),
    ]);
    const a = agent(fake, { policy: new Policy({ workspace: ws, access: "full" }) });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const started = Date.now();
    const events = await turn(a, "slow", ac.signal);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(events.at(-1)?.event).toBe("cancelled");
    const types = log.records(sid).map((r) => r.type);
    expect(types.slice(-2)).toEqual(["tool_results", "cancelled"]);
    const ctx = buildContext(log.records(sid));
    expect(ctx.at(-1)?.role).toBe("tool");
    expect((await turn(a, "next")).at(-1)?.event).toBe("turn_done");
  });
});

describe("Agent.run: consumer closes the generator", () => {
  test("break on tool_started: tools aborted, journal ends tool_results, cancelled", async () => {
    const marker = join(dir, "z.txt");
    const fake = new FakeProvider([
      FakeProvider.call("execute", { command: "sleep 2; echo done > z.txt" }),
      FakeProvider.text("again"),
    ]);
    const a = agent(fake, { policy: new Policy({ workspace: ws, access: "full" }) });
    for await (const e of a.run(session, { text: "slow" })) if (e.event === "tool_started") break;
    const types = log.records(sid).map((r) => r.type);
    expect(types.slice(-2)).toEqual(["tool_results", "cancelled"]);
    expect(types.filter((t) => t === "cancelled")).toHaveLength(1);
    await Bun.sleep(2_500);
    expect(existsSync(marker)).toBe(false);
    expect((await turn(a, "next")).at(-1)?.event).toBe("turn_done");
  });

  test("break mid-stream keeps the partial text and ends with cancelled", async () => {
    const fake = new FakeProvider([
      [
        { type: "text_delta", text: "par" },
        { type: "text_delta", text: "tial" },
        { type: "stop", reason: "end" },
      ],
      FakeProvider.text("ok"),
    ]);
    const a = agent(fake);
    for await (const e of a.run(session, { text: "hi" })) if (e.event === "text_delta") break;
    const records = log.records(sid);
    expect(records.map((r) => r.type)).toEqual(["turn_started", "user", "assistant", "cancelled"]);
    expect(JSON.stringify(records[2]?.payload)).toContain("par");
    expect((await turn(a, "next")).at(-1)?.event).toBe("turn_done");
  });

  test("the outer signal listener does not leak", async () => {
    const ac = new AbortController();
    const a = agent(new FakeProvider([FakeProvider.text("a"), FakeProvider.text("b")]));
    await turn(a, "1", ac.signal);
    await turn(a, "2", ac.signal);
    ac.abort();
    expect(log.records(sid).filter((r) => r.type === "cancelled")).toHaveLength(0);
  });
});

const HAS_GIT = Bun.which("git") !== null;
const posix = process.platform !== "win32";
const gitTest = test.skipIf(!HAS_GIT);
// Тестовые репозитории не зависят от глобального git-конфига пользователя.
let gitHome: string;
const savedEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  gitHome = mkdtempSync(join(tmpdir(), "luna-loop-home-"));
  writeFileSync(join(gitHome, "gitconfig"), "");
  const env: Record<string, string> = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(gitHome, "gitconfig"),
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t",
    XDG_CONFIG_HOME: gitHome,
  };
  for (const [k, v] of Object.entries(env)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(gitHome, { recursive: true, force: true });
});

/** Git-проект с закоммиченным `c.txt` в каталоге теста. */
async function gitProject(): Promise<void> {
  const git = async (...args: string[]) => {
    const r = await runArgv(["git", ...args], {
      cwd: toAbsPath(dir),
      timeoutMs: 30_000,
      env: process.env,
    });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.output}`);
  };
  await git("init", "-q");
  writeFileSync(join(dir, "c.txt"), "user file\n");
  await git("add", "c.txt");
  await git("commit", "-qm", "init");
}

const answerBy =
  (answers: Record<string, ApprovalDecision>): Approver =>
  async (request) => {
    const answer = answers[request.call_id];
    if (!answer) throw new Error(`unexpected request ${request.call_id}`);
    return answer;
  };

/** Подставной журнал /undo: записывает вызовы, по желанию падает. */
function fakeUndo(fail: boolean) {
  const calls: string[] = [];
  const step =
    (name: string) =>
    async (...args: string[]) => {
      calls.push([name, ...args].join(" "));
      if (fail) throw new Error(`${name} broke`);
    };
  const undo = {
    beginTurn: step("begin"),
    beforeWrite: step("write"),
    noteCommand: step("command"),
    endTurn: step("end"),
  } as unknown as UndoJournal;
  return { undo, calls };
}

describe("Agent.run: session", () => {
  test("a queued message arrives at the next step", async () => {
    const slow = defineTool({
      name: "slow",
      description: "Takes a moment.",
      params: z.object({}),
      run: async () => {
        session.queue("also check tests");
        return ok("done");
      },
    });
    const fake = new FakeProvider([FakeProvider.call("slow", {}, "c1"), FakeProvider.text("ok")]);
    await turn(agent(fake, { tools: [slow] }), "hi");
    expect(messageText(fake.requests[1]?.messages.at(-1) as Message)).toBe("also check tests");
    expect(fake.requests[1]?.messages.at(-2)?.role).toBe("tool");
  });

  test("a busy session rejects a second turn", async () => {
    session[BEGIN_TURN]();
    const a = agent(new FakeProvider([FakeProvider.text("x")]));
    await expect(turn(a, "hi")).rejects.toThrow(LunaError);
    expect(log.records(sid)).toEqual([]);
    expect(session.busy).toBe(true); // чужой ход не сбит
    session[END_TURN]();
    expect((await turn(a, "hi")).at(-1)?.event).toBe("turn_done");
  });

  test("closing the consumer mid-turn is recorded as a cancel", async () => {
    const fake = new FakeProvider([FakeProvider.call("execute", { command: "sleep 5" }, "c1")]);
    const a = agent(fake, { policy: new Policy({ workspace: ws, access: "full" }) });
    const gen = a.run(session, { text: "go" });
    for await (const e of gen) if (e.event === "tool_started") break;
    expect(log.records(sid).some((r) => r.type === "cancelled")).toBe(true);
    expect(session.busy).toBe(false);
  });

  test("closing after turn_done is not a cancel", async () => {
    const gen = agent(new FakeProvider([FakeProvider.text("hello")])).run(session, { text: "hi" });
    for await (const e of gen) if (e.event === "turn_done") break;
    await gen.return(undefined);
    expect(log.records(sid).at(-1)?.type).toBe("turn_done");
    expect(session.busy).toBe(false);
  });

  test("session.cancelTurn stops a running tool", async () => {
    const fake = new FakeProvider([
      FakeProvider.call("execute", { command: "sleep 5" }, "c1"),
      FakeProvider.text("never"),
    ]);
    const a = agent(fake, { policy: new Policy({ workspace: ws, access: "full" }) });
    const events: TurnEvent[] = [];
    for await (const e of a.run(session, { text: "go" })) {
      events.push(e);
      if (e.event === "tool_started") session.cancelTurn();
    }
    expect(events.at(-1)?.event).toBe("cancelled");
    expect(names(events).filter((n) => n === "tool_finished")).toHaveLength(1);
    expect(session.busy).toBe(false);
  });

  test("tool state lives in session.state, not in the agent", async () => {
    const fake = new FakeProvider([
      FakeProvider.call("read_file", { file_path: "a.txt" }, "c1"),
      FakeProvider.text("ok"),
    ]);
    await turn(agent(fake), "go");
    const state = session.state.get("tool_state") as { seen: Set<string> };
    expect([...state.seen]).toEqual(["a.txt"]);
  });
});

describe("Agent.run: policy and approvals", () => {
  test("approve with always, edit and reject in one batch", async () => {
    const fake = new FakeProvider([
      assistantMessage([
        { type: "tool_call", id: "c1", name: "execute", args: { command: "echo one" }, extra: {} },
        { type: "tool_call", id: "c2", name: "execute", args: { command: "echo two" }, extra: {} },
        {
          type: "tool_call",
          id: "c3",
          name: "execute",
          args: { command: "echo three" },
          extra: {},
        },
      ]),
      FakeProvider.text("done"),
    ]);
    const policy = new Policy({ workspace: ws });
    const requests: ApprovalRequest[] = [];
    const answers = answerBy({
      c1: { type: "approve", always: "execute:echo one" },
      c2: { type: "edit", args: { command: "echo edited" } },
      c3: { type: "reject", message: "not now" },
    });
    const events = await turn(
      agent(fake, {
        policy,
        approver: async (request, signal) => {
          requests.push(request);
          return answers(request, signal);
        },
      }),
      "go",
    );
    expect(asked(events)).toEqual(["c1", "c2", "c3"]);
    // все решения собраны до запуска любого вызова
    const firstStart = events.findIndex((e) => e.event === "tool_started");
    const lastAsk = events.findLastIndex((e) => e.event === "approval_needed");
    expect(lastAsk).toBeLessThan(firstStart);
    expect(requests[0]).toMatchObject({
      call_id: "c1",
      name: "execute",
      args: { command: "echo one" },
    });
    expect(resultText("c1").text).toContain("one");
    expect(resultText("c2").text).toContain("edited");
    expect(events.find((e) => e.event === "tool_started" && e.call_id === "c2")).toMatchObject({
      args: { command: "echo edited" },
    });
    expect(resultText("c3")).toEqual({ text: "rejected by the user: not now", isError: true });
    expect(policy.rules.allow).toContain("execute:echo one");
    const approvals = log.records(sid).filter((r) => r.type === "approval");
    expect(approvals.map((r) => r.payload)).toEqual([
      { call_id: "c1", decision: { type: "approve", always: "execute:echo one" } },
      { call_id: "c2", decision: { type: "edit", args: { command: "echo edited" } } },
      { call_id: "c3", decision: { type: "reject", message: "not now" } },
    ]);
    expect(buildContext(log.records(sid)).at(-1)?.role).toBe("assistant");
  });

  test("a deny rule is an error result without asking", async () => {
    const fake = new FakeProvider([
      FakeProvider.call("execute", { command: "rm -rf ." }, "c1"),
      FakeProvider.text("ok"),
    ]);
    const policy = new Policy({ rules: new Rules({ deny: ["execute:rm *"] }), workspace: ws });
    const events = await turn(agent(fake, { policy, approver: approveAll }), "go");
    expect(asked(events)).toEqual([]);
    expect(resultText("c1").text).toContain("permission rule");
  });

  test("without an approver the decision comes through session.decide", async () => {
    const fake = new FakeProvider([
      FakeProvider.call("execute", { command: "echo hi" }, "c1"),
      FakeProvider.text("ok"),
    ]);
    const events: TurnEvent[] = [];
    for await (const e of agent(fake).run(session, { text: "go" })) {
      events.push(e);
      if (e.event !== "approval_needed") continue;
      expect(session.pendingApprovals()).toEqual(["c1"]);
      // неверное решение — ошибка, вызов по-прежнему ждёт
      expect(() => session.decide("c1", { type: "maybe" })).toThrow(LunaError);
      expect(() => session.decide("nope", { type: "approve" })).toThrow(LunaError);
      session.decide("c1", { type: "reject", message: "no" });
      expect(() => session.decide("c1", { type: "approve" })).toThrow(LunaError);
    }
    expect(events.at(-1)?.event).toBe("turn_done");
    expect(resultText("c1").text).toBe("rejected by the user: no");
    expect(session.busy).toBe(false);
  });

  test("session.cancelTurn while waiting for a decision runs nothing", async () => {
    const fake = new FakeProvider([
      FakeProvider.call("write_file", { file_path: "n.txt", content: "x" }, "c1"),
      FakeProvider.text("never"),
    ]);
    const events: TurnEvent[] = [];
    for await (const e of agent(fake).run(session, { text: "go" })) {
      events.push(e);
      if (e.event === "approval_needed") expect(session.cancelTurn()).toBe(true);
    }
    expect(names(events)).not.toContain("tool_started");
    expect(events.at(-1)?.event).toBe("cancelled");
    expect(existsSync(join(dir, "n.txt"))).toBe(false);
    expect(session.pendingApprovals()).toEqual([]);
    expect(session.busy).toBe(false);
    expect(() => session.decide("c1", { type: "approve" })).toThrow(LunaError);
    expect(log.records(sid).filter((r) => r.type === "cancelled")).toHaveLength(1);
    expect(log.records(sid).filter((r) => r.type === "approval")).toHaveLength(0);
  });

  test("cancel during an approval runs nothing from the batch", async () => {
    const fake = new FakeProvider([
      assistantMessage([
        {
          type: "tool_call",
          id: "c1",
          name: "write_file",
          args: { file_path: "n.txt", content: "x" },
          extra: {},
        },
        { type: "tool_call", id: "c2", name: "execute", args: { command: "echo two" }, extra: {} },
      ]),
    ]);
    const ac = new AbortController();
    const approver: Approver = async (request, signal) => {
      if (request.call_id === "c1") return { type: "approve" };
      ac.abort();
      // ответ, который никогда не приходит: ход ждёт только отмены
      return new Promise<ApprovalDecision>((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(new Error("gone")), { once: true }),
      );
    };
    const events = await turn(agent(fake, { approver }), "go", ac.signal);
    expect(events.at(-1)?.event).toBe("cancelled");
    expect(existsSync(join(dir, "n.txt"))).toBe(false);
    expect(events.some((e) => e.event === "tool_started")).toBe(false);
    expect(resultText("c1")).toEqual({ text: "cancelled by the user", isError: true });
    expect(resultText("c2")).toEqual({ text: "cancelled by the user", isError: true });
    expect(
      log
        .records(sid)
        .map((r) => r.type)
        .slice(-2),
    ).toEqual(["tool_results", "cancelled"]);
  });

  test("an invalid decision from the approver is a rejection, not a crash", async () => {
    const fake = new FakeProvider([
      FakeProvider.call("execute", { command: "echo hi" }, "c1"),
      FakeProvider.text("ok"),
    ]);
    const approver = (async () => ({ type: "maybe" })) as unknown as Approver;
    const events = await turn(agent(fake, { approver }), "go");
    expect(events.at(-1)?.event).toBe("turn_done");
    expect(resultText("c1").text).toBe(
      "approval failed: unknown decision type 'maybe'; the call was not run",
    );
  });

  test("reject with always never saves a rule", async () => {
    const fake = new FakeProvider([
      FakeProvider.call("execute", { command: "echo one" }, "c1"),
      FakeProvider.text("ok"),
    ]);
    const policy = new Policy({ workspace: ws });
    const approver = (async () => ({
      type: "reject",
      always: "execute:echo one",
    })) as unknown as Approver;
    const events = await turn(agent(fake, { policy, approver }), "go");
    expect(policy.rules.allow).toEqual([]);
    expect(notices(events)).toEqual([]);
    expect(resultText("c1")).toEqual({ text: "rejected by the user", isError: true });
    const approval = log.records(sid).find((r) => r.type === "approval");
    expect(approval?.payload).toEqual({ call_id: "c1", decision: { type: "reject" } });
  });

  test("always that cannot be saved still runs the approved call", async () => {
    const fake = new FakeProvider([
      FakeProvider.call("write_file", { file_path: "n.txt", content: "x" }, "c1"),
      FakeProvider.text("done"),
    ]);
    const policy = new Policy({
      workspace: ws,
      persistRule: () => {
        throw new Error("permissions.toml would break");
      },
    });
    const events = await turn(
      agent(fake, {
        policy,
        approver: async () => ({ type: "approve", always: "write_file:n.txt" }),
      }),
      "go",
    );
    expect(readFileSync(join(dir, "n.txt"), "utf8")).toBe("x");
    expect(notices(events, "warn")).toEqual([
      "could not save the rule 'write_file:n.txt' (permissions.toml would break); " +
        "it applies for this session only",
    ]);
    expect(events.at(-1)?.event).toBe("turn_done");
  });

  test("always on a compound command saves every rule", async () => {
    mkdirSync(join(dir, "src"));
    const fake = new FakeProvider([
      FakeProvider.call("execute", { command: "cd src && ls" }, "c1"),
      FakeProvider.call("execute", { command: "cd src && ls" }, "c2"),
      FakeProvider.text("done"),
    ]);
    const policy = new Policy({ workspace: ws });
    const seen: string[] = [];
    const approver: Approver = async (request) => {
      seen.push(request.call_id);
      return { type: "approve", always: request.suggested_rule }; // что клиенты шлют обратно
    };
    await turn(agent(fake, { policy, approver }), "go");
    expect(seen).toEqual(["c1"]); // второй такой же вызов прошёл без вопроса
    expect(policy.rules.allow).toEqual(expect.arrayContaining(["execute:cd *", "execute:ls *"]));
  });

  test("always on a crafted line saves no catch-all rule", async () => {
    const fake = new FakeProvider([
      FakeProvider.call("execute", { command: '"*" x' }, "c1"),
      FakeProvider.text("done"),
    ]);
    const policy = new Policy({ workspace: ws });
    const events = await turn(
      agent(fake, {
        policy,
        approver: async (r) => ({ type: "approve", always: r.suggested_rule }),
      }),
      "go",
    );
    expect(policy.rules.allow).toEqual([]);
    const warns = notices(events, "warn");
    expect(warns.length).toBeGreaterThan(0);
    expect(warns.every((w) => w.startsWith("rule not saved: "))).toBe(true);
  });

  test("always on an elevated line says it will keep asking", async () => {
    const fake = new FakeProvider([
      FakeProvider.call("execute", { command: "sudo true" }, "c1"),
      FakeProvider.text("done"),
    ]);
    const events = await turn(
      agent(fake, { approver: async (r) => ({ type: "approve", always: r.suggested_rule }) }),
      "go",
    );
    expect(notices(events, "info")).toEqual([
      "команды с sudo/env-префиксом или такими переменными всегда спрашиваются, " +
        "даже с правилом «всегда»",
    ]);
  });

  test("a tool whose invoke throws still gets a result, tool_finished and policy.after", async () => {
    const policy = new Policy({ workspace: ws });
    const after: Array<[string, boolean]> = [];
    const original = policy.after.bind(policy);
    policy.after = (name, args, okay) => {
      after.push([name, okay]);
      original(name, args, okay);
    };
    const raw: Tool = {
      name: "rogue",
      description: "breaks the never-throws contract",
      mutating: false,
      spec: { name: "rogue", description: "rogue", parameters: { type: "object" } },
      describe: () => "rogue",
      invoke: async () => {
        throw new TypeError("kaput");
      },
    };
    const fake = new FakeProvider([FakeProvider.call("rogue", {}, "c1"), FakeProvider.text("ok")]);
    const events = await turn(agent(fake, { tools: [...builtinTools(), raw], policy }), "go");
    expect(resultText("c1")).toEqual({ text: "rogue failed: TypeError: kaput", isError: true });
    expect(events.find((e) => e.event === "tool_finished")).toMatchObject({
      call_id: "c1",
      ok: false,
      detail: "rogue failed: TypeError: kaput",
    });
    expect(after).toEqual([["rogue", false]]);
    expect(events.at(-1)?.event).toBe("turn_done");
  });

  test("anchors are updated after a tool: a file changed since the read is refused", async () => {
    const fake = new FakeProvider([
      FakeProvider.call("read_file", { file_path: "a.txt" }, "c1"),
      FakeProvider.call("edit_file", { file_path: "a.txt", old: "alpha", new: "omega" }, "c2"),
      FakeProvider.text("done"),
    ]);
    const approver: Approver = async () => {
      throw new Error("must not ask");
    };
    const a = agent(fake, { approver });
    const events: TurnEvent[] = [];
    for await (const e of a.run(session, { text: "go" })) {
      events.push(e);
      if (e.event === "tool_finished" && e.call_id === "c1") {
        writeFileSync(join(dir, "a.txt"), "hand edit\n");
      }
    }
    expect(asked(events)).toEqual([]);
    expect(resultText("c2").text).toContain("has changed on disk since Luna last saw it");
  });
});

describe("Agent.run: undo journal", () => {
  test("full: delete и write вне проекта не попадают в журнал, /undo их не трогает", async () => {
    const outside = mkdtempSync(join(tmpdir(), "цикл-снаружи-"));
    try {
      const gone = join(outside, "gone.txt");
      const made = join(outside, "made.txt");
      writeFileSync(gone, "outside\n");
      ws = new Workspace(dir, { allowOutside: () => true });
      const undo = await UndoJournal.open(ws.root, sid, { stateDir });
      const fake = new FakeProvider([
        assistantMessage([
          { type: "tool_call", id: "c1", name: "delete", args: { file_path: gone }, extra: {} },
          {
            type: "tool_call",
            id: "c2",
            name: "write_file",
            args: { file_path: made, content: "new\n" },
            extra: {},
          },
          {
            type: "tool_call",
            id: "c3",
            name: "write_file",
            args: { file_path: "in.txt", content: "in\n" },
            extra: {},
          },
        ]),
        FakeProvider.text("done"),
      ]);
      await turn(
        agent(fake, { policy: new Policy({ workspace: ws, access: "full" }), undo }),
        "go",
      );
      expect(existsSync(gone)).toBe(false);
      expect(readFileSync(made, "utf8")).toBe("new\n");
      // в журнале — только файл проекта
      const journals = [...new Bun.Glob("**/journal.json").scanSync({ cwd: stateDir })];
      const text = journals.map((f) => readFileSync(join(stateDir, f), "utf8")).join("\n");
      expect(text).toContain("in.txt");
      expect(text).not.toContain("gone.txt");
      expect(text).not.toContain("made.txt");
      expect(text).not.toContain("..");
      await undo.undo();
      expect(existsSync(join(dir, "in.txt"))).toBe(false);
      expect(existsSync(gone)).toBe(false);
      expect(readFileSync(made, "utf8")).toBe("new\n");
      await undo.redo();
      expect(existsSync(gone)).toBe(false);
      expect(readFileSync(made, "utf8")).toBe("new\n");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("undo after a turn skips a file the user edited since", async () => {
    const undo = await UndoJournal.open(ws.root, sid, { stateDir });
    const fake = new FakeProvider([
      FakeProvider.call("write_file", { file_path: "n.py", content: "x = 2\n" }, "c1"),
      FakeProvider.text("done"),
    ]);
    await turn(agent(fake, { approver: approveAll, undo }), "go");
    expect(readFileSync(join(dir, "n.py"), "utf8")).toBe("x = 2\n");
    writeFileSync(join(dir, "n.py"), "x = 3  # user\n");
    const res = await undo.undo();
    expect(readFileSync(join(dir, "n.py"), "utf8")).toBe("x = 3  # user\n");
    expect(res?.note).toContain("skipped n.py: changed since the turn");
  });

  gitTest("git undo leaves a file edited outside Luna during the turn", async () => {
    await gitProject();
    const undo = await UndoJournal.open(ws.root, sid, { stateDir });
    const editor = defineTool({
      name: "editor",
      description: "Stands in for the user's editor saving a file while the turn runs.",
      params: z.object({}),
      run: async () => {
        writeFileSync(join(dir, "c.txt"), "saved in the editor\n");
        return ok("ok");
      },
    });
    const fake = new FakeProvider([
      assistantMessage([
        {
          type: "tool_call",
          id: "c1",
          name: "write_file",
          args: { file_path: "n.txt", content: "new\n" },
          extra: {},
        },
        { type: "tool_call", id: "c2", name: "editor", args: {}, extra: {} },
      ]),
      FakeProvider.text("done"),
    ]);
    await turn(
      agent(fake, {
        tools: [...builtinTools(), editor],
        policy: new Policy({ workspace: ws, access: "full" }),
        undo,
      }),
      "go",
    );
    const res = await undo.undo();
    expect(existsSync(join(dir, "n.txt"))).toBe(false);
    expect(readFileSync(join(dir, "c.txt"), "utf8")).toBe("saved in the editor\n");
    expect(res?.note ?? "").not.toContain("also restored");
  });

  gitTest("git undo after a command restores and names its files", async () => {
    await gitProject();
    const undo = await UndoJournal.open(ws.root, sid, { stateDir });
    const fake = new FakeProvider([
      FakeProvider.call("execute", { command: "printf changed > c.txt" }, "c1"),
      FakeProvider.text("done"),
    ]);
    await turn(agent(fake, { policy: new Policy({ workspace: ws, access: "full" }), undo }), "go");
    expect(readFileSync(join(dir, "c.txt"), "utf8")).toBe("changed");
    const res = await undo.undo();
    expect(readFileSync(join(dir, "c.txt"), "utf8")).toBe("user file\n");
    expect(res?.note).toContain("also restored (changed by commands or outside Luna): c.txt");
  });

  test("the journal is told about each turn, write and command", async () => {
    const { undo, calls } = fakeUndo(false);
    const fake = new FakeProvider([
      assistantMessage([
        {
          type: "tool_call",
          id: "c1",
          name: "write_file",
          args: { file_path: "sub/../n.txt", content: "x" },
          extra: {},
        },
        { type: "tool_call", id: "c2", name: "execute", args: { command: "true" }, extra: {} },
        { type: "tool_call", id: "c3", name: "read_file", args: { file_path: "a.txt" }, extra: {} },
      ]),
      FakeProvider.text("done"),
    ]);
    const events = await turn(agent(fake, { approver: approveAll, undo }), "go");
    const turnId = (events[0] as { turn_id: string }).turn_id;
    expect(calls).toEqual([
      `begin ${turnId}`,
      `write ${turnId} n.txt`,
      `command ${turnId}`,
      `end ${turnId}`,
    ]);
  });

  test("a failing journal warns at turn edges and fails the call it could not record", async () => {
    const { undo, calls } = fakeUndo(true);
    const fake = new FakeProvider([
      assistantMessage([
        {
          type: "tool_call",
          id: "c1",
          name: "write_file",
          args: { file_path: "n.txt", content: "x" },
          extra: {},
        },
        { type: "tool_call", id: "c2", name: "execute", args: { command: "true" }, extra: {} },
      ]),
      FakeProvider.text("done"),
    ]);
    const events = await turn(agent(fake, { approver: approveAll, undo }), "go");
    expect(events.at(-1)?.event).toBe("turn_done");
    // как Python `_invoke`: вызов, который журнал не смог записать, не выполняется
    expect(existsSync(join(dir, "n.txt"))).toBe(false);
    expect(resultText("c1")).toEqual({
      text: "write_file failed: Error: write broke",
      isError: true,
    });
    expect(resultText("c2")).toEqual({
      text: "execute failed: Error: command broke",
      isError: true,
    });
    const finished = events.filter((e) => e.event === "tool_finished");
    expect(finished.map((e) => [e.call_id, e.ok, e.detail])).toEqual([
      ["c1", false, "write_file failed: Error: write broke"],
      ["c2", false, "execute failed: Error: command broke"],
    ]);
    // tool_started — до журнала, как в Python
    expect(events.filter((e) => e.event === "tool_started")).toHaveLength(2);
    const warns = notices(events, "warn");
    expect(warns).toHaveLength(2);
    expect(warns[0]).toContain("(begin broke)");
    expect(warns[1]).toContain("(end broke)");
    // заметка о конце хода приходит до последнего события
    expect(events.at(-2)).toMatchObject({ event: "notice", level: "warn" });
    expect(calls.filter((c) => c.startsWith("end"))).toHaveLength(1);
  });

  // симлинк на Windows требует прав администратора или режима разработчика
  test.if(posix)("the journal records a deleted symlink itself, not its target", async () => {
    const { undo, calls } = fakeUndo(false);
    symlinkSync("a.txt", join(dir, "link"));
    const fake = new FakeProvider([
      FakeProvider.call("delete", { file_path: "link" }, "c1"),
      FakeProvider.text("done"),
    ]);
    const events = await turn(agent(fake, { approver: approveAll, undo }), "go");
    const turnId = (events[0] as { turn_id: string }).turn_id;
    expect(calls).toContain(`write ${turnId} link`);
  });

  // и git for Windows восстанавливает ссылку только с core.symlinks=true
  test.if(posix && HAS_GIT)("git undo of a deleted symlink restores the link", async () => {
    await gitProject();
    symlinkSync("c.txt", join(dir, "link"));
    const undo = await UndoJournal.open(ws.root, sid, { stateDir });
    const fake = new FakeProvider([
      FakeProvider.call("delete", { file_path: "link" }, "c1"),
      FakeProvider.text("done"),
    ]);
    await turn(agent(fake, { approver: approveAll, undo }), "go");
    expect(existsSync(join(dir, "link"))).toBe(false);
    expect(readFileSync(join(dir, "c.txt"), "utf8")).toBe("user file\n");
    await undo.undo();
    expect(lstatSync(join(dir, "link")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(dir, "link"))).toBe("c.txt");
  });

  test("a non-string path is not journaled", async () => {
    const { undo, calls } = fakeUndo(false);
    const fake = new FakeProvider([
      FakeProvider.call("write_file", { file_path: { x: 1 }, content: "x" }, "c1"),
      FakeProvider.text("done"),
    ]);
    const events = await turn(agent(fake, { approver: approveAll, undo }), "go");
    expect(events.at(-1)?.event).toBe("turn_done");
    expect(calls.map((c) => c.split(" ")[0])).toEqual(["begin", "end"]);
  });

  test("a closed generator still ends the journal turn, after the tools stop", async () => {
    const { undo, calls } = fakeUndo(false);
    const fake = new FakeProvider([
      FakeProvider.call("execute", { command: "sleep 2" }, "c1"),
      FakeProvider.text("again"),
    ]);
    const a = agent(fake, { policy: new Policy({ workspace: ws, access: "full" }), undo });
    for await (const e of a.run(session, { text: "slow" })) if (e.event === "tool_started") break;
    expect(calls.map((c) => c.split(" ")[0])).toEqual(["begin", "command", "end"]);
    expect(
      log
        .records(sid)
        .map((r) => r.type)
        .slice(-2),
    ).toEqual(["tool_results", "cancelled"]);
  });

  test("a cancelled turn ends the journal turn once", async () => {
    const { undo, calls } = fakeUndo(false);
    const ac = new AbortController();
    ac.abort();
    const events = await turn(agent(new FakeProvider([]), { undo }), "x", ac.signal);
    expect(events.at(-1)?.event).toBe("cancelled");
    expect(calls.map((c) => c.split(" ")[0])).toEqual(["begin", "end"]);
  });
});

describe("PathLocks", () => {
  test("same key runs one at a time, other keys in parallel", async () => {
    const locks = new PathLocks();
    const order: string[] = [];
    const job = (name: string, ms: number) => async () => {
      order.push(`${name}+`);
      await Bun.sleep(ms);
      order.push(`${name}-`);
    };
    await Promise.all([
      locks.hold(["k"], job("a", 30)),
      locks.hold(["k"], job("b", 1)),
      locks.hold(["z"], job("c", 1)),
    ]);
    expect(order.indexOf("a-")).toBeLessThan(order.indexOf("b+"));
    expect(order.indexOf("c+")).toBeLessThan(order.indexOf("a-"));
  });
});

describe("Agent hot tools and system prompt", () => {
  const plain = (name: string, reply = name) =>
    defineTool({
      name,
      description: `The ${name} tool.`,
      params: z.object({}),
      run: async () => ok(reply),
    });
  const toolNames = (fake: FakeProvider, step: number) =>
    (fake.requests[step]?.tools ?? []).map((t) => t.name);

  test("a tool added during a step is in the next request of the same turn and callable", async () => {
    let a: Agent;
    const adder = defineTool({
      name: "adder",
      description: "Adds the extra tool.",
      params: z.object({}),
      run: async () => {
        a.addTools([plain("extra", "extra ran")]);
        return ok("added");
      },
    });
    const fake = new FakeProvider([
      FakeProvider.call("adder", {}, "c1"),
      FakeProvider.call("extra", {}, "c2"),
      FakeProvider.text("done"),
    ]);
    a = agent(fake, { tools: [adder] });
    await turn(a, "go");
    expect(toolNames(fake, 0)).toEqual(["adder"]);
    expect(toolNames(fake, 1)).toEqual(["adder", "extra"]);
    expect(resultText("c2")).toEqual({ text: "extra ran", isError: false });
    expect(a.toolNames).toEqual(["adder", "extra"]);
  });

  test("a removed tool leaves the next request; calling it is an unknown tool", async () => {
    let a: Agent;
    const dropper = defineTool({
      name: "dropper",
      description: "Removes the extra tool.",
      params: z.object({}),
      run: async () => {
        a.removeTools(["extra", "never-existed"]);
        return ok("removed");
      },
    });
    const fake = new FakeProvider([
      FakeProvider.call("dropper", {}, "c1"),
      FakeProvider.call("extra", {}, "c2"),
      FakeProvider.text("done"),
    ]);
    a = agent(fake, { tools: [dropper, plain("extra")] });
    await turn(a, "go");
    expect(toolNames(fake, 0)).toEqual(["dropper", "extra"]);
    expect(toolNames(fake, 1)).toEqual(["dropper"]);
    expect(resultText("c2")).toEqual({ text: "unknown tool: extra", isError: true });
  });

  test("addTools refuses a taken or repeated name and adds nothing", () => {
    const a = agent(new FakeProvider([]), { tools: [plain("one")] });
    expect(() => a.addTools([plain("two"), plain("one")])).toThrow(LunaError);
    expect(() => a.addTools([plain("two"), plain("two")])).toThrow(
      "a tool named 'two' already exists",
    );
    expect(a.toolNames).toEqual(["one"]);
  });

  test("invalidateSystem rebuilds the prompt for the next step only", async () => {
    let version = 1;
    let a: Agent;
    const bump = defineTool({
      name: "bump",
      description: "Changes the prompt.",
      params: z.object({}),
      run: async () => {
        version++;
        a.invalidateSystem();
        return ok("bumped");
      },
    });
    const touch = defineTool({
      name: "touch",
      description: "Changes the prompt source without invalidating.",
      params: z.object({}),
      run: async () => {
        version++;
        return ok("touched");
      },
    });
    const fake = new FakeProvider([
      FakeProvider.call("touch", {}, "c0"),
      FakeProvider.call("bump", {}, "c1"),
      FakeProvider.text("done"),
    ]);
    a = agent(fake, { tools: [bump, touch], system: () => `v${version}` });
    await turn(a, "go");
    // без invalidateSystem промпт хода не меняется; после — пересобран перед шагом
    expect(fake.requests.map((r) => r.system)).toEqual(["v1", "v1", "v3"]);
  });
});
