import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FakeProvider } from "@luna/core";
import type { ScheduleInput } from "@luna/protocol";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import * as transport from "../src/server/events/web-http.ts";
import type { SessionRuntime } from "../src/server/runtime.ts";
import { cleanup, makeApp, makeEnv, settle, until } from "./support/server.ts";

const event = { name: "сборка", id: "build-42", text: "Готов выпуск 42" };
const input: ScheduleInput = {
  kind: "agent",
  title: "Проверка запуска",
  text: "Составь сводку",
  zone: "UTC",
  miss: "once",
  notify: true,
  rule: {
    type: "event",
    source: { type: "signal", name: event.name },
    condition: { type: "always" },
    intervalSeconds: 60,
  },
};

let root: ReturnType<typeof makeEnv>;
let app: LunaApp;
let chat: SessionRuntime;
const providers = new Map<string, FakeProvider>();

beforeEach(async () => {
  root = makeEnv("planner-event-start-");
  providers.clear();
  app = makeApp(root.env, { providers });
  chat = await app.state.runtimes.get("chat", root.tmp);
});

afterEach(async () => {
  await shutdown(app);
  cleanup(root.tmp);
});

function nextDue() {
  const at = app.state.log.planner().nextDue();
  if (at === null) throw new Error("Планировщик не назначил повторную проверку");
  return at;
}

async function tick(now = nextDue()) {
  const { state } = app;
  state.planner.tick(state, now);
  await state.planner.settled();
  await settle(app);
  return state.log.planner().list().history[0]?.status;
}

function scheduleSignal() {
  const { state } = app;
  const task = state.planner.create(state, chat, input, "manual");
  expect(state.planner.emitEvent(state, chat.id, event)).toBe(1);
  return task.id;
}

test("D9.3 · отмена в очереди менеджера сохраняет сигнал до фактического запуска", async () => {
  const { state } = app;
  const { manager, planner } = state;
  const store = state.log.planner();
  const id = scheduleSignal();
  // Занимаем четыре слота AgentManager в других чатах. Сам чат задачи свободен.
  const release = Promise.withResolvers<void>();
  const slots = ["slot-1", "slot-2", "slot-3", "slot-4"];
  try {
    for (const slot of slots) {
      const runtime = await state.runtimes.get(slot, root.tmp);
      manager.start(
        {
          async *run() {
            await release.promise;
            yield { event: "notice", level: "dim", text: "Готово" };
          },
        },
        runtime.session,
        "Занять слот",
      );
    }
    planner.tick(state, nextDue());
    await until(() => manager.get(chat.id) !== null, 2000);
    expect(manager.get(chat.id)?.status).toBe("queued");
    expect(store.eventSignals(id)).toEqual([{ id: event.id, text: event.text }]);
    expect(manager.cancel(chat.id)).toBe(true);
    await planner.settled();
    expect(manager.get(chat.id)?.status).toBe("cancelled");
    expect(providers.get(chat.id)?.requests).toHaveLength(0);
    expect(store.eventSignals(id)).toHaveLength(1);
  } finally {
    release.resolve();
  }
  await Promise.all(slots.map((slot) => manager.wait(slot)));
  await settle(app);

  expect(await tick()).toBe("ok");
  expect(providers.get(chat.id)?.requests).toHaveLength(1);
  expect(JSON.stringify(providers.get(chat.id)?.requests[0]?.messages)).toContain(event.text);
  expect(store.eventSignals(id)).toEqual([]);
  expect(store.nextDue()).toBeNull();
  expect(planner.emitEvent(state, chat.id, event)).toBe(0);
});

