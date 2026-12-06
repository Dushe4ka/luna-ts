/**
 * Инструменты `task` / `task_status` / `task_cancel` (задача 5 фазы 6b): порт частей
 * `test_dynamic.py` и `test_background.py` Python-версии про инструмент `task`, живая схема и
 * потолок фоновых задач сессии.
 */
import { describe, expect, test } from "bun:test";
import {
  type Agent,
  BackgroundTasks,
  BUILTIN_SUBAGENTS,
  FakeProvider,
  MAX_SESSION_BACKGROUND,
  type ModelRequest,
  makeSpec,
  newToolState,
  type Provider,
  Session,
  SubagentRunner,
  type SubagentSpec,
  type Tool,
  type ToolContext,
  taskCancelTool,
  taskStatusTool,
  taskTool,
} from "@luna/core";
import { type Message, messageText, type TurnEvent } from "@luna/protocol";
import { drain, makeParent, Routing, results, useFixture } from "./support/subagents.ts";

const fx = useFixture();
const newSession = () => Session.create(fx.log, fx.root);

const details = (events: TurnEvent[]) =>
  events.flatMap((e) => (e.event === "tool_finished" && e.name === "task" ? [e.detail] : []));

/** Провайдер ребёнка, который висит до отмены. */
class Hanging implements Provider {
  readonly name = "fake";
  readonly requests: ModelRequest[] = [];
  async *stream(request: ModelRequest) {
    this.requests.push(request);
    await new Promise<never>((_, reject) => {
      request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
    });
  }
}

function ctxFor(
  agent: Agent,
  session: Session,
  signal = new AbortController().signal,
): ToolContext {
  return {
    workspace: agent.workspace,
    signal,
    sessionId: session.id,
    callId: "c1",
    state: newToolState(),
    sandbox: agent.sandbox,
    emit: () => {},
    agent,
    session,
  };
}

const textOf = (out: { content: Array<{ type: string; text?: string }> }) =>
  out.content.map((p) => p.text ?? "").join("");

