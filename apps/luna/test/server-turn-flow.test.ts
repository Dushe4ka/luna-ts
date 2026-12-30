/** Поток хода на сервере (порт `PY/tests/test_server_turn_flow.py`). */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Agent, FakeProvider, type Session } from "@luna/core";
import { emptyUsage, type TurnEvent } from "@luna/protocol";
import type { AgentBundle } from "../src/agent.ts";
import { createApp } from "../src/server/app.ts";
import { Follower } from "../src/server/turns.ts";
import { beforeTurn, prepareTurn } from "../src/turn/engine.ts";
import {
  cleanup,
  type Env,
  type MakeAppOptions,
  makeApp,
  makeEnv,
  readSse,
  type Served,
  send,
  serve,
  settle,
  stripIndex,
  until,
} from "./support/server.ts";
import { bunScript, posix } from "./support/shellcmd.ts";

let tmp: string;
let env: Env;
let project: string;
let served: Served | null = null;

beforeEach(() => {
  ({ tmp, env } = makeEnv("поток-"));
  project = join(tmp, "проект");
  mkdirSync(project);
});
afterEach(async () => {
  await served?.close();
  served = null;
  cleanup(tmp);
});

const start = (opts: MakeAppOptions = {}) => {
  const app = makeApp(env, opts);
  served = serve(app);
  return { app, s: served };
};

const writeCall = (path = "a.txt", callId = "w1") =>
  FakeProvider.call("write_file", { file_path: path, content: "x" }, callId);

/** `.luna.toml` проекта (Python `_project`). */
const projectToml = (opts: { verify?: string; yolo?: boolean } = {}) => {
  writeFileSync(
    join(project, ".luna.toml"),
    "[agent]\n" +
      `verify_command = ${JSON.stringify(opts.verify ?? "")}\nformat_command = ""\n` +
      `diagnose_command = ""\nyolo = ${opts.yolo ? "true" : "false"}\n`,
  );
};

