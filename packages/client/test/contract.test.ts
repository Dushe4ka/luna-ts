/**
 * Контракт протокола v1: `@luna/client` против настоящего TS-сервера в процессе (приёмка фазы
 * 4a). Сценарии — из `PY/tests/test_server_background.py` (включая
 * `test_the_reference_client_speaks_to_the_real_server`), `test_server_turn_flow.py`,
 * `test_server_approvals.py` и `PY/packages/luna-core/tests/test_client.py`.
 *
 * Ход держит `HeldProvider` (без задержек по времени); `until` только ждёт условия, которое
 * сервер выставляет сам (отписка после разрыва, подписка нового потока).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeProvider, ProjectIndex, Rules, Session, toAbsPath } from "@luna/core";
import { parseEvent } from "@luna/protocol";
import { bypassProxyForLocal } from "../../../apps/luna/src/noproxy.ts";
import { makeTrustCheck } from "../../../apps/luna/src/server/trust.ts";
import { dbPath } from "../../../apps/luna/src/store.ts";
import { type IndexedTurnEvent, type LunaClient, ServerError } from "../src/index.ts";
import {
  type Contract,
  cleanup,
  type Env,
  HeldProvider,
  makeEnv,
  settle,
  startServer,
  until,
} from "./support/contract.ts";

const mainAuthor = { ref: { scope: "builtin", id: "main" }, name: "Основной" };
// `fetch` Bun отправил бы запросы на 127.0.0.1 через `HTTP_PROXY` (вместе с токеном).
const savedNoProxy = { NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy };
beforeAll(() => bypassProxyForLocal(process.env));
afterAll(() => {
  for (const [name, value] of Object.entries(savedNoProxy)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

let tmp: string;
let env: Env;
let project: string;
let running: Contract | null = null;

beforeEach(() => {
  ({ tmp, env } = makeEnv("контракт-"));
  project = join(tmp, "проект");
  mkdirSync(project);
});
afterEach(async () => {
  try {
    await running?.close();
  } finally {
    running = null;
    cleanup(tmp);
  }
});

type Options = Parameters<typeof startServer>[1];

const start = (opts: Options = {}): Contract => {
  running = startServer(env, opts);
  return running;
};

/** Сервер, где ход каждой сессии держит `HeldProvider` (после `after` событий модели). */
const startHeld = (opts: Options = {}, after = 0) => {
  const held = new Map<string, HeldProvider>();
  const contract = start({
    ...opts,
    wrap: (provider, sid) => {
      const made = new HeldProvider(provider, after);
      held.set(sid, made);
      return made;
    },
  });
  const heldOf = async (sid: string): Promise<HeldProvider> => {
    await until(() => held.has(sid));
    return held.get(sid) as HeldProvider;
  };
  return { ...contract, heldOf };
};

const write = (content = "x", callId = "c1") =>
  FakeProvider.call("write_file", { file_path: "a.txt", content }, callId);

const readA = () => readFileSync(join(project, "a.txt"), "utf8");

const callIdOf = (event: IndexedTurnEvent): string => {
  if (event.event !== "approval_needed") throw new Error(`not an approval: ${event.event}`);
  return event.value.action_requests[0]?.call_id as string;
};

/** Все события потока; на `approval_needed` — `onApproval` (поток идёт дальше). */
async function collect(
  stream: AsyncIterable<IndexedTurnEvent>,
  onApproval?: (event: IndexedTurnEvent) => Promise<void>,
): Promise<IndexedTurnEvent[]> {
  const events: IndexedTurnEvent[] = [];
  for await (const event of stream) {
    events.push(event);
    if (event.event === "approval_needed" && onApproval) await onApproval(event);
  }
  return events;
}

/** Промис, который должен отвергнуться `ServerError`; возвращает её. */
async function serverError(work: Promise<unknown>): Promise<ServerError> {
  try {
    await work;
  } catch (err) {
    if (err instanceof ServerError) return err;
    throw err;
  }
  throw new Error("expected a ServerError");
}

const indexes = (events: readonly IndexedTurnEvent[]) => events.map((e) => e.index);
const range = (n: number) => Array.from({ length: n }, (_, k) => k);