describe("task", () => {
  test("a task call assembles a dynamic subagent", async () => {
    const child = new FakeProvider([FakeProvider.text("done it")]);
    const call = { description: "audit", prompt: "You audit.", tools: ["grep"], model: "fast" };
    const { agent } = makeParent(
      fx,
      [FakeProvider.call("task", call, "t"), FakeProvider.text("ok")],
      child,
    );
    const session = newSession();
    await drain(agent.run(session, { text: "go" }));
    const [r] = results(session);
    expect(r?.isError).toBe(false);
    expect(r?.text).toContain("done it");
    expect(child.requests[0]?.system.startsWith("You audit.")).toBe(true);
    expect(child.requests[0]?.tools.map((t) => t.name)).toEqual(["grep"]);
    expect(fx.log.children(session.id)[0]?.meta.dynamic).toBe(true);
  });

  test("a task call with a forbidden tool is an error for the model", async () => {
    const { agent } = makeParent(
      fx,
      [
        FakeProvider.call("task", { description: "x", tools: ["task"] }, "t"),
        FakeProvider.text("ok"),
      ],
      new FakeProvider([]),
    );
    const session = newSession();
    await drain(agent.run(session, { text: "go" }));
    const [r] = results(session);
    expect(r?.isError).toBe(true);
    expect(r?.text).toContain("cannot get");
    expect(fx.log.children(session.id)).toEqual([]);
  });

  test("an unknown subagent_type and an empty description are errors", async () => {
    const { agent } = makeParent(
      fx,
      [
        FakeProvider.call("task", { description: "x", subagent_type: "nope" }, "t1"),
        FakeProvider.text("ok"),
        FakeProvider.call("task", { description: "  " }, "t2"),
        FakeProvider.text("ok"),
      ],
      new FakeProvider([]),
    );
    const session = newSession();
    await drain(agent.run(session, { text: "go" }));
    expect(results(session)[0]?.text).toBe(
      "unknown subagent_type 'nope'; available: researcher, reviewer, general-purpose",
    );
    await drain(agent.run(session, { text: "again" }));
    expect(results(session, 6)[0]?.text).toBe("description is required");
  });

  test("a task call resume reaches the runner; the detail names the assembly", async () => {
    const child = new FakeProvider([FakeProvider.text("one"), FakeProvider.text("two")]);
    const call = { description: "audit", prompt: "You audit.", tools: ["grep"] };
    const parent = new FakeProvider([
      FakeProvider.call("task", call, "t1"),
      FakeProvider.text("ok"),
    ]);
    const { agent } = makeParent(fx, [], child, { provider: parent });
    const session = newSession();
    const expected = "general-purpose (dyn): done · grep · fast";
    expect(details(await drain(agent.run(session, { text: "go" })))).toEqual([expected]);
    const childId = fx.log.children(session.id)[0]?.id as string;
    // тот же агент, следующий ход: новый сценарий родителя
    parent.requests.length = 0;
    const next = new FakeProvider([
      FakeProvider.call("task", { description: "again", resume: childId }, "t2"),
      FakeProvider.text("ok"),
    ]);
    const { agent: again } = makeParent(fx, [], child, { provider: next });
    const events = await drain(again.run(session, { text: "again" }));
    expect(details(events)).toEqual([expected]);
    const last = session.messages().at(-2) as Message;
    expect(JSON.stringify(last)).toContain("two");
    expect(fx.log.children(session.id)).toHaveLength(1);
  });

  test("the task schema lists the new fields and follows the current profiles", () => {
    let specs: Record<string, SubagentSpec> = { ...BUILTIN_SUBAGENTS };
    const runner = new SubagentRunner({ specs: () => specs });
    const tool = taskTool(runner);
    expect(tool.runner).toBe(runner);
    const props = () =>
      (tool.spec.parameters as { properties: Record<string, { enum?: string[] }> }).properties;
    expect(Object.keys(props())).toEqual([
      "description",
      "subagent_type",
      "background",
      "isolation",
      "prompt",
      "tools",
      "skills",
      "model",
      "max_steps",
      "context",
      "resume",
    ]);
    expect(props().subagent_type?.enum).toEqual(["researcher", "reviewer", "general-purpose"]);
    expect(tool.description).toContain("- researcher: Investigate the codebase");
    expect(tool.description).toContain("Assembled subagents are read-only");
    specs = { ...specs, auditor: makeSpec("auditor", "Audits things.", "p") };
    expect(props().subagent_type?.enum).toContain("auditor");
    expect(tool.description).toContain("- auditor: Audits things.");
    expect(tool.spec.description).toBe(tool.description);
  });

  test("a new profile is visible on the next step of the same turn", async () => {
    let specs: Record<string, SubagentSpec> = { ...BUILTIN_SUBAGENTS };
    const child = new Routing({ audit: [FakeProvider.text("audited")] });
    const parent = new FakeProvider([
      FakeProvider.call("ls", {}, "c1"),
      FakeProvider.call("task", { description: "audit", subagent_type: "auditor" }, "t1"),
      FakeProvider.text("ok"),
    ]);
    const ls = makeParent(fx, [], child).agent.tool("ls") as Tool;
    const wrapped: Tool = {
      ...ls,
      spec: ls.spec,
      invoke: async (ctx, args) => {
        specs = { ...specs, auditor: makeSpec("auditor", "Audits.", "p") };
        return ls.invoke(ctx, args);
      },
    };
    const { agent } = makeParent(fx, [], child, {
      provider: parent,
      tools: [wrapped],
      runner: { specs: () => specs },
    });
    const session = newSession();
    await drain(agent.run(session, { text: "go" }));
    const enumOf = (i: number): string[] => {
      const task = parent.requests[i]?.tools.find((t) => t.name === "task");
      const params = task?.parameters as
        | { properties: { subagent_type: { enum: string[] } } }
        | undefined;
      return params?.properties.subagent_type.enum ?? [];
    };
    expect(enumOf(0)).not.toContain("auditor");
    expect(enumOf(1)).toContain("auditor");
    expect(results(session, 4)[0]?.text).toContain("audited");
  });

  test("task without an agent context is not available", async () => {
    const tool = taskTool(new SubagentRunner({ specs: () => BUILTIN_SUBAGENTS }));
    const { agent } = makeParent(fx, [], new FakeProvider([]));
    const session = newSession();
    const { agent: _drop, session: _s, ...bare } = ctxFor(agent, session);
    const out = await tool.invoke(bare, { description: "x" });
    expect(out.isError).toBe(true);
    expect(textOf(out)).toBe("subagents are not available in this host");
  });
});

