/**
 * Фоновые запуски, `/events`, `/agents`, подписчики и обработчик конца запуска (порт
 * `PY/tests/test_server_background.py` и `PY/tests/test_server_fixes.py`), плюс поведение
 * потоков, которое требует протокол: отключение клиента, повтор после `index`, ping.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeProvider, Session, toAbsPath } from "@luna/core";
import { parseEvent } from "@luna/protocol";
import type { LunaApp } from "../src/server/app.ts";
import type { SessionRuntime } from "../src/server/runtime.ts";
import { beforeTurn } from "../src/turn/engine.ts";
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
  until,
} from "./support/server.ts";

let tmp: string;
let env: Env;
let project: string;
let served: Served | null = null;

beforeEach(() => {
  ({ tmp, env } = makeEnv("фон-"));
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

const yolo = () => writeFileSync(join(project, ".luna.toml"), "[agent]\nyolo = true\n");

const write = () => [
  FakeProvider.call("write_file", { file_path: "a.txt", content: "x" }, "c1"),
  FakeProvider.text("done"),
];

const createSession = async (s: Served): Promise<string> => {
  const resp = await s.fetch("/sessions", { method: "POST", json: { workdir: project } });
  return ((await resp.json()) as { id: string }).id;
};

const history = async (s: Served, sid: string) => {
  const resp = await s.fetch(`/sessions/${sid}/messages?workdir=${encodeURIComponent(project)}`);
  return ((await resp.json()) as { messages: Record<string, unknown>[] }).messages;
};

const listed = async (s: Served) => {
  const resp = await s.fetch(`/sessions?workdir=${encodeURIComponent(project)}`);
  return ((await resp.json()) as { sessions: Record<string, unknown>[] }).sessions;
};

const callIdOf = (event: Record<string, unknown> | undefined): string =>
  (event?.value as { action_requests: Array<{ call_id: string }> } | undefined)?.action_requests[0]
    ?.call_id as string;

/** Слушатели вне хода runtime (Python `runtime._listeners`). */
const outOfTurnListeners = (runtime: SessionRuntime | null): unknown[] =>
  (runtime as unknown as { listeners: unknown[] }).listeners;

/** Ни одного подписчика у сессии: ни у менеджера, ни у runtime, ни в `followers`. */
const noListeners = (app: LunaApp, sid: string) =>
  !app.state.manager.hasListeners(sid) &&
  app.state.followers.size === 0 &&
  outOfTurnListeners(app.state.runtimes.peek(sid)).length === 0;