describe("reference client (PY test_the_reference_client_speaks_to_the_real_server)", () => {
  test("LunaClient speaks protocol v1 to the real server end to end", async () => {
    const { client } = start({ default: [write(), FakeProvider.text("done")] });
    expect((await client.health()).protocol).toBe(1);
    const sid = await client.createSession(project);
    const events = await collect(client.send(sid, "write", { workdir: project }), (e) =>
      client.decide(sid, callIdOf(e), { type: "approve" }),
    );
    for (const { index: _index, ...wire } of events) expect(parseEvent(wire)).not.toBeNull();
    expect(events.at(-1)?.event).toBe("turn_done");
    expect((await client.listSessions(project)).map((s) => s.id)).toEqual([sid]);
    expect((await client.history(sid, project)).map((h) => h.role)).toEqual([
      "user",
      "tool",
      "assistant",
    ]);
    const state = await client.state(sid, project);
    expect(state.undo_depth).toBe(1);
    expect(state.running).toBe(false);
    // slash-команды: пользовательская команда проекта становится промптом
    const commands = join(project, ".luna", "commands");
    mkdirSync(commands, { recursive: true });
    writeFileSync(join(commands, "hello.md"), "---\ndescription: greet\n---\nhello $ARGUMENTS\n");
    expect(await client.runCommand(sid, "/hello world", project)).toEqual({
      text: "",
      notices: [],
      choice: null,
      confirm: null,
      prompt: "hello world",
      effects: {},
    });
    expect((await client.runCommand(sid, "/nope", project)).notices).toEqual([
      { level: "error", text: "неизвестная команда /nope — /help" },
    ]);
    // PY test_server_background reference client: `/plan on` and /plan in the list
    expect((await client.runCommand(sid, "/plan on", project)).effects).toEqual({ plan: true });
    expect((await client.state(sid, project)).plan).toBe(true);
    const listed = await client.commands(project);
    expect(listed).toContainEqual({ name: "/hello", help: "greet", kind: "prompt" });
    expect(listed).toContainEqual({
      name: "/plan",
      help: "toggle plan mode (blocks writes/execute)",
      kind: "mutate",
    });
    expect(listed.some((c) => c.name === "/help")).toBe(true);
    const agents = (await client.agents()).runs as Array<Record<string, unknown>>;
    expect(agents[0]?.session_id).toBe(sid);
    expect(await collect(client.attach(sid))).toEqual(events);
    expect(await client.cancel(sid)).toBe(false);
    await client.deleteSession(sid);
    expect(await client.listSessions(project)).toEqual([]);
  });
});

describe("renameSession", () => {
  test("название переживает первый ход и перезапуск, удаление не оставляет чат", async () => {
    const first = start({ default: [FakeProvider.text("готово")] });
    const id = await first.client.createSession(project);
    await first.client.renameSession(id, "  Моя задача 🌙  ");
    await collect(first.client.send(id, "первое сообщение", { workdir: project }));
    const before = await first.client.listSessions(project);
    expect(before[0]?.title).toBe("Моя задача 🌙");
    const titles: string[] = [];
    const unsubscribe = first.app.state.status.subscribe((event) => {
      if (event.event === "session_status" && event.session.id === id) {
        titles.push(event.session.title);
      }
    });
    await first.client.renameSession(id, "Обновлено");
    unsubscribe();
    expect(titles).toContain("Обновлено");
    await first.close();
    running = null;

    const { client } = start();
    expect((await client.listSessions(project))[0]).toMatchObject({
      id,
      updated: before[0]?.updated,
      title: "Обновлено",
    });
    expect(await client.deleteSession(id)).toEqual({ deleted: true });
    expect(await client.listSessions(project)).toEqual([]);
    expect((await serverError(client.renameSession(id, "Снова"))).status).toBe(404);
    expect(await client.deleteSession(id)).toEqual({ deleted: false });
  });

  test("неверное название и отзыв доверия не меняют запись", async () => {
    let trusted = true;
    const { client, app } = start({ trustCheck: () => trusted });
    const id = await client.createSession(project);
    const title = "🌙".repeat(120);
    await client.renameSession(id, title);
    for (const bad of ["   ", "a\nb", "a\0b", `${title}x`]) {
      expect((await serverError(client.renameSession(id, bad))).status).toBe(400);
    }
    trusted = false;
    expect((await serverError(client.renameSession(id, "Другой"))).status).toBe(403);
    expect((await serverError(client.deleteSession(id))).status).toBe(403);
    expect(app.state.log.info(id)?.title).toBe(title);
  });
});

