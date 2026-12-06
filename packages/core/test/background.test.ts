/** Порт `PY/packages/luna-core/tests/test_background.py`. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AbsPath,
  Agent,
  AgentManager,
  BackgroundTasks,
  builtinTools,
  defineTool,
  EventLog,
  FakeProvider,
  LunaError,
  ok,
  Policy,
  type RunInfo,
  Session,
  type Tool,
  toAbsPath,
  UNATTENDED_APPROVAL_MS,
  Workspace,
} from "@luna/core";
import { messageText, TurnEvent } from "@luna/protocol";
import { z } from "zod";

let dir: AbsPath;
let log: EventLog;
let ws: Workspace;
beforeEach(() => {
  dir = toAbsPath(mkdtempSync(join(tmpdir(), "luna-bg-")));
  log = new EventLog(join(dir, "db", "s.db"));
  ws = new Workspace(dir);
});
afterEach(() => {
  log.close();
  rmSync(dir, { recursive: true, force: true });
});

const newSession = () => Session.create(log, dir);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const backgroundDone = (handle: string, ok: boolean, summary: string) => ({
  event: "background_done",
  handle,
  ok,
  summary,
});

/** Python `asyncio.sleep(60)`: долгое ожидание, которое снимается отменой. */
const forever = (signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 60_000);
    signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  });

function agent(provider: FakeProvider, tools: Tool[] = builtinTools()): Agent {
  return new Agent({
    provider,
    model: "m",
    system: "sys",
    tools,
    workspace: ws,
    policy: new Policy({ workspace: ws }),
  });
}

/** Инструмент `wait_gate`: ждёт, пока тест не откроет ворота. */
function gateTool(gate: Promise<void>): Tool {
  return defineTool({
    name: "wait_gate",
    description: "Block until the test opens the gate.",
    params: z.object({}),
    run: async () => {
      await gate;
      return ok("gate open");
    },
  });
}

async function until(cond: () => boolean): Promise<void> {
  while (!cond()) await sleep(10);
}