describe("background (PY tests/test_server_background.py)", () => {
  test("a turn streams and the approval is a JSON call", async () => {
    const { s } = start({ default: write() });
    const sid = await createSession(s);
    const { events } = await send(s, sid, project, "write", { decide: { type: "approve" } });
    expect(events.at(-1)?.event).toBe("turn_done");
    expect(readFileSync(join(project, "a.txt"), "utf8")).toBe("x");
    const rows = await history(s, sid);
    expect(rows.map((h) => h.role)).toEqual(["user", "tool", "assistant"]);
    expect(rows[1]?.name).toBe("write_file");
  });

  test("a background session survives a client disconnect", async () => {
    yolo();
    mkdirSync(join(project, ".luna"), { recursive: true });
    writeFileSync(
      join(project, ".luna", "permissions.toml"),
      '[permissions]\nallow = ["execute:sleep 0.3"]\n',
    );
    const { app, s } = start({
      default: [
        FakeProvider.call("execute", { command: "sleep 0.3" }, "c1"),
        FakeProvider.text("finished"),
      ],
    });
    const sid = await createSession(s);
    const controller = new AbortController();
    const resp = await s.fetch(`/sessions/${sid}/messages`, {
      method: "POST",
      json: { workdir: project, content: "go" },
      signal: controller.signal,
    });
    await readSse(resp, (e) => e.event === "tool_started"); // TUI закрыли посреди хода
    controller.abort();
    await until(() => !app.state.manager.hasListeners(sid)); // отключение только отписало
    const info = await app.state.manager.wait(sid);
    expect(info.status).toBe("done");
    await settle(app);
    const rows = await history(s, sid);
    // законченный транскрипт, затем уведомление о конце, которого вживую никто не видел
    expect(rows.at(-2)).toEqual({
      role: "assistant",
      content: "finished",
      author: { ref: { scope: "builtin", id: "main" }, name: "Основной" },
    });
    expect(rows.at(-1)).toEqual({
      role: "notice",
      level: "ok",
      text: "фоновая сессия «go» завершена",
    });
    const agents = (await (await s.fetch("/agents")).json()) as {
      runs: Record<string, unknown>[];
    };
    expect(agents.runs[0]?.session_id).toBe(sid);
    expect(agents.runs[0]?.status).toBe("done");
  });

  test("a watched run logs no completion notice", async () => {
    const { app, s } = start();
    const sid = await createSession(s);
    const { events } = await send(s, sid, project, "hi");
    await settle(app);
    expect(events.at(-1)?.event).toBe("turn_done");
    expect((await history(s, sid)).map((h) => h.role)).toEqual(["user", "assistant"]);
  });

  test("the background endpoint, attach and cancel", async () => {
    yolo();
    mkdirSync(join(project, ".luna"), { recursive: true });
    writeFileSync(
      join(project, ".luna", "permissions.toml"),
      '[permissions]\nallow = ["execute:sleep 30"]\n',
    );
    const { app, s } = start({
      default: [FakeProvider.call("execute", { command: "sleep 30" }, "c1")],
    });
    const sid = await createSession(s);
    const resp = await s.fetch(`/sessions/${sid}/background`, {
      method: "POST",
      json: { workdir: project, content: "long" },
    });
    const info = (await resp.json()) as Record<string, unknown>;
    expect(["queued", "running"]).toContain(info.status as string);
    expect(Object.keys(info).sort()).toEqual([
      "cost",
      "error",
      "finished",
      "label",
      "origin",
      "session_id",
      "started",
      "status",
      "text",
    ]);
    expect(info.origin).toBe("background");
    const busy = await s.fetch(`/sessions/${sid}/messages`, {
      method: "POST",
      json: { workdir: project, content: "again" },
    });
    expect(busy.status).toBe(409);
    await until(() => app.state.manager.events(sid).some((e) => e.event === "tool_started"));
    let rows = await listed(s);
    expect([rows[0]?.running, rows[0]?.background]).toEqual([true, true]);
    const cancel = await s.fetch(`/sessions/${sid}/cancel`, { method: "POST" });
    expect(await cancel.json()).toEqual({ cancelled: true });
    const events = await readSse(await s.fetch(`/sessions/${sid}/events?after=-1`));
    expect(events[0]?.event).toBe("turn_started");
    expect(events.at(-1)?.event).toBe("cancelled");
    await app.state.manager.wait(sid);
    rows = await listed(s);
    expect([rows[0]?.id, rows[0]?.running]).toEqual([sid, false]);
  });

  test("events resume after an index", async () => {
    const { s } = start({ default: [FakeProvider.text("one"), FakeProvider.text("two")] });
    const sid = await createSession(s);
    const { events: first } = await send(s, sid, project, "hi");
    const replay = await readSse(await s.fetch(`/sessions/${sid}/events?after=1`));
    expect(first.map((e) => e.index)).toEqual(first.map((_, k) => k));
    expect(replay).toEqual(first.slice(2));
  });

  test("after must be an integer", async () => {
    const { s } = start();
    const resp = await s.fetch("/sessions/x/events?after=abc");
    expect(resp.status).toBe(400);
    expect(await resp.json()).toEqual({ error: "after must be an integer" });
  });

  test("delete a session", async () => {
    const { s } = start();
    const sid = await createSession(s);
    const resp = await s.fetch(`/sessions/${sid}`, { method: "DELETE" });
    expect(await resp.json()).toEqual({ deleted: true });
    expect(await listed(s)).toEqual([]);
  });

  test("sessions skip children and empty sessions", async () => {
    const { app, s } = start();
    const empty = await createSession(s);
    const sid = await createSession(s);
    await send(s, sid, project, "hi");
    const child = app.state.log.create(toAbsPath(project), {
      parentId: sid,
      meta: { kind: "subagent" },
    });
    app.state.log.append(child, "user", { message: { role: "user", content: [] } });
    const rows = await listed(s);
    expect(rows.map((r) => r.id)).toEqual([sid]);
    expect(empty).not.toBe(sid);
    expect(Object.keys(rows[0] ?? {}).sort()).toEqual([
      "background",
      "created",
      "group",
      "id",
      "relative_time",
      "running",
      "status",
      "title",
      "updated",
    ]);
  });

  test("out-of-turn events reach an open stream and a late attach", async () => {
    const { app, s } = start();
    const sid = await createSession(s);
    const runtime = await app.state.runtimes.get(sid, project);
    const child = app.state.log.create(toAbsPath(project), { parentId: sid });
    const childSession = Session.open(app.state.log, child);
    runtime.session.adopt(childSession);
    const decided = childSession.expectDecision("c9");
    runtime.session.notify({
      event: "approval_needed",
      value: {
        action_requests: [
          {
            call_id: `${child}:c9`,
            name: "execute",
            args: { command: "ls" },
            args_preview: "ls",
            suggested_rule: "execute:ls *",
          },
        ],
      },
    });
    const late = await readSse(await s.fetch(`/sessions/${sid}/events`));
    expect(late.map((e) => e.event)).toEqual(["approval_needed"]);
    expect(callIdOf(late[0])).toBe(`${child}:c9`);
    const ok = await s.fetch(`/sessions/${sid}/approve`, {
      method: "POST",
      json: { call_id: `${child}:c9`, decision: { type: "approve" } },
    });
    expect(await ok.json()).toEqual({ ok: true });
    expect((await decided).type).toBe("approve");
    expect(runtime.pendingOutOfTurn()).toEqual([]);
    const seen: unknown[] = [];
    const unlisten = runtime.listen((e) => seen.push(e));
    runtime.session.notify({
      event: "background_done",
      handle: "bg-1",
      ok: true,
      summary: "all good",
    });
    unlisten();
    expect(seen).toEqual([
      { event: "background_done", handle: "bg-1", ok: true, summary: "all good" },
    ]);
  });

  test("approve of an unknown call is 404, a bad decision 400", async () => {
    const { app, s } = start();
    const sid = await createSession(s);
    const approve = (body: unknown) =>
      s.fetch(`/sessions/${sid}/approve`, { method: "POST", json: body });
    const missing = await approve({ call_id: "x", decision: { type: "approve" } });
    await app.state.runtimes.get(sid, project);
    const unknown = await approve({ call_id: "x", decision: { type: "approve" } });
    const bad = await approve({ call_id: "x", decision: {} });
    const noCall = await approve({ decision: { type: "approve" } });
    expect([missing.status, unknown.status, bad.status, noCall.status]).toEqual([
      404, 404, 400, 400,
    ]);
    expect(await missing.json()).toEqual({ error: "no running turn" });
    expect(await unknown.json()).toEqual({ error: "no approval is pending for call 'x'" });
    expect(await noCall.json()).toEqual({ error: "bad decision: 'call_id'" });
  });

  // test_health_reports_the_protocol — уже в server-app.test.ts.
  // test_the_reference_client_speaks_to_the_real_server — LunaClient (задача 7) и команды (4b).
});