describe("1. a whole turn", () => {
  test("events run from turn_started to turn_done, numbered, then history", async () => {
    const { client } = start({ default: [FakeProvider.text("привет")] });
    const sid = await client.createSession(project);
    const events = await collect(client.send(sid, "hi", { workdir: project }));
    expect(events[0]?.event).toBe("turn_started");
    expect(events.at(-1)?.event).toBe("turn_done");
    expect(events.filter((e) => e.event === "turn_done")).toHaveLength(1);
    const text = events.map((e) => (e.event === "text_delta" ? e.text : "")).join("");
    expect(text).toBe("привет");
    expect(indexes(events)).toEqual(range(events.length));
    expect(await client.history(sid, project)).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "привет", author: mainAuthor },
    ]);
  });
});

describe("2. cancel mid-turn", () => {
  test("the stream ends with cancelled; history keeps the cancelled turn", async () => {
    const { app, client, heldOf } = startHeld({
      default: [FakeProvider.text("never"), FakeProvider.text("после")],
    });
    const sid = await client.createSession(project);
    let cancelled: boolean | null = null;
    const events: IndexedTurnEvent[] = [];
    for await (const event of client.send(sid, "долгий", { workdir: project })) {
      events.push(event);
      if (event.event === "turn_started") {
        await (await heldOf(sid)).reached;
        cancelled = await client.cancel(sid);
      }
    }
    expect(cancelled).toBe(true);
    expect(events[0]?.event).toBe("turn_started");
    expect(events.at(-1)?.event).toBe("cancelled");
    expect(events.some((e) => e.event === "turn_done")).toBe(false);
    expect((await app.state.manager.wait(sid)).status).toBe("cancelled");
    await settle(app);
    expect(await client.history(sid, project)).toEqual([
      { role: "user", content: "долгий" },
      { role: "notice", level: "dim", text: "прервано" },
    ]);
    expect(await client.cancel(sid)).toBe(false);
    // сессия не застряла: следующий ход идёт
    const next = await collect(client.send(sid, "ещё", { workdir: project }));
    expect(next.at(-1)?.event).toBe("turn_done");
    expect((await client.state(sid, project)).running).toBe(false);
  });
});