describe("cancel grace", () => {
  test("a child that ignores the signal is abandoned after the grace; settled waits for it", async () => {
    const tasks = new BackgroundTasks();
    const gate = Promise.withResolvers<void>();
    let finished = false;
    // инструмент, нарушающий контракт: не соблюдает отмену
    const stubborn: Tool = {
      name: "stubborn",
      description: "Ignores cancellation.",
      mutating: false,
      spec: {
        name: "stubborn",
        description: "Ignores cancellation.",
        parameters: { type: "object" },
      },
      describe: () => "stubborn",
      invoke: async () => {
        await gate.promise;
        finished = true;
        return { content: [{ type: "text", text: "late" }], isError: false, detail: "" };
      },
    };
    const specs = { s: makeSpec("s", "stubborn", "p", { tools: ["stubborn"] }) };
    const child = new FakeProvider([
      FakeProvider.call("stubborn", {}, "k1"),
      FakeProvider.text("x"),
    ]);
    const { agent } = makeParent(
      fx,
      [FakeProvider.call("task", { description: "go", subagent_type: "s" }, "t1")],
      child,
      { specs, tools: [stubborn], background: tasks, taskOpts: { cancelGraceMs: 50 } },
    );
    const session = newSession();
    const t0 = performance.now();
    for await (const ev of agent.run(session, { text: "go" })) {
      if (ev.event === "notice" && ev.text.includes("stubborn")) session.cancelTurn();
    }
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(results(session)[0]?.text).toBe("task cancelled by the user");
    let settled = false;
    const waiting = tasks.settled(agent).then(() => {
      settled = true;
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(settled).toBe(false);
    gate.resolve();
    await waiting;
    expect(finished).toBe(true);
  });
});

describe("background", () => {
  test("background task and the status tool", async () => {
    const child = new FakeProvider([FakeProvider.text("background finding")]);
    const tasks = new BackgroundTasks();
    const { agent } = makeParent(
      fx,
      [
        FakeProvider.call(
          "task",
          { description: "dig", subagent_type: "researcher", background: true },
          "t1",
        ),
        FakeProvider.call("task_status", {}, "s1"),
        FakeProvider.text("waiting"),
      ],
      child,
      { background: tasks },
    );
    const session = newSession();
    const events = await drain(agent.run(session, { text: "go" }));
    const all = session
      .messages()
      .flatMap((m) => m.content)
      .filter((b) => b.type === "tool_result");
    const byId = new Map(
      all.map((r) => [r.call_id, r.content.map((p) => (p.type === "text" ? p.text : "")).join("")]),
    );
    const t1 = byId.get("t1") ?? "";
    const handle = (t1.split("started background task ")[1] ?? "").split(";")[0] as string;
    expect(t1).toContain("its result arrives in a later message. Check it with task_status.");
    expect(byId.get("s1")).toContain(handle);
    expect(
      events.some((e) => e.event === "tool_finished" && e.detail === `background ${handle}`),
    ).toBe(true);
    await tasks.wait(handle);
    await tasks.settled(agent);
    const delivered = [
      ...session.drainQueue(),
      ...session.messages().flatMap((m) => (m.role === "user" ? [messageText(m)] : [])),
    ];
    expect(delivered.some((t) => t.includes("background finding"))).toBe(true);
  });

  test("background tasks are not enabled without a host", async () => {
    const { agent } = makeParent(fx, [], new FakeProvider([]));
    const session = newSession();
    const tool = agent.tool("task") as Tool;
    const out = await tool.invoke(ctxFor(agent, session), { description: "x", background: true });
    expect(textOf(out)).toBe("background tasks are not enabled in this host");
    const status = await taskStatusTool().invoke(ctxFor(agent, session), {});
    expect(textOf(status)).toBe("background tasks are not enabled in this host");
  });

  test("task tools do not reach another session's tasks", async () => {
    const tasks = new BackgroundTasks();
    const { agent } = makeParent(fx, [], new FakeProvider([]), { background: tasks });
    const mine = newSession();
    const other = newSession();
    const forever = (signal: AbortSignal) =>
      new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    const handle = tasks.start("theirs", forever, { session: other });
    const status = await taskStatusTool().invoke(ctxFor(agent, mine), { handle });
    expect(textOf(status)).toBe(`no task ${handle}`);
    const cancel = await taskCancelTool().invoke(ctxFor(agent, mine), { handle });
    expect(cancel.isError).toBe(true);
    expect(textOf(cancel)).toBe(`${handle} is not running`);
    expect(["queued", "running"]).toContain(tasks.get(handle)?.status as string);
    const own = await taskStatusTool().invoke(ctxFor(agent, other), { handle });
    expect(textOf(own)).toContain(handle);
    const all = await taskStatusTool().invoke(ctxFor(agent, mine), {});
    expect(textOf(all)).toBe("no background tasks");
    expect((await taskCancelTool().invoke(ctxFor(agent, other), { handle })).isError).toBe(false);
    await tasks.shutdown();
  });

  test(`at most ${MAX_SESSION_BACKGROUND} background tasks per session are queued or running`, async () => {
    const tasks = new BackgroundTasks(1);
    const child = new Hanging();
    const { agent } = makeParent(fx, [], child, { background: tasks });
    const session = newSession();
    const other = newSession();
    const tool = agent.tool("task") as Tool;
    const call = (s: Session) =>
      tool.invoke(ctxFor(agent, s), {
        description: "dig",
        subagent_type: "researcher",
        background: true,
      });
    const handles: string[] = [];
    for (let i = 0; i < MAX_SESSION_BACKGROUND; i++) {
      const out = await call(session);
      expect(out.isError).toBe(false);
      handles.push(out.detail.replace("background ", ""));
    }
    expect(new Set(handles).size).toBe(16);
    const refused = await call(session);
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toBe(
      "too many background tasks in this session (16 queued or running); wait for some to " +
        "finish (task_status) or cancel them (task_cancel), then try again",
    );
    expect(tasks.list(session.id)).toHaveLength(16);
    // у другой сессии свой потолок
    expect((await call(other)).isError).toBe(false);
    const cancelled = await taskCancelTool().invoke(ctxFor(agent, session), {
      handle: handles[5] as string,
    });
    expect(cancelled.isError).toBe(false);
    await tasks.wait(handles[5] as string);
    expect((await call(session)).isError).toBe(false);
    await tasks.shutdown();
    await tasks.settled(agent);
  });

  test("a background child asks out of turn through session.notify", async () => {
    if (Bun.which("git") === null) return;
    const tasks = new BackgroundTasks();
    const child = new Routing({
      run: [FakeProvider.call("execute", { command: "echo hi" }, "k1"), FakeProvider.text("ran")],
    });
    const specs = { x: makeSpec("x", "runner", "p", { tools: ["execute"], unsafe: true }) };
    const { agent } = makeParent(fx, [], child, { specs, yolo: false, background: tasks });
    const session = newSession();
    const seen: unknown[] = [];
    session.subscribe((e) => {
      seen.push(e);
      const ev = e as TurnEvent;
      if (ev.event === "approval_needed") {
        for (const r of ev.value.action_requests) {
          queueMicrotask(() => session.decide(r.call_id, { type: "approve" }));
        }
      }
    });
    const tool = agent.tool("task") as Tool;
    const out = await tool.invoke(ctxFor(agent, session), {
      description: "run",
      subagent_type: "x",
      background: true,
    });
    const handle = out.detail.replace("background ", "");
    const info = await tasks.wait(handle);
    await tasks.settled(agent);
    expect(info.status).toBe("done");
    expect(info.summary).toContain("ran");
    const [kid] = fx.log.children(session.id);
    expect(seen.some((e) => (e as TurnEvent).event === "approval_needed")).toBe(true);
    expect(JSON.stringify(seen)).toContain(`${kid?.id}:k1`);
  });
});