test("D9.3 · Telegram сохраняет сигнал при skipped и подтверждает только при старте", async () => {
  const { state } = app;
  const store = state.log.planner();
  const owner = { id: "owner", version: "project-v1" };
  state.log.setMeta(chat.id, {
    telegram: { binding: owner.id, version: owner.version, project: chat.workdir },
  });
  const attempts: string[] = [];
  const pending: number[] = [];
  const sent: string[] = [];
  state.planner.setDelivery({
    resolve: () => owner,
    async run({ task, acceptEvent }) {
      attempts.push(task.text);
      pending.push(store.eventSignals(task.id).length);
      if (attempts.length === 1) return { status: "skipped", detail: "Чат занят" };
      acceptEvent?.();
      pending.push(store.eventSignals(task.id).length);
      return { status: "ok", detail: "Готово", text: "Сводка выпуска" };
    },
    async send({ text }) {
      sent.push(text);
      return "sent";
    },
  });
  const id = scheduleSignal();
  expect(await tick()).toBe("skipped");
  expect(store.eventSignals(id)).toEqual([{ id: event.id, text: event.text }]);
  expect(sent).toEqual([]);

  expect(await tick()).toBe("ok");
  expect(attempts).toHaveLength(2);
  expect(attempts[0]).toContain(event.text);
  expect(attempts[1]).toBe(attempts[0]);
  // Сигнал ждёт при входе в обе попытки и исчезает сразу при acceptEvent.
  expect(pending).toEqual([1, 1, 0]);
  expect(sent).toEqual(["Сводка выпуска"]);
  expect(store.eventSignals(id)).toEqual([]);
  expect(store.nextDue()).toBeNull();
  expect(providers.size).toBe(0);
});

test("D9.3 · отзыв read_file при подготовке хода сохраняет CSV для следующей попытки", async () => {
  const { state } = app;
  const store = state.log.planner();
  const task = state.planner.create(
    state,
    chat,
    {
      ...input,
      rule: {
        type: "event",
        source: { type: "file", folder: ".", pattern: "*.csv", event: "written", recursive: false },
        condition: { type: "csv", threshold: 10 },
        intervalSeconds: 10,
      },
    },
    "manual",
  );
  await tick();
  writeFileSync(join(root.tmp, "report.csv"), "Город;План;Факт\nОмск;100;70");
  await tick();
  const pending = store.eventCursor(task.id);
  expect(pending).toBeDefined();

  const permissions = join(root.tmp, ".luna", "permissions.toml");
  const beforeTurn = state.turnDeps.beforeTurn;
  state.turnDeps.beforeTurn = async () => {
    mkdirSync(join(root.tmp, ".luna"), { recursive: true });
    writeFileSync(permissions, 'deny = ["read_file:report.csv"]\n');
  };
  expect(await tick()).toBe("error");
  expect(providers.get(chat.id)?.requests).toHaveLength(0);
  expect(JSON.stringify(state.log.records(chat.id))).not.toContain("Омск");
  expect(store.eventCursor(task.id)).toBe(pending);

  state.turnDeps.beforeTurn = beforeTurn;
  unlinkSync(permissions);
  expect(await tick()).toBe("ok");
  expect(store.eventCursor(task.id)).not.toBe(pending);
  await tick();
  expect(providers.get(chat.id)?.requests).toHaveLength(1);
  expect(JSON.stringify(providers.get(chat.id)?.requests[0]?.messages)).toContain("Омск");
});

test("D9.3 · занятый после опроса чат сохраняет изменение сайта и полный интервал", async () => {
  const { state } = app;
  const store = state.log.planner();
  const intervalSeconds = 3600;
  let page = "Прежняя версия";
  const read = spyOn(transport, "readWeb").mockImplementation(async () => ({
    cache: {},
    content: { type: "text/plain", text: page },
  }));
  try {
    const task = state.planner.create(
      state,
      chat,
      {
        ...input,
        kind: "reminder",
        rule: {
          type: "event",
          source: { type: "web", url: "https://example.com/news", mode: "change" },
          condition: { type: "always" },
          intervalSeconds,
        },
      },
      "manual",
    );
    await tick();
    const baseline = store.eventCursor(task.id);
    expect(baseline).toBeDefined();
    expect(read).toHaveBeenCalledTimes(1);
    page = "Опубликована версия 42";
    const now = nextDue();
    state.planner.tick(state, now);
    await chat.lock.run(async () => state.planner.settled());
    expect(store.list().history[0]?.status).toBe("skipped");
    expect(store.eventCursor(task.id)).toBe(baseline);
    expect(read).toHaveBeenCalledTimes(2);

    const published = page;
    page = "Прежняя версия";
    const retry = now + intervalSeconds * 1000;
    expect(nextDue()).toBe(retry);
    await tick(retry - 1);
    expect(read).toHaveBeenCalledTimes(2);
    expect(await tick(retry)).toBe("ok");
    expect(read).toHaveBeenCalledTimes(2);
    expect(store.eventCursor(task.id)).not.toBe(baseline);
    expect(JSON.stringify(state.log.records(chat.id))).toContain(published);
    expect(providers.size).toBe(0);
  } finally {
    read.mockRestore();
  }
});