describe("turn flow (PY tests/test_server_turn_flow.py)", () => {
  test("two sessions in one workdir are isolated", async () => {
    const { app } = start();
    const one = await app.state.runtimes.get("t1", project);
    one.setPlan(true);
    const two = await app.state.runtimes.get("t2", project);
    expect(two.state.plan).toBe(false);
    expect((await one.bundle()).agent).not.toBe((await two.bundle()).agent);
  });

  test("a second turn while the session lock is held is 409", async () => {
    const { app, s } = start();
    const runtime = await app.state.runtimes.get("t1", project);
    const gate = Promise.withResolvers<void>();
    const held = runtime.lock.run(() => gate.promise);
    const resp = await s.fetch("/sessions/t1/messages", {
      method: "POST",
      json: { workdir: project, content: "hi" },
    });
    gate.resolve();
    await held;
    expect(resp.status).toBe(409);
    expect(await resp.json()).toEqual({ error: "session_busy" });
    expect(app.state.followers.size).toBe(0);
  });

  test("an abandoned approval keeps the session busy until cancelled", async () => {
    const { app, s } = start({
      default: [writeCall(), FakeProvider.text("done"), FakeProvider.text("ok")],
    });
    const first = await send(s, "t1", project, "write");
    expect(first.events.at(-1)?.event).toBe("approval_needed");
    const busy = await send(s, "t1", project, "hi");
    expect(busy.resp.status).toBe(409);
    const cancel = await s.fetch("/sessions/t1/cancel", { method: "POST" });
    expect(await cancel.json()).toEqual({ cancelled: true });
    await app.state.manager.wait("t1");
    const { resp, events } = await send(s, "t1", project, "hi");
    expect(resp.status).toBe(200);
    expect(events.at(-1)?.event).toBe("turn_done");
    expect(existsSync(join(project, "a.txt"))).toBe(false);
  });

  test("a mutating turn with a failing verify streams notices and the fix-up", async () => {
    // первая проверка падает с "boom", вторая проходит (Python подменял run_verify)
    const flag = join(tmp, "verified.flag");
    const verify = bunScript(
      tmp,
      "verify",
      `const fs = require("fs");\nconst flag = ${JSON.stringify(posix(flag))};\n` +
        `if (fs.existsSync(flag)) process.exit(0);\nfs.writeFileSync(flag, "");\n` +
        `console.log("boom");\nprocess.exit(1);\n`,
    );
    projectToml({ verify, yolo: true });
    const { s } = start({
      default: [writeCall(), FakeProvider.text("wrote it"), FakeProvider.text("fixed it")],
    });
    const { events: raw } = await send(s, "t1", project, "write a file");
    const events = stripIndex(raw);
    const notices = events.filter((e) => e.event === "notice");
    expect(notices).toContainEqual({ event: "notice", level: "warn", text: "verify failed\nboom" });
    expect(notices).toContainEqual({ event: "notice", level: "ok", text: "✓ verify ok" });
    const texts = events
      .filter((e) => e.event === "text_delta")
      .map((e) => String(e.text))
      .join("");
    expect(texts).toContain("fixed it");
    expect(events.filter((e) => e.event === "turn_done").length).toBe(1);
  });

  test("pinned files reach the model", async () => {
    writeFileSync(join(project, "keep.md"), "PINNED-CONTENT\n");
    const providers = new Map<string, FakeProvider>();
    const { app, s } = start({ providers });
    const runtime = await app.state.runtimes.get("t1", project);
    runtime.state.pinned.add("keep.md");
    await send(s, "t1", project, "hi");
    const last = providers.get("t1")?.requests[0]?.messages.at(-1);
    expect(JSON.stringify(last?.content)).toContain("PINNED-CONTENT");
  });

  test("a turn is prepared only while holding the session lock", async () => {
    const seen: boolean[] = [];
    let app: ReturnType<typeof makeApp> | null = null;
    ({ app } = start({
      turnDeps: {
        prepareTurn: (state, line, opts) => {
          seen.push(app?.state.runtimes.peek("t1")?.lock.locked ?? false);
          return prepareTurn(state, line, opts);
        },
      },
    }));
    await send(served as Served, "t1", project, "hi");
    expect(seen).toEqual([true]);
  });

  test("racing messages get one turn and one 409", async () => {
    // подготовка с паузой: оба запроса точно приходят, пока первый ход готовится
    const { s } = start({
      turnDeps: {
        beforeTurn: async (state) => {
          await beforeTurn(state);
          await Bun.sleep(50);
        },
      },
    });
    const results = await Promise.all([
      send(s, "t1", project, "one"),
      send(s, "t1", project, "two"),
    ]);
    expect(results.map((r) => r.resp.status).sort()).toEqual([200, 409]);
  });

  test("the stream opens before the turn is prepared (a slow start never orphans the turn)", async () => {
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const { s } = start({
      turnDeps: {
        beforeTurn: async (state) => {
          entered.resolve();
          await gate.promise;
          await beforeTurn(state);
        },
      },
    });
    const pending = s.fetch("/sessions/t1/messages", {
      method: "POST",
      json: { workdir: project, content: "hi" },
    });
    await entered.promise;
    // подготовка ещё идёт, а заголовки уже пришли
    const resp = await Promise.race([pending, Bun.sleep(2000).then(() => null)]);
    gate.resolve();
    expect(resp?.status).toBe(200);
    expect(resp?.headers.get("content-type")).toContain("text/event-stream");
    const events = await readSse((resp ?? (await pending)) as Response);
    expect(events.at(-1)?.event).toBe("turn_done");
  });

  test("validation errors stay HTTP errors before the stream opens", async () => {
    const { s } = start({ trustCheck: () => false });
    const untrusted = await s.fetch("/sessions/t1/messages", {
      method: "POST",
      json: { workdir: project, content: "hi" },
    });
    expect(untrusted.status).toBe(403);
    await untrusted.arrayBuffer();
  });

  test("a failing prepare reports a readable error", async () => {
    const { app, s } = start({
      turnDeps: {
        prepareTurn: () => {
          throw new TypeError("bad .luna.toml");
        },
      },
    });
    const logged: string[] = [];
    const original = console.error;
    console.error = (text: string) => logged.push(text);
    let events: Record<string, unknown>[];
    try {
      ({ events } = await send(s, "t1", project, "hi"));
    } finally {
      console.error = original;
    }
    expect(logged).toEqual(["could not prepare a turn for t1: TypeError"]);
    const runtime = app.state.runtimes.peek("t1");
    expect(events).toEqual([
      {
        event: "error",
        message: "Не удалось подготовить ход: TypeError: bad .luna.toml",
        kind: "error",
      },
    ]);
    expect(runtime?.lock.locked).toBe(false);
    expect(app.state.runtimes.running("t1")).toBe(false);
    expect(app.state.followers.size).toBe(0);
  });

  test("a message without content is a readable error (Python KeyError)", async () => {
    const { s } = start();
    const original = console.error;
    console.error = () => {};
    let events: Record<string, unknown>[];
    try {
      const resp = await s.fetch("/sessions/t1/messages", {
        method: "POST",
        json: { workdir: project },
      });
      events = await readSse(resp);
    } finally {
      console.error = original;
    }
    expect(events).toEqual([
      { event: "error", message: "Не удалось подготовить ход: KeyError: 'content'", kind: "error" },
    ]);
  });

  test("a client disconnect mid-turn lets the turn finish", async () => {
    projectToml({ yolo: true });
    const { app, s } = start({
      default: [
        FakeProvider.call("execute", { command: "sleep 0.2" }, "c1"),
        FakeProvider.text("a"),
      ],
    });
    // Проверяем отключение клиента уже авторизованной команды без нового диалога.
    (await app.state.runtimes.get("t1", project)).setAccess("full");
    const controller = new AbortController();
    const resp = await s.fetch("/sessions/t1/messages", {
      method: "POST",
      json: { workdir: project, content: "hi" },
      signal: controller.signal,
    });
    await readSse(resp, () => true); // первое событие пришло, потом клиент уходит
    controller.abort();
    const info = await app.state.manager.wait("t1");
    const runtime = app.state.runtimes.peek("t1");
    expect(info.status).toBe("done");
    expect(runtime?.lock.locked).toBe(false);
    expect(runtime?.session.busy).toBe(false);
  });

  test("reload_after on a message rebuilds after the turn", async () => {
    const built: string[] = [];
    const { app, s } = start({ built });
    const { events } = await send(s, "t1", project, "WRITE AGENTS.md", {
      extra: { reload_after: true },
    });
    await settle(app);
    expect(events.at(-1)?.event).toBe("turn_done");
    expect(built).toEqual(["t1", "t1"]);
  });

  // test_reload_requested_by_a_tool_rebuilds_after_the_turn: инструмента manage_skills в TS
  // ещё нет (фаза 6); путь сервера проверяется агентом, который сам выдаёт reload_requested.
  test("reload_requested from the run rebuilds after the turn", async () => {
    const built: string[] = [];
    const agent = {
      tool: () => undefined,
      async *run(session: Session): AsyncGenerator<TurnEvent> {
        void session;
        yield { event: "turn_started", turn_id: "x" };
        yield { event: "reload_requested" };
        yield {
          event: "turn_done",
          usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0 },
          cost: 0,
          stop_reason: "end",
        };
      },
    } as unknown as Agent;
    const app = createApp({
      token: "t",
      env,
      trustCheck: () => true,
      build: async (runtime) => {
        built.push(runtime.id);
        return {
          agent,
          live: {
            mcpAdded: async () => ({ tools: [], skipped: [] }),
            mcpRemoved: async () => {},
            skillsChanged: () => {},
          },
          subagents: { names: () => new Set<string>() },
          close: async () => {},
        } as unknown as AgentBundle;
      },
    });
    served = serve(app);
    const { events } = await send(served, "t1", project, "drop the demo skill");
    await settle(app);
    expect(events.some((e) => e.event === "reload_requested")).toBe(true);
    expect(built).toEqual(["t1", "t1"]);
  });
});