describe("3. approvals (PY test_server_approvals.py)", () => {
  test("approve runs the call as proposed", async () => {
    const { client } = start({ default: [write(), FakeProvider.text("done")] });
    const sid = await client.createSession(project);
    const events = await collect(client.send(sid, "write", { workdir: project }), (e) =>
      client.decide(sid, callIdOf(e), { type: "approve" }),
    );
    expect(events.filter((e) => e.event === "approval_needed")).toHaveLength(1);
    expect(events.at(-1)?.event).toBe("turn_done");
    expect(readA()).toBe("x");
  });

  test("edit runs the call with the edited arguments", async () => {
    const { client } = start({ default: [write("proposed"), FakeProvider.text("done")] });
    const sid = await client.createSession(project);
    const events = await collect(client.send(sid, "write", { workdir: project }), (e) =>
      client.decide(sid, callIdOf(e), {
        type: "edit",
        args: { file_path: "a.txt", content: "edited" },
      }),
    );
    expect(events.at(-1)?.event).toBe("turn_done");
    expect(readA()).toBe("edited");
  });

  test("reject with a message reaches the model; nothing runs", async () => {
    const providers = new Map<string, FakeProvider>();
    const { client } = start({ providers, default: [write(), FakeProvider.text("ok, left it")] });
    const sid = await client.createSession(project);
    const events = await collect(client.send(sid, "write", { workdir: project }), (e) =>
      client.decide(sid, callIdOf(e), { type: "reject", message: "not now" }),
    );
    expect(events.at(-1)?.event).toBe("turn_done");
    expect(existsSync(join(project, "a.txt"))).toBe(false);
    const last = providers.get(sid)?.requests.at(-1)?.messages.at(-1);
    const result = last?.content.find((b) => b.type === "tool_result");
    expect(JSON.stringify(result)).toContain("not now");
  });

  test("approve with always persists the rule; the next identical call is not asked", async () => {
    const { client } = start({
      default: [
        write("one"),
        FakeProvider.text("done"),
        write("two", "c2"),
        FakeProvider.text("ok"),
      ],
    });
    const sid = await client.createSession(project);
    const first = await collect(client.send(sid, "write", { workdir: project }), (e) =>
      client.decide(sid, callIdOf(e), { type: "approve", always: "write_file:a.txt" }),
    );
    expect(first.some((e) => e.event === "approval_needed")).toBe(true);
    expect(first.at(-1)?.event).toBe("turn_done");
    const rules = Rules.load([join(project, ".luna", "permissions.toml")]);
    expect(rules.allow).toContain("write_file:a.txt");
    const second = await collect(client.send(sid, "again", { workdir: project }));
    expect(second.some((e) => e.event === "approval_needed")).toBe(false);
    expect(second.at(-1)?.event).toBe("turn_done");
    expect(readA()).toBe("two");
  });

  test("a second decision on the same call is a 404; the turn still finishes", async () => {
    const { client } = start({ default: [write(), FakeProvider.text("done")] });
    const sid = await client.createSession(project);
    const errors: ServerError[] = [];
    const events = await collect(client.send(sid, "write", { workdir: project }), async (e) => {
      await client.decide(sid, callIdOf(e), { type: "approve" });
      errors.push(await serverError(client.decide(sid, callIdOf(e), { type: "reject" })));
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]?.status).toBe(404);
    expect(errors[0]?.code).toBeUndefined(); // текстовая ошибка, не машинный код
    expect(errors[0]?.message).toBe("HTTP 404: no approval is pending for call 'c1'");
    expect(events.at(-1)?.event).toBe("turn_done");
    expect(readA()).toBe("x");
  });

  test("a malformed decision is a 400 with code-less message", async () => {
    const { client } = start({ default: [write(), FakeProvider.text("done")] });
    const sid = await client.createSession(project);
    const errors: ServerError[] = [];
    const events = await collect(client.send(sid, "write", { workdir: project }), async (e) => {
      const bad = { type: "maybe" } as unknown as Parameters<LunaClient["decide"]>[2];
      errors.push(await serverError(client.decide(sid, callIdOf(e), bad)));
      await client.decide(sid, callIdOf(e), { type: "approve" });
    });
    expect(errors[0]?.status).toBe(400);
    expect(errors[0]?.code).toBeUndefined();
    expect(events.at(-1)?.event).toBe("turn_done");
  });
});