describe("fixes (PY tests/test_server_fixes.py)", () => {
  test("a message client gone before the first event leaves no listener", async () => {
    const { app, s } = start({ default: write() });
    const controller = new AbortController();
    const resp = await s.fetch("/sessions/t1/messages", {
      method: "POST",
      json: { workdir: project, content: "write" },
      signal: controller.signal,
    });
    expect(resp.status).toBe(200);
    controller.abort();
    await until(() => noListeners(app, "t1"));
  });

  test("an events client gone before the first event leaves no listener", async () => {
    const { app, s } = start({ default: write() });
    const { events } = await send(s, "t1", project, "write");
    expect(events.at(-1)?.event).toBe("approval_needed");
    await until(() => noListeners(app, "t1"));
    const controller = new AbortController();
    await s.fetch("/sessions/t1/events", { signal: controller.signal });
    controller.abort();
    await until(() => noListeners(app, "t1"));
    expect(app.state.runtimes.running("t1")).toBe(true); // ход ждёт решения дальше
  });

  test("a failing start leaves no listener", async () => {
    const { app, s } = start();
    app.state.runtimes.get = async () => {
      throw new Error("database is locked");
    };
    const original = console.error;
    console.error = () => {};
    try {
      const resp = await s.fetch("/sessions/t1/messages", {
        method: "POST",
        json: { workdir: project, content: "x" },
      });
      expect(resp.status).toBe(500);
    } finally {
      console.error = original;
    }
    expect(app.state.manager.hasListeners("t1")).toBe(false);
    expect(app.state.followers.size).toBe(0);
  });

  /** Ход на паузе и функция, которая заканчивает его между снимком и первым шагом потока. */
  const paused = async (app: LunaApp, s: Served) => {
    const { events } = await send(s, "t1", project, "write");
    const callId = callIdOf(events.at(-1));
    const runtime = app.state.runtimes.peek("t1") as SessionRuntime;
    const finishNow = async () => {
      runtime.session.decide(callId, { type: "approve" });
      await app.state.manager.wait("t1");
    };
    return { events, finishNow };
  };

  const eventsDuringHandshake = async (
    app: LunaApp,
    query: string,
    finishNow: () => Promise<void>,
  ) => {
    // запрос в само приложение: обработчик сделал снимок, поток ещё не читали
    const resp = await app.request(`/sessions/t1/events${query}`, {
      headers: { authorization: "Bearer t" },
    });
    await finishNow();
    return readSse(resp);
  };

  test("events never invent a cancel when the turn ends during the handshake", async () => {
    const { app, s } = start({ default: write() });
    const { finishNow } = await paused(app, s);
    const events = await eventsDuringHandshake(app, "", finishNow);
    const names = events.map((e) => e.event);
    expect(names.at(-1)).toBe("turn_done");
    expect(names).not.toContain("cancelled");
  });

  test("events after the last index still get the tail", async () => {
    const { app, s } = start({ default: write() });
    const { events: first, finishNow } = await paused(app, s);
    const events = await eventsDuringHandshake(app, `?after=${first.at(-1)?.index}`, finishNow);
    expect(events.at(-1)?.event).toBe("turn_done");
  });

  test("out-of-turn events during the start reach the message stream", async () => {
    let app: LunaApp | null = null;
    ({ app } = start({
      turnDeps: {
        beforeTurn: async (state) => {
          await beforeTurn(state);
          app?.state.runtimes.peek("t1")?.session.notify({
            event: "notice",
            level: "info",
            text: "from a background task",
          });
        },
      },
    }));
    const { events } = await send(served as Served, "t1", project, "hi");
    expect(events).toContainEqual({
      event: "notice",
      level: "info",
      text: "from a background task",
    });
  });

  test("a finishing runtime is not evicted", async () => {
    const app = makeApp(env, {});
    served = serve(app);
    const { RuntimeRegistry } = await import("../src/server/runtime.ts");
    const reg = new RuntimeRegistry(
      async () =>
        ({
          agent: null as never,
          live: {
            mcpAdded: async () => ({ tools: [], skipped: [] }),
            mcpRemoved: async () => {},
            skillsChanged: () => {},
          },
          close: async () => {},
        }) as never,
      {
        log: app.state.log,
        manager: app.state.manager,
        env,
        capacity: 1,
      },
    );
    try {
      const first = await reg.get("t1", project);
      reg.finishing.add("t1");
      await reg.get("t2", project);
      expect(reg.peek("t1")).toBe(first);
    } finally {
      await reg.aclose();
    }
  });

  test("on_done marks the runtime finishing until afterTurn ran (afterTurn fires)", async () => {
    const { app, s } = start();
    const seen: boolean[] = [];
    const runtime = await app.state.runtimes.get("t1", project);
    const real = runtime.afterTurn.bind(runtime);
    runtime.afterTurn = async () => {
      seen.push(app.state.runtimes.finishing.has("t1"));
      await real();
    };
    await send(s, "t1", project, "hi");
    await settle(app);
    expect(seen).toEqual([true]);
    expect(app.state.runtimes.finishing.size).toBe(0);
  });

  test("a failing afterTurn never crashes the server", async () => {
    const { app, s } = start({ default: [FakeProvider.text("ok"), FakeProvider.text("ok")] });
    const runtime = await app.state.runtimes.get("t1", project);
    runtime.afterTurn = async () => {
      throw new Error("boom");
    };
    const original = console.error;
    const logged: string[] = [];
    console.error = (text: string) => logged.push(text);
    let again: string | undefined;
    try {
      await send(s, "t1", project, "hi");
      await settle(app);
      expect(app.state.runtimes.finishing.size).toBe(0);
      again = String((await send(s, "t1", project, "again")).events.at(-1)?.event);
      await settle(app);
    } finally {
      console.error = original;
    }
    expect(logged).toEqual(["after_turn failed for t1: Error", "after_turn failed for t1: Error"]);
    expect(again).toBe("turn_done");
  });

  test("no runtime can be created while a session is deleted", async () => {
    const { app, s } = start();
    const sid = await createSession(s);
    const runtime = await app.state.runtimes.get(sid, project);
    const gate = Promise.withResolvers<void>();
    const real = runtime.aclose.bind(runtime);
    runtime.aclose = async () => {
      await gate.promise;
      await real();
    };
    const deleting = s.fetch(`/sessions/${sid}`, { method: "DELETE" });
    await until(() => app.state.runtimes.deleting.has(sid));
    const resp = await s.fetch(`/sessions/${sid}/messages`, {
      method: "POST",
      json: { workdir: project, content: "hi" },
    });
    gate.resolve();
    expect(await (await deleting).json()).toEqual({ deleted: true });
    expect(resp.status).toBe(409);
    expect(await resp.json()).toEqual({ error: "session_busy" });
    expect(app.state.log.info(sid)).toBeNull();
  });

  test("a session with live background tasks is not deleted", async () => {
    const { app, s } = start();
    const sid = await createSession(s);
    const runtime = await app.state.runtimes.get(sid, project);
    runtime.background.start(
      "long",
      (signal) => new Promise((resolve) => signal.addEventListener("abort", resolve)),
      { session: runtime.session },
    );
    const resp = await s.fetch(`/sessions/${sid}`, { method: "DELETE" });
    expect(resp.status).toBe(409);
    expect(await resp.json()).toEqual({ error: "session_busy" });
  });
});