describe("a broken project config fails closed", () => {
  const quiet = <T>(fn: () => Promise<T>): Promise<T> => {
    const original = console.error;
    console.error = () => {};
    return fn().finally(() => {
      console.error = original;
    });
  };
  const broken = () =>
    writeFileSync(join(project, ".luna.toml"), '[sandbox]\nkind = "docker"\nimage = \n');

  test("a turn with a .luna.toml that does not parse is refused, not run without it", async () => {
    broken();
    const built: string[] = [];
    const { app, s } = start({ built });
    const { events } = await quiet(() => send(s, "t1", project, "hi"));
    expect(events).toHaveLength(1);
    expect(events[0]?.event).toBe("error");
    expect(String(events[0]?.message)).toStartWith("Не удалось подготовить ход: LunaConfigError: ");
    expect(built).toEqual([]);
    expect(app.state.runtimes.running("t1")).toBe(false);
  });

  test("поток отправителя содержит идентификатор запуска из статуса сессии", async () => {
    const { app, s } = start();
    const { events } = await send(s, "t1", project, "hi");
    const id = app.state.manager.get("t1")?.runId;
    expect(id).toBeString();
    expect(events.find((e) => e.event === "turn_started")?.run_id).toBe(id);
  });

  test("a config broken after the agent was built still refuses the next turn", async () => {
    const { s } = start();
    expect((await send(s, "t1", project, "hi")).events.at(-1)?.event).toBe("turn_done");
    broken();
    const { events } = await quiet(() => send(s, "t1", project, "again"));
    expect(events.map((e) => e.event)).toEqual(["error"]);
  });

  test("the pipeline keeps the last good config; /state still answers", async () => {
    projectToml({ verify: "echo hi" });
    const { app, s } = start();
    await send(s, "t1", project, "hi");
    const runtime = app.state.runtimes.peek("t1");
    broken();
    expect(() => runtime?.config()).toThrow();
    expect(runtime?.pipelineConfig()?.verifyCommand).toBe("echo hi");
    const state = await s.fetch(`/sessions/t1/state?workdir=${encodeURIComponent(project)}`);
    expect(state.status).toBe(200);
    await state.arrayBuffer();
  });

  test("no good config ever: no pipeline config", async () => {
    broken();
    const { app } = start();
    const runtime = await app.state.runtimes.get("t1", project);
    expect(runtime.pipelineConfig()).toBeNull();
  });
});

