import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeProvider, toAbsPath } from "@luna/core";
import type { EventRule, ScheduleInput } from "@luna/protocol";
import { ChannelRoutes } from "../src/channels/routes.ts";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import { cleanup, makeApp, makeEnv, settle } from "./support/server.ts";

const event = { name: "новости", id: "first", text: "Модель Star стала доступна." };
const signal: EventRule = {
  type: "event",
  source: { type: "signal", name: event.name },
  condition: { type: "semantic", text: "Вышла новая модель, исключи слухи" },
  intervalSeconds: 60,
};
const file: EventRule = {
  ...signal,
  source: { type: "file", folder: ".", pattern: "*.txt", event: "created", recursive: false },
  intervalSeconds: 10,
};
const input: ScheduleInput = {
  kind: "agent",
  title: "Релизы",
  text: "Подготовь заметку",
  rule: signal,
  zone: "UTC",
  notify: false,
  miss: "once",
  delivery: "local",
};
const match = [0, true, "star-release", "Вышла модель Star."];
let root: ReturnType<typeof makeEnv>, app: LunaApp, model: FakeProvider;

beforeEach(() => {
  root = makeEnv("semantic-pending-");
  root.env.LUNA_PROVIDER = "ollama";
  app = makeApp(root.env, { wrap: () => model });
});

afterEach(async () => {
  await shutdown(app);
  cleanup(root.tmp);
});

async function tick() {
  const { state } = app;
  const store = state.log.planner();
  const due = store.nextDue();
  if (due === null) throw Error("Нет срока проверки");
  state.planner.tick(state, due);
  await state.planner.settled();
  await settle(app);
  return store.list().history.find((run) => run.at === due)?.status;
}

test("фоновая задача во время ответа сохраняет решение и отделяет новые сигналы", async () => {
  root.env.LUNA_PLUGIN_MODE = "local";
  model = new FakeProvider([
    FakeProvider.text(JSON.stringify([match, [1, false]])),
    FakeProvider.text("Готово"),
    FakeProvider.text("[[0,false]]"),
  ]);
  const { state } = app;
  const { planner } = state;
  const store = state.log.planner();
  const chat = await state.runtimes.get("chat", root.tmp);
  const task = planner.create(state, chat, input, "manual");
  const emit = (id: string) => planner.emitEvent(state, chat.id, { ...event, id, text: "Слух" });
  expect(planner.emitEvent(state, chat.id, event)).toBe(1);
  expect(emit("second")).toBe(1);

  const release = Promise.withResolvers<string>();
  let handle: string | undefined;
  const stream = model.stream.bind(model);
  const reply = spyOn(model, "stream").mockImplementationOnce(async function* (request) {
    yield* stream(request);
    handle = chat.background.start("Фоновая работа", () => release.promise, {
      session: chat.session,
    });
  });
  try {
    await tick();
    expect(chat.hasLiveTasks).toBe(true);
    expect(model.requests).toHaveLength(1);
    expect(store.eventRecord(task.id)?.pending ?? "").toContain("Вышла модель Star.");
    expect(emit("third")).toBe(1);
    expect(emit("first")).toBe(0);
  } finally {
    reply.mockRestore();
    release.resolve("Готово");
    if (handle) await chat.background.wait(handle);
  }

  expect(await tick()).toBe("ok");
  expect(model.requests).toHaveLength(2);
  expect(JSON.stringify(model.requests[1]?.messages)).toContain("Вышла модель Star.");
  expect(store.eventRecord(task.id)?.pending).toBeNull();
  expect(store.eventSignals(task.id).map((s) => s.id)).toEqual(["third"]);
  expect(await tick()).toBe("skipped");
  expect(model.requests).toHaveLength(3);
  expect(store.eventSignals(task.id)).toEqual([]);
  expect(store.nextDue()).toBeNull();
});

test("проба Telegram перепроверяет режим управления после ожидания модели", async () => {
  model = new FakeProvider([FakeProvider.text(JSON.stringify([match]))]);
  const { state } = app;
  const routes = new ChannelRoutes(state);
  const owner = "owner";
  routes.init(owner, "selected");
  routes.configure(owner, [{ path: toAbsPath(root.tmp), access: "edit", chats: true }]);
  routes.select(owner, "1");
  state.planner.setDelivery({
    resolve: (id, path, shared) => routes.destination(owner, id, path, shared),
    async send() {
      throw Error("Проба не должна отправлять уведомления");
    },
  });
  const id = routes.current(owner);
  if (!id) throw Error("Нет чата Telegram");
  const chat = await state.runtimes.get(id, root.tmp);
  writeFileSync(join(root.tmp, ".luna.toml"), '[model]\nname="project"');
  writeFileSync(join(root.tmp, "news.txt"), event.text);
  if (!chat.modelAccess) throw Error("Нет очереди модели");
  const gate = spyOn(chat.modelAccess.gate, "acquire").mockImplementationOnce(async () => {
    routes.setControl(owner, "limited");
  });
  try {
    await expect(
      state.planner.previewEvent(state, id, file, new AbortController().signal),
    ).rejects.toThrow(/доступ|Telegram/);
    expect(gate).toHaveBeenCalledTimes(1);
    expect(model.requests).toHaveLength(0);
    expect(state.log.planner().list().history).toEqual([]);
  } finally {
    gate.mockRestore();
  }
});

test("отложенное совпадение требует прав только на вошедшие в сводку файлы", async () => {
  root.env.LUNA_PLUGIN_MODE = "local";
  model = new FakeProvider([
    FakeProvider.text(JSON.stringify([match, [2, false]])),
    FakeProvider.text("Готово"),
  ]);
  const { state } = app;
  const chat = await state.runtimes.get("chat", root.tmp);
  const store = state.log.planner();
  const task = state.planner.create(state, chat, { ...input, rule: file }, "manual");
  await tick();
  writeFileSync(join(root.tmp, "a.txt"), event.text);
  writeFileSync(join(root.tmp, "b.txt"), "Ключ API: DEMO-VALUE");
  writeFileSync(join(root.tmp, "c.txt"), "Слух");
  await tick();
  const pending = tick();
  expect(await chat.lock.run(() => pending)).toBe("skipped");
  expect(JSON.stringify(model.requests[0]?.messages)).not.toContain("b.txt");
  const saved = store.eventRecord(task.id)?.pending;
  if (!saved) throw Error("Совпадение потеряно при занятом чате");
  expect(JSON.parse(saved).paths).toEqual(["a.txt"]);
  expect(saved).not.toContain(event.text);

  mkdirSync(join(root.tmp, ".luna"), { recursive: true });
  const permissions = join(root.tmp, ".luna", "permissions.toml");
  writeFileSync(permissions, 'deny = ["read_file:a.txt"]');
  expect(await tick()).toBe("error");
  expect(model.requests).toHaveLength(1);
  writeFileSync(permissions, 'deny = ["read_file:b.txt", "read_file:c.txt"]');
  expect(await tick()).toBe("ok");
  expect(store.eventRecord(task.id)?.pending).toBeNull();
  expect(model.requests).toHaveLength(2);
  const messages = JSON.stringify(model.requests[1]?.messages);
  expect(messages).toContain("a.txt");
  expect(messages).not.toContain("b.txt");
  expect(messages).not.toContain("c.txt");
});