describe("BackgroundTasks", () => {
  test("a task's result is queued, logged and notified", async () => {
    const session = newSession();
    const seen: unknown[] = [];
    session.subscribe((e) => seen.push(e));
    const tasks = new BackgroundTasks();
    const handle = tasks.start(
      "check",
      async () => {
        await sleep(50);
        return "all good";
      },
      { session },
    );
    expect(["queued", "running"]).toContain(tasks.get(handle)?.status as string);
    const info = await tasks.wait(handle);
    expect(info.status).toBe("done");
    expect(info.ok).toBe(true);
    expect(info.summary).toBe("all good");
    expect(session.drainQueue()).toEqual([`[background task ${handle} · check · done]\nall good`]);
    expect(session.records().some((r) => r.type === "background_done")).toBe(true);
    expect(seen).toEqual([backgroundDone(handle, true, "all good")]);
    for (const e of seen) TurnEvent.parse(e);
  });

  test("cancel and failure", async () => {
    const session = newSession();
    const tasks = new BackgroundTasks(1);
    const h1 = tasks.start("slow", forever, { session });
    const h2 = tasks.start(
      "bad",
      async () => {
        throw new Error("kaput");
      },
      { session },
    );
    await sleep(50);
    expect(tasks.get(h2)?.status).toBe("queued"); // maxParallel = 1
    expect(tasks.cancel(h1)).toBe(true);
    expect((await tasks.wait(h1)).status).toBe("cancelled");
    const info = await tasks.wait(h2);
    expect(info.status).toBe("failed");
    expect(info.summary).toContain("kaput");
    expect(tasks.list(session.id).map((t) => t.handle)).toEqual([h1, h2]);
  });

  // Python `test_task_tool_background_and_status_tools`: инструменты `task` /
  // `task_status` — фаза 6; здесь — та же доставка задачи, запущенной из инструмента хода.
  test("a task started inside a turn is delivered to that session", async () => {
    const session = newSession();
    const tasks = new BackgroundTasks();
    let handle = "";
    const spawn = defineTool({
      name: "spawn",
      description: "Start background work.",
      params: z.object({}),
      run: async () => {
        handle = tasks.start("dig", async () => "background finding", { session });
        return ok(`started background task ${handle}; check task_status`);
      },
    });
    const fake = new FakeProvider([
      FakeProvider.call("spawn", {}, "t1"),
      FakeProvider.text("waiting"),
    ]);
    for await (const e of agent(fake, [spawn]).run(session, { text: "go" })) TurnEvent.parse(e);
    expect(tasks.list(session.id).map((t) => t.handle)).toEqual([handle]);
    await tasks.wait(handle);
    // доставлено либо внутри хода (на границе шага), либо в очередь к следующему
    const delivered = [
      ...session.drainQueue(),
      ...session
        .messages()
        .filter((m) => m.role === "user")
        .map(messageText),
    ];
    expect(delivered.some((text) => text.includes("background finding"))).toBe(true);
  });

  test("a task cancelled before its first step is delivered exactly once", async () => {
    const session = newSession();
    const seen: unknown[] = [];
    session.subscribe((e) => seen.push(e));
    const tasks = new BackgroundTasks();
    const handle = tasks.start("early", forever, { session });
    expect(tasks.cancel(handle)).toBe(true); // до первого шага задачи
    expect((await tasks.wait(handle)).status).toBe("cancelled");
    await sleep(0);
    expect(session.drainQueue()).toEqual([
      `[background task ${handle} · early · cancelled]\ncancelled`,
    ]);
    expect(seen).toEqual([backgroundDone(handle, false, "cancelled")]);
    expect(session.records().filter((r) => r.type === "background_done")).toHaveLength(1);

    const done: RunInfo[] = [];
    const manager = new AgentManager({ onDone: (i) => done.push(i) });
    manager.start(agent(new FakeProvider([FakeProvider.text("never")])), session, "go");
    await manager.shutdown(); // отменён до первого шага хода
    await sleep(0);
    expect(done.map((i) => i.status)).toEqual(["cancelled"]);
    expect(seen.slice(1)).toEqual([backgroundDone(session.id, false, "")]);
    expect(session.records().some((r) => r.type === "turn_started")).toBe(false);
  });

  // Python `test_task_tools_do_not_reach_other_sessions_tasks`: сами инструменты
  // `task_status` / `task_cancel` — фаза 6; здесь — отбор задач по сессии, на котором они стоят.
  test("tasks are listed per session", async () => {
    const mine = newSession();
    const other = newSession();
    const tasks = new BackgroundTasks();
    const handle = tasks.start("theirs", forever, { session: other });
    expect(tasks.list(mine.id)).toEqual([]);
    expect(tasks.list(other.id).map((t) => t.handle)).toEqual([handle]);
    expect(tasks.list().map((t) => t.handle)).toEqual([handle]);
    expect(["queued", "running"]).toContain(tasks.get(handle)?.status as string);
    expect(tasks.cancel("bg-unknown")).toBe(false);
    await tasks.shutdown();
    expect(tasks.get(handle)?.status).toBe("cancelled");
    expect(tasks.cancel(handle)).toBe(false); // уже не идёт
  });

  test("settled(owner) waits for the owner's work, cleanup after cancel included", async () => {
    const session = newSession();
    const tasks = new BackgroundTasks(1);
    const owner = {};
    const stranger = {};
    await tasks.settled(owner); // нет задач — сразу
    let cleaned = false;
    const cleanup = Promise.withResolvers<void>();
    // работа соблюдает отмену, но ещё доводит уборку после неё
    const work = async (signal: AbortSignal) => {
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      await cleanup.promise;
      cleaned = true;
    };
    const first = tasks.start("first", work, { session, owner });
    const queued = tasks.start("queued", async () => "ok", { session, owner });
    tasks.start("foreign", async () => "ok", { session, owner: stranger });
    let settled = false;
    const waiting = tasks.settled(owner).then(() => {
      settled = true;
    });
    await sleep(20);
    expect(settled).toBe(false);
    expect(tasks.cancel(first)).toBe(true);
    expect((await tasks.wait(first)).status).toBe("cancelled");
    await tasks.wait(queued);
    await sleep(20);
    expect(settled).toBe(false); // итог доставлен, но уборка ещё идёт
    cleanup.resolve();
    await waiting;
    expect(cleaned).toBe(true);
    await tasks.settled(stranger);
    await tasks.settled(owner);
  });

  test("at most 200 finished tasks are retained", async () => {
    const session = newSession();
    const tasks = new BackgroundTasks();
    const gate = Promise.withResolvers<void>();
    const live = tasks.start("live", () => gate.promise, { session });
    const handles = Array.from({ length: 205 }, (_, i) =>
      tasks.start(`q${i}`, async () => "ok", { session }),
    );
    await until(() => tasks.liveCount === 1);
    expect(tasks.list().length).toBeLessThanOrEqual(200 + 1);
    expect(tasks.get(handles[0] as string)).toBeNull();
    expect(tasks.get(handles.at(-1) as string)).not.toBeNull();
    // вытесненный handle — понятная ошибка
    await expect(tasks.wait(handles[0] as string)).rejects.toThrow(
      new LunaError(`no task ${handles[0]}`),
    );
    await expect(tasks.wait("bg-unknown")).rejects.toThrow(new LunaError("no task bg-unknown"));
    expect(["queued", "running"]).toContain(tasks.get(live)?.status as string);
    expect(tasks.liveCount).toBe(1); // законченные задачи не держат промисы
    gate.resolve();
    expect((await tasks.wait(live)).status).toBe("done");
    expect((await tasks.wait(handles.at(-1) as string)).status).toBe("done");
  });
});