describe("4. reconnect to a live turn", () => {
  const script = () => [
    [
      { type: "text_delta" as const, text: "раз" },
      { type: "text_delta" as const, text: "два" },
      { type: "stop" as const, reason: "end" as const },
    ],
  ];

  test("attach(after = last index) reads the rest without gaps or duplicates", async () => {
    const { app, client, heldOf } = startHeld({ default: script() }, 1);
    const sid = await client.createSession(project);
    const controller = new AbortController();
    const seen: IndexedTurnEvent[] = [];
    for await (const event of client.send(sid, "go", {
      workdir: project,
      signal: controller.signal,
    })) {
      seen.push(event);
      if (event.event === "text_delta") {
        controller.abort(); // клиент рвёт поток посреди хода
        break;
      }
    }
    const held = await heldOf(sid);
    await held.reached;
    // разрыв только отписал клиента: ход жив и держится
    await until(() => !app.state.manager.hasListeners(sid));
    expect(app.state.manager.get(sid)?.status).toBe("running");
    const last = seen.at(-1)?.index as number;
    const rest = client.attach(sid, { after: last })[Symbol.asyncIterator]();
    const first = rest.next(); // соединение открывается на первом next()
    await until(() => app.state.manager.hasListeners(sid));
    held.release();
    const tail: IndexedTurnEvent[] = [];
    for (let step = await first; !step.done; step = await rest.next()) tail.push(step.value);
    const all = [...seen, ...tail];
    expect(indexes(all)).toEqual(range(all.length));
    expect(all.at(-1)?.event).toBe("turn_done");
    const text = all.map((e) => (e.event === "text_delta" ? e.text : "")).join("");
    expect(text).toBe("раздва");
    expect(await collect(client.attach(sid))).toEqual(all);
    await settle(app);
    // ход закончился при подписанном клиенте: уведомления о фоне нет
    expect(await client.history(sid, project)).toEqual([
      { role: "user", content: "go" },
      { role: "assistant", content: "раздва", author: mainAuthor },
    ]);
  });

  test("attach after the turn ended replays the rest from the buffer", async () => {
    const { app, client, heldOf } = startHeld({ default: script() }, 1);
    const sid = await client.createSession(project);
    const controller = new AbortController();
    const seen: IndexedTurnEvent[] = [];
    for await (const event of client.send(sid, "go", {
      workdir: project,
      signal: controller.signal,
    })) {
      seen.push(event);
      if (event.event === "text_delta") {
        controller.abort();
        break;
      }
    }
    (await heldOf(sid)).release();
    expect((await app.state.manager.wait(sid)).status).toBe("done");
    const tail = await collect(client.attach(sid, { after: seen.at(-1)?.index as number }));
    const all = [...seen, ...tail];
    expect(indexes(all)).toEqual(range(all.length));
    expect(all.at(-1)?.event).toBe("turn_done");
  });
});

describe("5. /events and approvals of a run nobody streams", () => {
  test("a background run asks for approval while the client listens on /events", async () => {
    const { client } = start({ default: [write(), FakeProvider.text("done")] });
    const sid = await client.createSession(project);
    const info = await client.background(sid, "write", project);
    expect(["queued", "running"]).toContain(info.status as string);
    const events = await collect(client.attach(sid), (e) =>
      client.decide(sid, callIdOf(e), { type: "approve" }),
    );
    expect(events.map((e) => e.event)).toContain("approval_needed");
    expect(events.at(-1)?.event).toBe("turn_done");
    expect(indexes(events)).toEqual(range(events.length));
    expect(readA()).toBe("x");
  });

  test("an out-of-turn approval reaches the open /events stream and is decided", async () => {
    const { app, client, heldOf } = startHeld({ default: [FakeProvider.text("фон")] });
    const sid = await client.createSession(project);
    await client.background(sid, "фон", project);
    const held = await heldOf(sid);
    await held.reached;
    const runtime = app.state.runtimes.peek(sid);
    if (runtime === null) throw new Error("runtime not loaded");
    const child = app.state.log.create(toAbsPath(project), { parentId: sid });
    const childSession = Session.open(app.state.log, child);
    runtime.session.adopt(childSession);
    const decided = childSession.expectDecision("c9");
    const events: IndexedTurnEvent[] = [];
    for await (const event of client.attach(sid)) {
      events.push(event);
      if (event.event === "turn_started") {
        // поток открыт и подписан: подтверждение фонового субагента вне хода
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
      }
      if (event.event === "approval_needed") {
        expect(event.index).toBeUndefined(); // события вне хода без номера
        await client.decide(sid, callIdOf(event), { type: "approve" });
        expect((await decided).type).toBe("approve");
        held.release();
      }
    }
    expect(events.map((e) => e.event)).toEqual([
      "turn_started",
      "approval_needed",
      "text_delta",
      "usage_delta",
      "turn_done",
    ]);
    expect(runtime.pendingOutOfTurn()).toEqual([]);
  });
});

describe("5b. a late attach", () => {
  test("a pending out-of-turn approval is replayed to a client that attaches later", async () => {
    const { app, client } = start();
    const sid = await client.createSession(project);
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
    const late = await collect(client.attach(sid));
    expect(late.map((e) => e.event)).toEqual(["approval_needed"]);
    await client.decide(sid, callIdOf(late[0] as IndexedTurnEvent), { type: "reject" });
    expect((await decided).type).toBe("reject");
    expect(await collect(client.attach(sid))).toEqual([]);
  });
});

