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
  DEFAULT_DYNAMIC,
  FakeProvider,
  MAX_SESSION_BACKGROUND,
  type ModelRequest,
  makeSpec,
  newToolState,
  type Provider,
  ProviderError,
  type RunChat,
  Session,
  SubagentRunner,
  type SubagentSpec,
  type Tool,
  type ToolContext,
  taskCancelTool,
  taskStatusTool,
  taskTool,
} from "@luna/core";
import { AgentRun, type Message, messageText, type TurnEvent } from "@luna/protocol";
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

describe("subagent activity", () => {
  function capture() {
    const runs: AgentRun[] = [];
    const stops = new Map<string, () => void>();
    const onActivity = (run: AgentRun, stop: () => void) => {
      runs.push(run);
      stops.set(run.callId ?? "", stop);
    };
    return { runs, stops, onActivity };
  }

  test("task reports immutable snapshots, completed steps and the real resume profile", async () => {
    const { runs, stops, onActivity } = capture();
    const child = new FakeProvider([
      FakeProvider.call("ls", {}),
      FakeProvider.text("ok"),
      FakeProvider.text("again"),
    ]);
    const { agent, runner } = makeParent(fx, [], child, { runner: { onActivity } });
    const session = newSession();
    const tool = taskTool(runner);
    await tool.invoke(
      { ...ctxFor(agent, session), runId: "foreground-id" },
      {
        description: "go",
        subagent_type: "researcher",
        tools: ["ls"],
        max_steps: 3,
      },
    );
    expect(runs.map((r) => [r.status, r.steps])).toEqual([
      ["queued", 0],
      ["running", 0],
      ["running", 0],
      ["running", 1],
      ["running", 2],
      ["done", 2],
    ]);
    const first = runs.at(-1) as AgentRun;
    expect(first.childId).toBeTruthy();
    expect(first.startedAt).toBeGreaterThanOrEqual(first.createdAt);
    expect(first.endedAt).toBeGreaterThanOrEqual(first.startedAt as number);
    for (const run of runs) {
      expect(AgentRun.parse(run)).toMatchObject({
        id: "foreground-id",
        sessionId: session.id,
        parentId: null,
        callId: "c1",
        dynamic: true,
        background: false,
        maxSteps: 3,
        name: "researcher",
      });
    }
    runs.length = 0;
    await tool.invoke(
      { ...ctxFor(agent, session), callId: "c2" },
      { description: "again", resume: first.childId },
    );
    stops.get("c1")?.();
    expect(runs[0]).toMatchObject({
      childId: first.childId,
      name: "researcher",
      dynamic: true,
      callId: "c2",
      maxSteps: 3,
      steps: 0,
      status: "queued",
    });
    expect(runs[0]?.id).not.toBe(first.id);
    expect(runs.at(-1)).toMatchObject({ status: "done", steps: 1 });
  });

  test("background resume uses today's ceiling from the first queued snapshot", async () => {
    const { runs, onActivity } = capture();
    const background = new BackgroundTasks(1);
    const child = new FakeProvider([FakeProvider.text("first"), FakeProvider.text("again")]);
    const { agent, runner } = makeParent(fx, [], child, { background });
    const session = newSession();
    const spec = makeSpec("saved", "d", "p", { maxSteps: 9 });
    const first = await runner.run(agent, session, spec, "first", { dynamic: true });
    const limited = new SubagentRunner({
      specs: () => BUILTIN_SUBAGENTS,
      modelFor: () => ({ model: "m", provider: child }),
      dynamic: { ...DEFAULT_DYNAMIC, maxSteps: 2 },
      onActivity,
    });
    await taskTool(limited).invoke(
      { ...ctxFor(agent, session), runId: "background-id" },
      {
        description: "again",
        background: true,
        resume: first.sessionId,
      },
    );
    await background.settled(agent);
    expect(runs.map((r) => r.status)).toEqual(["queued", "running", "running", "done"]);
    for (const r of runs)
      expect(r).toMatchObject({
        id: "background-id",
        name: "saved",
        dynamic: true,
        childId: first.sessionId,
        maxSteps: 2,
      });
  });

  test("targeted stop bounds foreground wait but keeps a hung tool tracked", async () => {
    const { runs, stops, onActivity } = capture();
    const background = new BackgroundTasks();
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const stuck: Tool = {
      name: "stuck",
      description: "Ignores cancellation",
      mutating: false,
      spec: { name: "stuck", description: "Ignores cancellation", parameters: { type: "object" } },
      describe: () => "stuck",
      async invoke() {
        entered.resolve();
        await gate.promise;
        return { content: [], isError: false, detail: "" };
      },
    };
    const { agent, runner } = makeParent(
      fx,
      [],
      new FakeProvider([FakeProvider.call("stuck", {})]),
      {
        background,
        tools: [stuck],
        specs: { s: makeSpec("s", "stuck", "p", { tools: ["stuck"] }) },
        runner: { onActivity },
      },
    );
    const ctx = ctxFor(agent, newSession());
    const work = taskTool(runner, { cancelGraceMs: 20 }).invoke(ctx, {
      description: "go",
      subagent_type: "s",
    });
    const timeout = setTimeout(() => gate.resolve(), 1000);
    try {
      await entered.promise;
      stops.get(ctx.callId)?.();
      expect(textOf(await work)).toBe("task cancelled by the user");
      expect(ctx.signal.aborted).toBe(false);
      expect(runs.at(-1)?.status).toBe("running");
      expect(background.busy(agent)).toBe(true);
    } finally {
      clearTimeout(timeout);
      gate.resolve();
      await background.settled(agent);
    }
    expect(runs.at(-1)?.status).toBe("cancelled");
  });

  test("background stop dismisses the pending approval with its prefixed call id", async () => {
    if (Bun.which("git") === null) return;
    const { runs, stops, onActivity } = capture();
    const background = new BackgroundTasks();
    const child = new FakeProvider([FakeProvider.call("execute", { command: "echo hi" }, "k1")]);
    const specs = { x: makeSpec("x", "runner", "p", { tools: ["execute"], unsafe: true }) };
    const { agent, runner } = makeParent(fx, [], child, {
      specs,
      yolo: false,
      background,
      runner: { onActivity },
    });
    const session = newSession();
    const events: TurnEvent[] = [];
    session.subscribe((e) => {
      const event = e as TurnEvent;
      if (event.event === "approval_needed") {
        events.push(event);
        queueMicrotask(() => stops.get("c1")?.());
      } else if (event.event === "tool_finished") events.push(event);
    });
    await taskTool(runner).invoke(ctxFor(agent, session), {
      description: "run",
      subagent_type: "x",
      background: true,
    });
    await background.settled(agent);
    expect(runs.at(-1)?.status).toBe("cancelled");
    const call_id = `${runs.at(-1)?.childId}:k1`;
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      event: "approval_needed",
      value: { action_requests: [{ call_id, name: "execute" }] },
    });
    expect(events[1]).toEqual({
      event: "tool_finished",
      call_id,
      name: "execute",
      ok: false,
      detail: "cancelled",
      duration: 0,
    });
  });

  test("a thrown setup error releases the only slot and ends once", async () => {
    const { runs, onActivity } = capture();
    const child = new FakeProvider([FakeProvider.text("ok")]);
    let fail = true;
    const { agent, runner } = makeParent(fx, [], child, {
      maxParallel: 1,
      runner: {
        onActivity,
        modelFor: () => {
          if (fail) {
            fail = false;
            throw new Error("setup failed");
          }
          return { provider: child, model: "m" };
        },
      },
    });
    const session = newSession();
    const first = runner.run(agent, session, "researcher", "first");
    const second = runner.run(agent, session, "researcher", "second");
    await expect(first).rejects.toThrow("setup failed");
    expect((await second).ok).toBe(true);
    expect(runs.filter((r) => r.endedAt !== null).map((r) => r.status)).toEqual(["error", "done"]);
  });

  test("queued stop, external abort and active stop preserve FIFO and capacity", async () => {
    const { runs, stops, onActivity } = capture();
    const started = Promise.withResolvers<void>();
    const child = new Hanging();
    const next = new FakeProvider([FakeProvider.text("ok")]);
    const { agent, runner } = makeParent(fx, [], child, {
      maxParallel: 1,
      runner: {
        onActivity,
        modelFor: () => ({
          model: "m",
          provider: child.requests.length
            ? next
            : {
                name: "fake",
                stream(request) {
                  started.resolve();
                  return child.stream(request);
                },
              },
        }),
      },
    });
    const session = newSession();
    const controller = new AbortController();
    const start = (callId: string, signal = controller.signal) =>
      runner.run(agent, session, "researcher", "task", { callId, signal });
    const one = start("one");
    await started.promise;
    const two = start("two");
    const external = new AbortController();
    const three = start("three", external.signal);
    const four = start("four");
    stops.get("two")?.();
    stops.get("two")?.();
    external.abort();
    expect((await two).cancelled).toBe(true);
    expect((await three).cancelled).toBe(true);
    expect(runs.filter((r) => r.status === "cancelled").map((r) => r.startedAt)).toEqual([
      null,
      null,
    ]);
    expect(next.requests).toHaveLength(0);
    stops.get("one")?.();
    expect((await one).cancelled).toBe(true);
    expect(controller.signal.aborted).toBe(false);
    expect((await four).ok).toBe(true);
    expect(runs.filter((r) => r.endedAt !== null).map((r) => r.callId)).toEqual([
      "two",
      "three",
      "one",
      "four",
    ]);
  });

  test("background chat accepts steering only while its own child is running", async () => {
    const background = new BackgroundTasks(1);
    const chats = new Map<string, RunChat>();
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const fake = new FakeProvider([
      FakeProvider.text("first"),
      FakeProvider.text("second"),
      FakeProvider.text("other"),
    ]);
    const child: Provider = {
      name: "fake",
      async *stream(request) {
        ready.resolve();
        await release.promise;
        yield* fake.stream(request);
      },
    };
    const { agent, runner } = makeParent(fx, [], child, {
      background,
      runner: { onActivity: (run, _stop, chat) => chats.set(run.id, chat) },
    });
    const session = newSession();
    const start = (runId: string) =>
      taskTool(runner).invoke(
        { ...ctxFor(agent, session), runId },
        { description: runId, subagent_type: "researcher", background: true },
      );
    await start("active");
    await ready.promise;
    try {
      await start("waiting");
      const queued = chats.get("waiting");
      expect(queued?.send("too early")).toBe(false);
      expect(queued?.messages).toEqual([{ role: "task", text: "waiting" }]);
      expect(chats.get("active")?.send("more")).toBe(true);
    } finally {
      release.resolve();
      await background.settled(agent);
    }
    expect(chats.get("active")?.send("too late")).toBe(false);
    expect(chats.get("active")?.messages.map((m) => m.text)).toEqual([
      "active",
      "more",
      "first",
      "second",
    ]);
    expect(fake.requests[1]?.messages.at(-1)).toMatchObject({
      role: "user",
      content: [{ type: "text", text: "more" }],
    });
    expect(fake.requests[2]?.messages).toHaveLength(1);
  });

  test("both stop paths cancel tasks before the background factory starts", async () => {
    const { runs, stops, onActivity } = capture();
    const background = new BackgroundTasks(1);
    const child = new FakeProvider([]);
    const { agent, runner } = makeParent(fx, [], child, { background, runner: { onActivity } });
    const session = newSession();
    const gate = Promise.withResolvers<void>();
    const blocker = background.start("busy", () => gate.promise, { session });
    try {
      for (const callId of ["local", "external"]) {
        await taskTool(runner).invoke(
          { ...ctxFor(agent, session), callId },
          { description: callId, background: true },
        );
        const handle = background.list(session.id).find((t) => t.label.endsWith(callId))
          ?.handle as string;
        expect(runs.at(-1)).toMatchObject({ callId, status: "queued", background: true });
        if (callId === "local") stops.get(callId)?.();
        else background.cancel(handle);
        expect((await background.wait(handle)).status).toBe("cancelled");
        await background.settled(agent);
        expect(runs.at(-1)).toMatchObject({
          callId,
          status: "cancelled",
          startedAt: null,
          childId: null,
        });
      }
      expect(runs).toHaveLength(4);
      expect(child.requests).toHaveLength(0);
    } finally {
      gate.resolve();
      await background.wait(blocker);
    }
  });

  test("ошибка модели не попадает в контекст родителя через фоновую задачу", async () => {
    const background = new BackgroundTasks(1);
    const child = new FakeProvider([
      [new ProviderError("HTTP 400: MARKER https://internal.test/?key=QUERY", "bad_request", 400)],
    ]);
    const { agent, runner } = makeParent(fx, [], child, { background });
    const session = newSession();
    await taskTool(runner).invoke(ctxFor(agent, session), { description: "bg", background: true });
    await background.settled(agent);
    const info = background.list(session.id)[0];
    expect(info?.status).toBe("failed");
    const queued = session.drainQueue().join("");
    expect(queued).toContain("HTTP 400");
    expect(queued).not.toMatch(/MARKER|QUERY|internal\.test/);
    expect(info?.summary).not.toMatch(/MARKER|QUERY|internal\.test/);
  });

  test("background stop reaches task status; the next provider error is terminal", async () => {
    const { runs, onActivity } = capture();
    const background = new BackgroundTasks(1);
    const { agent, runner } = makeParent(fx, [], new FakeProvider([[new Error("failed")]]), {
      background,
      runner: {
        onActivity(run, stop) {
          onActivity(run, stop);
          if (run.background && run.status === "running") stop();
        },
      },
    });
    const session = newSession();
    await taskTool(runner).invoke(ctxFor(agent, session), { description: "bg", background: true });
    await background.settled(agent);
    expect(runs.at(-1)).toMatchObject({ callId: "c1", background: true, status: "cancelled" });
    expect(background.list(session.id)[0]?.status).toBe("cancelled");
    await runner.run(agent, session, "researcher", "oops");
    expect(runs.at(-1)).toMatchObject({ status: "error", steps: 0 });
  });
});