describe("AgentManager", () => {
  test("a run survives the client disconnecting", async () => {
    const gate = Promise.withResolvers<void>();
    const a = agent(
      new FakeProvider([FakeProvider.call("wait_gate", {}), FakeProvider.text("finished the job")]),
      [gateTool(gate.promise)],
    );
    const session = newSession();
    const done: RunInfo[] = [];
    const manager = new AgentManager({ onDone: (i) => done.push(i) });
    const info = manager.start(a, session, "long job", { label: "job" });
    expect(["queued", "running"]).toContain(info.status);
    expect(info.label).toBe("job");
    expect(() => manager.start(a, session, "again")).toThrow(LunaError);
    const received: Array<Record<string, unknown>> = [];
    const unsubscribe = manager.subscribe(session.id, (e) => received.push(e));
    expect(manager.hasListeners(session.id)).toBe(true);
    await until(() => received.some((e) => e.event === "tool_started"));
    unsubscribe(); // TUI закрылся
    expect(manager.hasListeners(session.id)).toBe(false);
    gate.resolve();
    const final = await manager.wait(session.id);
    expect(final.status).toBe("done");
    expect(final.text).toContain("finished the job");
    expect(done).toEqual([final]);
    expect(received.some((e) => e.event === "turn_done")).toBe(false); // никто уже не слушал
    const replay = manager.events(session.id);
    expect(replay.at(-1)?.event).toBe("turn_done");
    expect(replay.map((e) => e.index)).toEqual(replay.map((_, k) => k));
    for (const e of replay) TurnEvent.parse(e);
    expect(manager.events(session.id, replay.length - 2).map((e) => e.event)).toEqual([
      "turn_done",
    ]);
    const reopened = Session.open(log, session.id);
    expect(messageText(reopened.messages().at(-1) as never)).toBe("finished the job");
  });

  test("waiting status and cancel", async () => {
    const a = agent(new FakeProvider([FakeProvider.call("execute", { command: "echo hi" }, "c1")]));
    const session = newSession();
    const manager = new AgentManager();
    manager.start(a, session, "go");
    await until(() => manager.get(session.id)?.status === "waiting");
    expect(manager.cancel(session.id)).toBe(true);
    expect((await manager.wait(session.id)).status).toBe("cancelled");
    expect(manager.cancel(session.id)).toBe(false);
    await manager.shutdown();
  });

  test("an approval nobody watches is cancelled after the timeout; the slot is freed", async () => {
    const asking = agent(
      new FakeProvider([FakeProvider.call("execute", { command: "echo hi" }, "c1")]),
    );
    const session = newSession();
    const manager = new AgentManager({ maxParallel: 1, unattendedMs: 50 });
    manager.start(asking, session, "go", { origin: "background" });
    await until(() => manager.get(session.id)?.status === "waiting");
    // второй запуск ждёт слота, который держит ждущий подтверждения
    const other = newSession();
    manager.start(agent(new FakeProvider([FakeProvider.text("next")])), other, "go");
    expect(manager.get(other.id)?.status).toBe("queued");
    const info = await manager.wait(session.id);
    expect(info.status).toBe("cancelled");
    expect(info.error).toBe("cancelled: an approval waited 1 minute with no client watching");
    const notices = manager.events(session.id).filter((e) => e.event === "notice");
    expect(notices.at(-1)).toMatchObject({ level: "warn", text: info.error });
    expect((await manager.wait(other.id)).status).toBe("done");
    await manager.shutdown();
  });

  test("a watched approval is not cancelled; the timeout starts when the last client leaves", async () => {
    const asking = agent(
      new FakeProvider([FakeProvider.call("execute", { command: "echo hi" }, "c1")]),
    );
    const session = newSession();
    const manager = new AgentManager({ unattendedMs: 60 });
    const unsubscribe = manager.subscribe(session.id, () => {});
    manager.start(asking, session, "go");
    await until(() => manager.get(session.id)?.status === "waiting");
    await sleep(200);
    expect(manager.get(session.id)?.status).toBe("waiting");
    unsubscribe();
    expect((await manager.wait(session.id)).status).toBe("cancelled");
    await manager.shutdown();
  });

  test("an approval answered just as the timeout fires is not cancelled", async () => {
    const asking = agent(
      new FakeProvider([
        FakeProvider.call("execute", { command: "echo hi" }, "c1"),
        FakeProvider.text("done"),
      ]),
    );
    const session = newSession();
    const manager = new AgentManager({ unattendedMs: 60_000 });
    // таймер ловится, чтобы сработать ровно после решения, но до того, как ход его увидел
    const fire: Array<() => void> = [];
    const real = globalThis.setTimeout;
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: () => void,
      ms?: number,
    ) => {
      if (ms === 60_000) {
        fire.push(fn);
        return real(() => {}, 0);
      }
      return real(fn, ms);
    }) as typeof setTimeout);
    try {
      manager.start(asking, session, "go");
      await until(() => manager.get(session.id)?.status === "waiting" && fire.length === 1);
      session.decide("c1", { type: "approve" });
      expect(manager.get(session.id)?.status).toBe("waiting"); // ход ещё не увидел решение
      (fire[0] as () => void)();
    } finally {
      timers.mockRestore();
    }
    const info = await manager.wait(session.id);
    expect(info.status).toBe("done");
    expect(info.error).toBe("");
    await manager.shutdown();
  });

  test("the default unattended timeout is 30 minutes", () => {
    expect(UNATTENDED_APPROVAL_MS).toBe(30 * 60_000);
  });

  test("at most 200 finished runs are retained", async () => {
    const gate = Promise.withResolvers<void>();
    const manager = new AgentManager({ maxParallel: 8 });
    const liveSession = newSession();
    const slow = agent(
      new FakeProvider([FakeProvider.call("wait_gate", {}), FakeProvider.text("x")]),
      [gateTool(gate.promise)],
    );
    manager.start(slow, liveSession, "live");
    const ids: string[] = [];
    for (let i = 0; i < 205; i++) {
      const s = newSession();
      manager.start(agent(new FakeProvider([FakeProvider.text(`r${i}`)])), s, "go");
      await manager.wait(s.id);
      ids.push(s.id);
    }
    const first = ids[0] as string;
    const last = ids.at(-1) as string;
    expect(manager.list().length).toBeLessThanOrEqual(200 + 1);
    expect(manager.get(first)).toBeNull();
    expect(manager.events(first)).toEqual([]);
    // вытесненный запуск — понятная ошибка
    await expect(manager.wait(first)).rejects.toThrow(new LunaError(`no run for session ${first}`));
    await expect(manager.wait("nope")).rejects.toThrow(new LunaError("no run for session nope"));
    expect(manager.get(last)?.status).toBe("done");
    expect(["running", "waiting"]).toContain(manager.get(liveSession.id)?.status as string);
    expect(manager.liveSessions()).toEqual([liveSession.id]);
    gate.resolve();
    expect((await manager.wait(liveSession.id)).status).toBe("done");
    expect((await manager.wait(last)).status).toBe("done");
  });

  test("the event index is monotonic across runs", async () => {
    const session = newSession();
    const a = agent(new FakeProvider([FakeProvider.text("one"), FakeProvider.text("two")]));
    const manager = new AgentManager();
    manager.start(a, session, "first");
    await manager.wait(session.id);
    const last = manager.events(session.id).at(-1)?.index as number;
    manager.start(a, session, "second");
    await manager.wait(session.id);
    const second = manager.events(session.id);
    expect(second[0]?.index).toBe(last + 1);
    expect(manager.events(session.id, last).at(-1)?.event).toBe("turn_done");
  });

  test("the buffer keeps exactly the last `buffer` events, in linear time", async () => {
    const total = 20_000;
    const chatty = defineTool({
      name: "chatty",
      description: "Emit many notices.",
      params: z.object({}),
      run: async (_args, ctx) => {
        for (let k = 0; k < total; k++) ctx.emit({ event: "notice", level: "dim", text: `n${k}` });
        return ok("done");
      },
    });
    const session = newSession();
    const manager = new AgentManager({ buffer: 5000 });
    const t0 = performance.now();
    manager.start(
      agent(new FakeProvider([FakeProvider.call("chatty", {}), FakeProvider.text("end")]), [
        chatty,
      ]),
      session,
      "go",
    );
    expect((await manager.wait(session.id)).status).toBe("done");
    expect(performance.now() - t0).toBeLessThan(5_000);
    const events = manager.events(session.id);
    expect(events).toHaveLength(5000);
    const lastIndex = events.at(-1)?.index as number;
    expect(lastIndex).toBeGreaterThan(total);
    expect(events.map((e) => e.index)).toEqual(events.map((_, k) => lastIndex - 4999 + k));
    expect(events.at(-1)?.event).toBe("turn_done");
    expect(manager.events(session.id, lastIndex - 2).map((e) => e.index)).toEqual([
      lastIndex - 1,
      lastIndex,
    ]);
    expect(manager.events(session.id, lastIndex)).toEqual([]);
    expect(manager.events(session.id).map((e) => e.index)).toEqual(events.map((e) => e.index));
  });

  test("a hard cancel releases the maxParallel slot", async () => {
    const manager = new AgentManager({ maxParallel: 1 });
    const quick = (text: string) => agent(new FakeProvider([FakeProvider.text(text)]));
    const gate = Promise.withResolvers<void>();
    const holder = newSession();
    manager.start(
      agent(new FakeProvider([FakeProvider.call("wait_gate", {}), FakeProvider.text("x")]), [
        gateTool(gate.promise),
      ]),
      holder,
      "hold",
    );
    await until(() => manager.get(holder.id)?.status === "running");
    // отмена, пока запуск ждёт слот
    const queued = newSession();
    manager.start(quick("never"), queued, "go");
    expect(manager.get(queued.id)?.status).toBe("queued");
    expect(manager.cancel(queued.id)).toBe(true);
    expect((await manager.wait(queued.id)).status).toBe("cancelled");
    gate.resolve();
    expect((await manager.wait(holder.id)).status).toBe("done");
    const next = newSession();
    manager.start(quick("next"), next, "go");
    expect((await manager.wait(next.id)).status).toBe("done");

    // shutdown посреди хода, который держит слот
    const stuck = Promise.withResolvers<void>();
    const running = newSession();
    manager.start(
      agent(new FakeProvider([FakeProvider.call("wait_gate", {}), FakeProvider.text("x")]), [
        gateTool(stuck.promise),
      ]),
      running,
      "hold",
    );
    await until(() => manager.events(running.id).some((e) => e.event === "tool_started"));
    await manager.shutdown();
    expect(manager.get(running.id)?.status).toBe("cancelled");
    const after = newSession();
    manager.start(quick("after"), after, "go");
    expect((await manager.wait(after.id)).status).toBe("done");
  });

  test("swallowed callback errors are logged", async () => {
    const warned = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const boom = () => {
        throw new Error("listener exploded");
      };
      const session = newSession();
      session.subscribe(boom);
      const tasks = new BackgroundTasks();
      await tasks.wait(tasks.start("t", async () => "ok", { session }));
      const messages = () => warned.mock.calls.map((c) => c.map(String).join(" "));
      expect(messages().some((m) => m.includes("listener exploded"))).toBe(true);
      warned.mockClear();

      const runSession = newSession();
      const manager = new AgentManager({ onDone: boom });
      manager.start(agent(new FakeProvider([FakeProvider.text("hi")])), runSession, "go");
      manager.subscribe(runSession.id, boom);
      expect((await manager.wait(runSession.id)).status).toBe("done"); // сбои не ломают ход
      expect(messages().some((m) => m.includes("on_done") && m.includes("listener exploded"))).toBe(
        true,
      );
      expect(messages().some((m) => m.includes("run listener") && m.includes("exploded"))).toBe(
        true,
      );
    } finally {
      warned.mockRestore();
    }
  });

  // Python `test_start_without_a_running_loop_leaves_no_phantom_entries`: в JS цикл событий
  // есть всегда; отказ `start` проверяется на занятой сессии — он тоже ничего не регистрирует.
  test("a refused start leaves no phantom entries", async () => {
    const session = newSession();
    const gate = Promise.withResolvers<void>();
    const a = agent(
      new FakeProvider([FakeProvider.call("wait_gate", {}), FakeProvider.text("x")]),
      [gateTool(gate.promise)],
    );
    const gen = a.run(session, { text: "busy" }); // ход идёт мимо менеджера
    const first = await gen.next();
    expect(first.value?.event).toBe("turn_started");
    const manager = new AgentManager();
    expect(() => manager.start(a, session, "go")).toThrow(
      new LunaError(`session ${session.id} is already running`),
    );
    expect(manager.list()).toEqual([]);
    expect(manager.events(session.id)).toEqual([]);
    expect(manager.liveSessions()).toEqual([]);
    gate.resolve();
    for await (const _ of gen) {
      // дочитать ход
    }
    expect(session.busy).toBe(false);
  });
});

test("unsubscribing the last listener forgets the session's key", () => {
  const manager = new AgentManager();
  const listeners = (manager as unknown as { listeners: Map<string, unknown[]> }).listeners;
  const one = manager.subscribe("s1", () => {});
  const two = manager.subscribe("s1", () => {});
  one();
  expect(listeners.has("s1")).toBe(true);
  two();
  two(); // повторная отписка безопасна
  expect(listeners.has("s1")).toBe(false);
  expect(manager.hasListeners("s1")).toBe(false);
});