describe("a follower that does not read is bounded", () => {
  let mute: ReturnType<typeof spyOn>;
  beforeEach(() => {
    mute = spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => mute.mockRestore());

  test("overflowing the per-follower queue closes that follower only", async () => {
    const { app } = start({ turnDeps: { followerMaxEvents: 3 } });
    const slow = new Follower(app.state, "t1");
    const other = new Follower(app.state, "t1");
    for (let k = 0; k < 4; k++) slow.runEvent({ event: "text_delta", text: `x${k}` });
    other.runEvent({ event: "text_delta", text: "x0" });
    expect(await slow.next()).toBeNull(); // переполнение: поток кончается, клиент переподключится
    expect(app.state.followers.get("t1")?.has(slow)).toBe(false);
    expect((await other.next())?.event).toEqual({ event: "text_delta", text: "x0" });
    other.close();
  });

  test("the size cap counts the event's wire characters", async () => {
    const { app } = start({ turnDeps: { followerMaxChars: 100 } });
    const slow = new Follower(app.state, "t1");
    slow.runEvent({ event: "text_delta", text: "a".repeat(60) });
    slow.runEvent({ event: "text_delta", text: "b".repeat(60) });
    expect(await slow.next()).toBeNull();
  });

  /** Агент: `count` событий, затем ждёт `gate` и заканчивает ход. */
  const burst = (count: number, gate: Promise<void> = Promise.resolve()) => ({
    async *run(): AsyncGenerator<TurnEvent> {
      for (let k = 0; k < count; k++) yield { event: "text_delta", text: `e${k}` };
      await gate;
      yield { event: "turn_done", usage: emptyUsage(), cost: null, stop_reason: "end" };
    },
  });

  test("the event cap stays within the replay buffer: a cut follower resumes losslessly", async () => {
    const { app, s } = start({ eventBuffer: 10 });
    const runtime = await app.state.runtimes.get("t1", project);
    const slow = new Follower(app.state, "t1");
    const gate = Promise.withResolvers<void>();
    app.state.manager.start(burst(8, gate.promise), runtime.session, "x");
    await until(() => app.state.manager.events("t1").length === 8);
    // предел — половина буфера (5): поток закрыт, не дочитав
    expect(await slow.next()).toBeNull();
    const resp = await s.fetch("/sessions/t1/events?after=-1");
    const reading = readSse(resp);
    await Bun.sleep(20);
    gate.resolve();
    const events = await reading;
    expect(events.map((e) => e.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(events.some((e) => e.event === "notice")).toBe(false);
  });

  test("attaching after events the buffer no longer has starts with a gap notice", async () => {
    const { app, s } = start({ eventBuffer: 10 });
    const runtime = await app.state.runtimes.get("t1", project);
    app.state.manager.start(burst(15), runtime.session, "x");
    await app.state.manager.wait("t1");
    const events = await readSse(await s.fetch("/sessions/t1/events?after=-1"));
    expect(events[0]).toEqual({
      event: "notice",
      level: "warn",
      text: "events 0–5 of this run are no longer in the server's replay buffer",
    });
    expect(events.slice(1).map((e) => e.index)).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    const later = await readSse(await s.fetch("/sessions/t1/events?after=5"));
    expect(later[0]?.index).toBe(6);
  });
});