describe("stream guarantees (protocol, review carry-forwards)", () => {
  test("a second decision for one call is 404 and the turn survives", async () => {
    const { app, s } = start({ default: [...write(), FakeProvider.text("ok")] });
    const { events } = await send(s, "t1", project, "write");
    const callId = callIdOf(events.at(-1));
    const approve = () =>
      s.fetch("/sessions/t1/approve", {
        method: "POST",
        json: { call_id: callId, decision: { type: "approve" } },
      });
    expect(await (await approve()).json()).toEqual({ ok: true });
    const twice = await approve();
    expect(twice.status).toBe(404);
    await app.state.manager.wait("t1");
    expect(app.state.manager.get("t1")?.status).toBe("done");
    const after = await approve();
    expect(after.status).toBe(404);
    expect(await after.json()).toEqual({ error: `no approval is pending for call '${callId}'` });
  });

  test("a decision after cancel is 404, never 500", async () => {
    const { app, s } = start({ default: write() });
    const { events } = await send(s, "t1", project, "write");
    const callId = callIdOf(events.at(-1));
    await s.fetch("/sessions/t1/cancel", { method: "POST" });
    await app.state.manager.wait("t1");
    const resp = await s.fetch("/sessions/t1/approve", {
      method: "POST",
      json: { call_id: callId, decision: { type: "approve" } },
    });
    expect(resp.status).toBe(404);
    expect(app.state.manager.get("t1")?.status).toBe("cancelled");
  });

  test("a queued run cancelled before it starts closes an attached stream", async () => {
    yolo();
    const { app, s } = start({
      default: [FakeProvider.call("execute", { command: "sleep 30" }, "c1")],
    });
    const ids = ["q1", "q2", "q3", "q4", "q5"];
    for (const sid of ids) {
      const resp = await s.fetch(`/sessions/${sid}/background`, {
        method: "POST",
        json: { workdir: project, content: "long" },
      });
      expect(resp.status).toBe(200);
    }
    // четыре слота заняты: пятый запуск ждёт в очереди и ничего не публикует
    expect(app.state.manager.get("q5")?.status).toBe("queued");
    const attached = s.fetch("/sessions/q5/events").then(readSse);
    await until(() => app.state.manager.hasListeners("q5"));
    expect(app.state.manager.cancel("q5")).toBe(true);
    expect(await attached).toEqual([{ event: "cancelled" }]);
    for (const sid of ids) app.state.manager.cancel(sid);
  });

  test("a dropped client resumes with /events?after=N: each event once, in order, then live", async () => {
    const { app, s } = start({ default: [...write(), FakeProvider.text("ok")] });
    const { events: first } = await send(s, "t1", project, "write");
    const pausedAt = first.at(-1) as Record<string, unknown>;
    expect(pausedAt.event).toBe("approval_needed");
    await until(() => !app.state.manager.hasListeners("t1"));
    expect(app.state.runtimes.running("t1")).toBe(true); // последний слушатель ушёл — ход жив
    const resume = 0;
    const attached = s.fetch(`/sessions/t1/events?after=${resume}`).then(readSse);
    await until(() => app.state.manager.hasListeners("t1"));
    await s.fetch("/sessions/t1/approve", {
      method: "POST",
      json: { call_id: callIdOf(pausedAt), decision: { type: "approve" } },
    });
    const rest = await attached;
    const indexes = rest.map((e) => e.index as number);
    expect(indexes[0]).toBe(resume + 1);
    expect(indexes).toEqual(indexes.map((_, k) => resume + 1 + k)); // по порядку, без повторов
    expect(rest.slice(0, first.length - 1)).toEqual(first.slice(1));
    expect(rest.at(-1)?.event).toBe("turn_done");
  });

  test("every streamed event validates against the protocol schema", async () => {
    const { s } = start({ default: write() });
    const { events } = await send(s, "t1", project, "write", { decide: { type: "approve" } });
    expect(events.length).toBeGreaterThan(3);
    for (const event of events) {
      const { index: _index, ...wire } = event;
      expect(parseEvent(wire)).not.toBeNull();
    }
  });

  test("keep-alive pings are SSE comments that clients ignore", async () => {
    const { app, s } = start({ default: write(), turnDeps: { pingMs: 20 } });
    const { events } = await send(s, "t1", project, "write");
    const callId = callIdOf(events.at(-1));
    const resp = await s.fetch(`/sessions/t1/events?after=${events.at(-1)?.index}`);
    const reader = resp.body?.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    while (!text.includes(": ping - ")) text += (await reader?.read())?.value ?? "";
    await s.fetch("/sessions/t1/approve", {
      method: "POST",
      json: { call_id: callId, decision: { type: "approve" } },
    });
    for (;;) {
      const chunk = await reader?.read();
      if (chunk === undefined || chunk.done) break;
      text += chunk.value;
    }
    expect(text).toMatch(/^: ping - \d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{6}\+00:00$/m);
    const data = text.split("\n").filter((l) => l.startsWith("data:"));
    expect(JSON.parse(data.at(-1)?.slice(5) ?? "{}").event).toBe("turn_done");
    await app.state.manager.wait("t1");
  });
});
