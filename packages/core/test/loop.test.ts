import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    const ctx = buildContext(log.records(sid));
    expect(ctx.at(-1)?.role).toBe("tool");
    expect((await turn(a, "next")).at(-1)?.event).toBe("turn_done");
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