describe("6. background runs", () => {
  test("background → background_done on /events → turn_done → history", async () => {
    const { app, client, heldOf } = startHeld({ default: [FakeProvider.text("готово")] });
    const sid = await client.createSession(project);
    await client.background(sid, "фоновая", project);
    const held = await heldOf(sid);
    await held.reached;
    const runtime = app.state.runtimes.peek(sid);
    if (runtime === null) throw new Error("runtime not loaded");
    const task = Promise.withResolvers<string>();
    const events: IndexedTurnEvent[] = [];
    let handle = "";
    for await (const event of client.attach(sid)) {
      events.push(event);
      if (event.event === "turn_started") {
        handle = runtime.background.start("проверка", () => task.promise, {
          session: runtime.session,
        });
        task.resolve("all good");
      }
      if (event.event === "background_done") held.release();
    }
    expect(events.map((e) => e.event)).toEqual([
      "turn_started",
      "background_done",
      "text_delta",
      "usage_delta",
      "turn_done",
    ]);
    expect(events[1]).toEqual({ event: "background_done", handle, ok: true, summary: "all good" });
    const agents = await client.agents();
    const runs = agents.runs as Array<Record<string, unknown>>;
    expect(runs[0]?.session_id).toBe(sid);
    expect(runs[0]?.status).toBe("done");
    expect(runs[0]?.origin).toBe("background");
    await settle(app);
    expect(await client.history(sid, project)).toEqual([
      { role: "user", content: "фоновая" },
      { role: "assistant", content: "готово", author: mainAuthor },
    ]);
  });

  test("an unwatched background run is busy, then leaves a completion notice", async () => {
    const { app, client, heldOf } = startHeld({ default: [FakeProvider.text("готово")] });
    const sid = await client.createSession(project);
    const info = await client.background(sid, "долгая", project);
    expect(info.session_id).toBe(sid);
    expect(info.origin).toBe("background");
    const held = await heldOf(sid);
    await held.reached;
    const busy = await serverError(collect(client.send(sid, "again", { workdir: project })));
    expect([busy.status, busy.code]).toEqual([409, "session_busy"]);
    const listed = await client.listSessions(project);
    expect([listed[0]?.running, listed[0]?.background]).toEqual([true, true]);
    held.release();
    expect((await app.state.manager.wait(sid)).status).toBe("done");
    await settle(app);
    const history = await client.history(sid, project);
    expect(history.at(-2)).toEqual({ role: "assistant", content: "готово", author: mainAuthor });
    expect(history.at(-1)).toEqual({
      role: "notice",
      level: "ok",
      text: "фоновая сессия «долгая» завершена",
    });
    expect((await client.listSessions(project))[0]?.running).toBe(false);
  });
});

describe("7. an untrusted folder", () => {
  const trust = (path: string) => {
    const index = new ProjectIndex(dbPath(env));
    try {
      index.trust(toAbsPath(path));
    } finally {
      index.close();
    }
  };

  test("every call is refused and no agent is built", async () => {
    trust(project);
    const other = join(tmp, "чужая");
    mkdirSync(other);
    const built: string[] = [];
    const { client } = start({ trustCheck: makeTrustCheck(env), built });
    const refused = [
      await serverError(client.createSession(other)),
      await serverError(client.listSessions(other)),
      await serverError(collect(client.send("t1", "hi", { workdir: other }))),
      await serverError(client.background("t1", "hi", other)),
      await serverError(client.history("t1", other)),
      await serverError(client.state("t1", other)),
    ];
    for (const err of refused) {
      expect([err.status, err.code]).toEqual([403, "workdir_not_trusted"]);
      expect(err.message).toBe("HTTP 403: workdir_not_trusted");
    }
    const relative = await serverError(client.createSession("проект"));
    expect([relative.status, relative.code]).toEqual([400, "workdir_not_absolute"]);
    expect(built).toEqual([]);
    // доверенная папка того же сервера работает
    const sid = await client.createSession(project);
    const events = await collect(client.send(sid, "hi", { workdir: project }));
    expect(events.at(-1)?.event).toBe("turn_done");
    expect(built).toEqual([sid]);
  });
});

