import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { canonicalPath, FakeProvider } from "@luna/core";
import type { ScheduleInput } from "@luna/protocol";
import { ChannelRoutes } from "../src/channels/routes.ts";
import { Telegram } from "../src/channels/telegram.ts";
import { createApp, type LunaApp, shutdown } from "../src/server/app.ts";
import { makeSessionBuild, type SessionRuntime } from "../src/server/runtime.ts";
import { LUNA_NOTICE } from "../src/server/turns.ts";
import { dbPath } from "../src/store.ts";
import { cleanup, makeEnv, settle } from "./support/server.ts";

const event = { name: "сборка", id: "build-42", text: "Готов выпуск 42" };
const input: ScheduleInput = {
  kind: "agent",
  title: "Сборка",
  text: "Проверь выпуск",
  zone: "UTC",
  miss: "once",
  notify: false,
  delivery: "local",
  rule: {
    type: "event",
    source: { type: "signal", name: event.name },
    condition: { type: "always" },
    intervalSeconds: 60,
  },
};

let root: ReturnType<typeof makeEnv>;
let app: LunaApp;
let db: Database;
let local: FakeProvider;
let remote: FakeProvider;

beforeEach(() => {
  root = makeEnv("planner-event-atomic-");
  const { env } = root;
  local = new FakeProvider([FakeProvider.text("Готово")]);
  remote = new FakeProvider([FakeProvider.text("Готово")]);
  app = createApp({
    env,
    token: "test",
    trustCheck: () => true,
    build: makeSessionBuild({ env, providerFactory: () => local }),
    channels: {
      model: { provider: remote, model: "fake" },
      fetch: async () => {
        throw Error("Сеть в тесте отключена");
      },
    },
  });
  db = new Database(dbPath(env));
});

afterEach(async () => {
  db.close();
  await shutdown(app);
  cleanup(root.tmp);
});

function schedule(chat: SessionRuntime, kind: "agent" | "reminder") {
  const { state } = app;
  const task = state.planner.create(state, chat, { ...input, kind }, "manual");
  expect(state.planner.emitEvent(state, chat.id, event)).toBe(1);
  return task.id;
}

async function tick() {
  const { state } = app;
  const store = state.log.planner();
  const at = store.nextDue();
  if (at === null) throw Error("Сигнал не разбудил планировщик");
  state.planner.tick(state, at);
  await state.planner.settled();
  await settle(app);
  return store.list().history[0]?.status;
}

async function failWrite(target: "turn_started" | "luna_notice" | "ack") {
  const write =
    target === "ack"
      ? "UPDATE OF text ON planner_signals WHEN NEW.text IS NULL"
      : `INSERT ON events WHEN NEW.type = '${target}'`;
  db.run(
    `CREATE TRIGGER fail_write BEFORE ${write} BEGIN SELECT RAISE(ABORT, 'write failed'); END`,
  );
  try {
    expect(await tick()).toBe("error");
  } finally {
    db.run("DROP TRIGGER fail_write");
  }
}

async function checkAgent(chat: SessionRuntime, provider: FakeProvider) {
  const { log, planner } = app.state;
  const store = log.planner();
  const id = schedule(chat, "agent");
  const starts = () => log.records(chat.id).filter((r) => r.type === "turn_started");
  for (const failure of ["turn_started", "ack"] as const) {
    await failWrite(failure);
    expect(store.eventSignals(id)).toEqual([{ id: event.id, text: event.text }]);
    expect(starts()).toHaveLength(0);
    expect(log.records(chat.id).some((r) => r.type === "cancelled")).toBe(false);
    expect(app.state.manager.events(chat.id).some((e) => e.event === "turn_started")).toBe(false);
    expect(provider.requests).toHaveLength(0);
  }
  expect(await tick()).toBe("ok");
  expect(starts()).toHaveLength(1);
  expect(provider.requests).toHaveLength(1);
  expect(JSON.stringify(provider.requests[0]?.messages)).toContain(event.text);
  expect(store.eventSignals(id)).toEqual([]);
  expect(store.nextDue()).toBeNull();
  expect(planner.emitEvent(app.state, chat.id, event)).toBe(0);
}

test("D9.3 · локальный агент списывает сигнал в одной транзакции с turn_started", async () => {
  await checkAgent(await app.state.runtimes.get("chat", root.tmp), local);
});

test("D9.3 · агент Telegram списывает сигнал в одной транзакции с turn_started", async () => {
  const { state } = app;
  const binding = "owner";
  const path = canonicalPath(root.tmp);
  const routes = new ChannelRoutes(state);
  routes.init(binding, "selected");
  routes.configure(binding, [{ path, access: "edit", chats: false }]);
  routes.select(binding, "1");
  const id = routes.current(binding);
  if (!id) throw Error("Нет чата Telegram");
  const active = spyOn(Telegram.prototype, "activeBinding").mockReturnValue(binding);
  const verified = spyOn(Telegram.prototype, "verifiedBinding").mockReturnValue(binding);
  try {
    state.channels.start();
    await checkAgent(await state.runtimes.get(id, path), remote);
    expect(local.requests).toHaveLength(0);
  } finally {
    verified.mockRestore();
    active.mockRestore();
  }
});

test("D9.3 · сбой записи напоминания в занятом чате сохраняет сигнал для повтора", async () => {
  const { state } = app;
  const chat = await state.runtimes.get("chat", root.tmp);
  const id = schedule(chat, "reminder");
  const store = state.log.planner();
  const notices = () => state.log.records(chat.id).filter((r) => r.type === LUNA_NOTICE);
  await chat.lock.run(async () => {
    await failWrite(LUNA_NOTICE);
    expect(store.eventSignals(id)).toEqual([{ id: event.id, text: event.text }]);
    expect(notices()).toHaveLength(0);
    expect(await tick()).toBe("ok");
  });
  expect(notices()).toHaveLength(1);
  expect(notices()[0]?.payload.text).toContain(event.text);
  expect(store.eventSignals(id)).toEqual([]);
  expect(store.nextDue()).toBeNull();
  expect(local.requests).toHaveLength(0);
});
