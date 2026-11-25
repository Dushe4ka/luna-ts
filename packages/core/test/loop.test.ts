import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Agent,
  type AgentOptions,
  approveAll,
  buildContext,
  builtinTools,
  EventLog,
  FakeProvider,
  PathLocks,
  ProviderError,
  Workspace,
} from "@luna/core";
import { assistantMessage, type TurnEvent } from "@luna/protocol";

let dir: string;
let log: EventLog;
let ws: Workspace;
let sid: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "цикл-"));
  writeFileSync(join(dir, "a.txt"), "alpha\n");
  writeFileSync(join(dir, "b.txt"), "beta\n");
  ws = new Workspace(dir);
  log = new EventLog(":memory:");
  sid = log.create(ws.root);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function agent(provider: FakeProvider, extra: Partial<AgentOptions> = {}): Agent {
  return new Agent({
    provider,
    model: "m",
    system: "sys",
    tools: builtinTools(),
    workspace: ws,
    log,
    ...extra,
  });
}
async function turn(a: Agent, text: string, signal?: AbortSignal): Promise<TurnEvent[]> {
  const out: TurnEvent[] = [];
  for await (const e of a.run(sid, { text }, signal)) out.push(e);
  return out;
}
const names = (events: TurnEvent[]) => events.map((e) => e.event);

describe("Agent.run", () => {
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

  test("mutating tools are rejected by default and run with approveAll", async () => {
    const script = () => [
      FakeProvider.call("write_file", { file_path: "n.txt", content: "x" }),
      FakeProvider.text("ok"),
    ];
    const rejected = await turn(agent(new FakeProvider(script())), "write");
    expect(rejected.find((e) => e.event === "tool_finished")).toMatchObject({ ok: false });
    expect(() => readFileSync(join(dir, "n.txt"))).toThrow();
    await turn(agent(new FakeProvider(script()), { authorize: approveAll }), "write");
    expect(readFileSync(join(dir, "n.txt"), "utf8")).toBe("x");
  });

  test("max steps", async () => {
    const fake = new FakeProvider([FakeProvider.call("ls", {}), FakeProvider.call("ls", {})]);
    const events = await turn(agent(fake, { maxSteps: 2 }), "loop");
    expect(events.some((e) => e.event === "notice" && e.level === "warn")).toBe(true);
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

  test("a throwing authorize rejects the call instead of crashing the turn", async () => {
    const fake = new FakeProvider([FakeProvider.call("ls", {}), FakeProvider.text("ok")]);
    const events = await turn(
      agent(fake, {
        authorize: async () => {
          throw new Error("nope");
        },
      }),
      "go",
    );
    expect(events.find((e) => e.event === "tool_finished")).toMatchObject({ ok: false });
    expect(events.at(-1)?.event).toBe("turn_done");
  });

  test("cancel during a tool: cancelled event, patched context, next turn works", async () => {
    const fake = new FakeProvider([
      FakeProvider.call("execute", { command: "sleep 20" }),
      FakeProvider.text("again"),
    ]);
    const a = agent(fake, { authorize: approveAll });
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
    const a = agent(fake, { authorize: approveAll });
    for await (const e of a.run(sid, { text: "slow" })) if (e.event === "tool_started") break;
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
    for await (const e of a.run(sid, { text: "hi" })) if (e.event === "text_delta") break;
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