describe("8. a wrong token", () => {
  test("every route answers 401 unauthorized", async () => {
    const { clientWith, client, app } = start();
    const wrong = clientWith("wrong");
    const refused = [
      await serverError(wrong.health()),
      await serverError(wrong.createSession(project)),
      await serverError(collect(wrong.send("t1", "hi", { workdir: project }))),
      await serverError(collect(wrong.attach("t1"))),
      await serverError(wrong.cancel("t1")),
    ];
    for (const err of refused) {
      expect([err.status, err.code]).toEqual([401, "unauthorized"]);
      expect(err.message).toBe("HTTP 401: unauthorized");
    }
    expect(app.state.runtimes.peek("t1")).toBeNull();
    expect(await client.listSessions(project)).toEqual([]);
  });
});

describe("9. delete a session during a turn", () => {
  test("409 session_busy while the turn runs; deleted once it ended", async () => {
    const { app, client, heldOf } = startHeld({ default: [FakeProvider.text("ok")] });
    const sid = await client.createSession(project);
    const stream = client.send(sid, "hi", { workdir: project })[Symbol.asyncIterator]();
    expect((await stream.next()).value?.event).toBe("turn_started");
    const held = await heldOf(sid);
    await held.reached;
    const busy = await serverError(client.deleteSession(sid));
    expect([busy.status, busy.code]).toEqual([409, "session_busy"]);
    expect(busy.message).toBe("HTTP 409: session_busy");
    held.release();
    const rest: IndexedTurnEvent[] = [];
    for (let step = await stream.next(); !step.done; step = await stream.next()) {
      rest.push(step.value);
    }
    expect(rest.at(-1)?.event).toBe("turn_done");
    await app.state.manager.wait(sid);
    await settle(app);
    await client.deleteSession(sid);
    expect(await client.listSessions(project)).toEqual([]);
  });

  test("a turn paused on an approval keeps the session busy until cancelled", async () => {
    const { app, client } = start({ default: [write(), FakeProvider.text("done")] });
    const sid = await client.createSession(project);
    const events = [];
    for await (const event of client.send(sid, "write", { workdir: project })) {
      events.push(event);
      if (event.event === "approval_needed") break; // клиент ушёл, не решив
    }
    const busy = await serverError(client.deleteSession(sid));
    expect([busy.status, busy.code]).toEqual([409, "session_busy"]);
    expect(await client.cancel(sid)).toBe(true);
    expect((await app.state.manager.wait(sid)).status).toBe("cancelled");
    await settle(app);
    // как у Python: висящий вызов получил «cancelled», конец никто не видел — итог запуска
    expect(await client.history(sid, project)).toEqual([
      { role: "user", content: "write" },
      {
        role: "tool",
        author: mainAuthor,
        name: "write_file",
        args_preview: "a.txt",
        ok: false,
        detail: "cancelled by the user",
      },
      { role: "notice", level: "dim", text: "фоновая сессия «write» прервана" },
    ]);
    const late = await serverError(client.decide(sid, "c1", { type: "approve" }));
    expect(late.message).toBe("HTTP 404: no approval is pending for call 'c1'");
    await client.deleteSession(sid);
    expect(await client.listSessions(project)).toEqual([]);
    expect(existsSync(join(project, "a.txt"))).toBe(false);
  });
});

describe("edges of the contract (as the Python server answers them)", () => {
  test("unknown sessions, a foreign workdir and a bad after", async () => {
    const { client, served } = start();
    expect(await client.history("zz", project)).toEqual([]);
    await client.deleteSession("qq"); // {"deleted": false} — не ошибка
    expect(await collect(client.attach("yy"))).toEqual([]);
    expect(await client.cancel("xx")).toBe(false);
    const sid = await client.createSession(project);
    await collect(client.send(sid, "hi", { workdir: project }));
    const other = join(tmp, "другая");
    mkdirSync(other);
    for (const err of [
      await serverError(client.history(sid, other)),
      await serverError(collect(client.send(sid, "hi", { workdir: other }))),
    ]) {
      expect([err.status, err.code]).toEqual([400, "workdir_mismatch"]);
    }
    const bad = await served.fetch(`/sessions/${sid}/events?after=x`);
    expect([bad.status, await bad.json()]).toEqual([400, { error: "after must be an integer" }]);
  });
});
