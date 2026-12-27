import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { toAbsPath } from "@luna/core";
import { assistantMessage, ChannelChange, ChannelStatus, text, userMessage } from "@luna/protocol";
import { ChannelRoutes } from "../src/channels/routes.ts";
import { shutdown } from "../src/server/app.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

const binding = "owner";
const close: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const done of close.splice(0)) await done();
});

function setup() {
  const { tmp, env } = makeEnv("channel-routes-");
  const app = makeApp({ ...env, LUNA_PLUGIN_MODE: "local" });
  close.push(async () => {
    await shutdown(app);
    cleanup(tmp);
  });
  const { log } = app.state;
  const store = log.channels();
  const routes = new ChannelRoutes(app.state);
  const dir = join(tmp, "orders");
  mkdirSync(dir);
  const path = toAbsPath(dir);
  routes.init(binding, "selected");
  routes.configure(binding, [{ path, access: "read", chats: true }]);
  routes.select(binding, "orders");
  const id = routes.current(binding);
  const grant = routes.selected(binding)?.grant;
  if (!id || grant?.path !== path || !grant.chatVersion) throw Error("Нет проекта");
  const { version, chatVersion } = grant;
  function complete(session: string, turn_id: string, historyVersion?: string) {
    store.enqueue(
      binding,
      turn_id,
      session,
      Date.now(),
      "Вопрос",
      session === id ? version : chatVersion,
    );
    log.append(session, "turn_started", { turn_id });
    store.mark(binding, turn_id, "running");
    if (historyVersion) expect(store.bindHistory(binding, turn_id, historyVersion)).toBe(true);
    log.append(session, "user", { message: userMessage("Вопрос") });
    log.append(session, "assistant", { message: assistantMessage([text("Ответ")]) });
    log.append(session, "turn_done", { turn_id });
    store.mark(binding, turn_id, "sent", "Ответ");
  }
  return { routes, log, store, id, path, version, chatVersion, complete, state: app.state };
}

test("D9.2 · новая привязка наследует доступ чата, неизвестные и устаревшие остаются ограниченными", () => {
  const { store, routes } = setup();
  expect(routes.control(binding)).toBe("session");
  expect(routes.control("unknown")).toBe("limited");
  const legacy = JSON.parse(store.config(binding) ?? "{}");
  delete legacy.control;
  store.save(binding, JSON.stringify(legacy));
  const status = ChannelStatus.parse({ state: "connected", binding, projects: [] });
  expect(status.control).toBeUndefined();
  expect(routes.status(status).control).toBe("limited");
  expect(routes.control(binding)).toBe("limited");
  expect(routes.setControl(binding, "limited")).toEqual([]);
  for (const invalid of [
    { action: "confirm", account: "owner", control: "full" },
    { action: "projects", binding, projects: [], control: "full" },
    { action: "control", binding, control: "other" },
    { action: "control", control: "full" },
  ])
    expect(ChannelChange.safeParse(invalid).success).toBe(false);
});

test("D9.2 · наследование прав не перезаписывает явное ограничение владельца", () => {
  const { store, routes } = setup();
  const prior = JSON.parse(store.config(binding) ?? "{}");
  const old = { ...prior, projectMode: "all", control: "limited" };
  store.save(binding, JSON.stringify(old));
  expect(routes.control(binding)).toBe("session");
  routes.setControl(binding, "limited");
  expect(routes.control(binding)).toBe("limited");
  store.save(binding, JSON.stringify({ ...old, projectMode: "selected" }));
  expect(routes.control(binding)).toBe("limited");
  store.save(binding, JSON.stringify({ ...old, control: "unknown" }));
  expect(routes.control(binding)).toBe("limited");
});

test("D9.2 · смена управления отзывает очередь, темы и кнопки, сохраняя чаты и права", () => {
  const { store, routes, log, state, id, version, chatVersion, path, complete } = setup();
  complete(id, "phone");
  const desktop = log.create(path);
  complete(desktop, "shared");
  const buttons = routes.chats(binding, 1, 5)?.chats ?? [];
  expect(buttons).toHaveLength(2);
  store.bindTopic(binding, 11, id, version);
  store.bindTopic(binding, 12, desktop, chatVersion);
  store.enqueue(binding, "queued", id, Date.now(), "Позже", version);
  store.enqueue(binding, "legacy", desktop, Date.now(), "Старая очередь");
  routes.select(binding, "0");
  const personal = routes.current(binding);
  const before = routes.selected(binding)?.grant;
  if (!personal || !before) throw Error("Нет личного чата");
  store.enqueue(binding, "done", personal, Date.now(), "Привет", before.version);
  store.mark(binding, "done", "sent", "Ответ");
  store.enqueue(binding, "cancel", personal, Date.now(), "В очереди", before.version);
  expect(routes.setControl(binding, "full")).toHaveLength(2);
  expect(store.queue(binding)).toHaveLength(0);
  expect(store.topic(binding, 11)).toBeNull();
  expect(store.topic(binding, 12)).toBeNull();
  const next = new ChannelRoutes(state);
  expect(next.control(binding)).toBe("full");
  expect(next.mode(binding)).toBe("selected");
  expect(next.current(binding)).toBe(personal);
  expect(next.selected(binding)?.grant.version).not.toBe(before.version);
  expect(next.selected(binding)?.grant.chatVersion).toBeUndefined();
  expect(log.info(personal)?.meta.telegram).toMatchObject({ project: null, binding });
  expect(store.standalone(binding, personal, "done")).toBe(true);
  expect(next.select(binding, `#${version}`)).toBeNull();
  expect(next.select(binding, "orders")).toBe("orders");
  for (const { key } of buttons) expect(next.choose(binding, key)).toBeUndefined();
  expect(next.current(binding)).toBe(id);
  expect(next.selected(binding)?.grant).toMatchObject({ path, access: "read", session: id });
  expect(next.selected(binding)?.grant.chatVersion).not.toBe(chatVersion);
  expect(next.chats(binding, 1, 5)?.chats).toHaveLength(2);
  expect(store.standalone(binding, id, "phone")).toBe(true);
  const saved = store.config(binding);
  expect(next.setControl(binding, "full")).toEqual([]);
  expect(store.config(binding)).toBe(saved);
  next.setControl(binding, "limited");
  expect(next.current(binding)).toBe(id);
  expect(next.control(binding)).toBe("limited");
});

test("сбой отзыва истории откатывает права, смену версии чата, задания и темы", () => {
  const { routes, log, store, id, path, version, chatVersion, complete } = setup();
  complete(id, "phone");
  const desktop = log.create(path);
  complete(desktop, "shared");
  store.bindTopic(binding, 11, id, version);
  store.bindTopic(binding, 12, desktop, chatVersion);
  const before = store.config(binding);
  const invalidate = store.invalidate.bind(store);
  const failure = spyOn(store, "invalidate").mockImplementation((owner, key) => {
    invalidate(owner, key);
    if (key === chatVersion) throw Error("Сбой отзыва");
  });
  try {
    expect(() => routes.configure(binding, [{ path, access: "edit" }])).toThrow("Сбой отзыва");
  } finally {
    failure.mockRestore();
  }
  expect(store.config(binding)).toBe(before);
  expect(routes.current(binding)).toBe(id);
  expect(store.latest(binding, id)?.grant_version).toBe(version);
  expect(store.latest(binding, desktop)).toMatchObject({ state: "sent", result: "Ответ" });
  expect(store.topicFor(binding, id)?.thread).toBe(11);
  expect(store.topicFor(binding, desktop)?.thread).toBe(12);
});

test("отключение чатов отзывает зависимый ответ и тему компьютера, сохраняет чат бота", () => {
  const { routes, store, log, path, id, version, chatVersion, complete } = setup();
  complete(id, "phone");
  complete(id, "mixed", chatVersion);
  const desktop = log.create(path);
  store.bindTopic(binding, 11, id, version);
  store.bindTopic(binding, 12, desktop, chatVersion);
  expect(routes.visibleResult(binding, id, "mixed")).toBe(true);
  routes.configure(binding, [{ path, access: "read" }]);
  expect(store.latest(binding, id)).toMatchObject({ state: "revoked", body: "", result: "" });
  expect(store.topicFor(binding, desktop)).toBeNull();
  expect(store.topicFor(binding, id)?.thread).toBe(11);
  expect(routes.visibleResult(binding, id, "mixed")).toBe(false);
  expect(routes.visibleResult(binding, id, "phone")).toBe(true);
});

test("удаление проекта отзывает обе версии без участия gateway", () => {
  const { routes, store, log, path, id, version, chatVersion, complete } = setup();
  const desktop = log.create(path);
  complete(id, "phone");
  complete(desktop, "shared");
  expect(routes.visibleResult(binding, desktop, "shared")).toBe(true);
  store.bindTopic(binding, 11, id, version);
  store.bindTopic(binding, 12, desktop, chatVersion);
  routes.removeProject(binding, path);
  for (const session of [id, desktop]) {
    expect(store.latest(binding, session)).toMatchObject({ state: "revoked", result: "" });
    expect(store.topicFor(binding, session)).toBeNull();
  }
  expect(routes.visibleResult(binding, desktop, "shared")).toBe(false);
  expect(routes.visibleResult(binding, id, "phone")).toBe(false);
});

test("при переносе Личного отзыв заканчивается до уведомления gateway", () => {
  const { state, store, path, id, version } = setup();
  store.bindTopic(binding, 11, id, version);
  let moved = false;
  const routes = new ChannelRoutes(state, () => {
    expect(store.topicFor(binding, id)).toBeNull();
    moved = true;
  });
  state.env.LUNA_PERSONAL_DIR = path;
  routes.refreshPersonal(binding);
  expect(moved).toBe(true);
});

test("/new после /topic оставляет пустой чат в теме и создаёт отдельный чат", () => {
  const { routes, store, id, version } = setup();
  expect(routes.current(binding, true)).toBe(id);
  expect(store.bindTopic(binding, 11, id, version)).toBe(true);
  const next = routes.current(binding, true);
  expect(next).toBeDefined();
  expect(next).not.toBe(id);
  expect(routes.current(binding, true)).toBe(next);
  expect(store.topic(binding, 11)?.session).toBe(id);
  expect(routes.inTopic(id).selected(binding)?.grant.session).toBe(id);
});

test("видимость проверяется по event конкретного хода с учётом /undo и восстановления", () => {
  const { routes, log, store, id, complete } = setup();
  complete(id, "123:10");
  complete(id, "123:11");
  const visible = () => routes.visibleResult(binding, id, "123:11");
  expect(visible()).toBe(true);
  expect(routes.visibleResult("other", id, "123:11")).toBe(false);
  log.append(id, "rewound", { turn_id: "123:11" });
  expect(store.latest(binding, id)?.result).toBe("Ответ");
  expect(visible()).toBe(false);
  expect(routes.visibleResult(binding, id, "123:10")).toBe(true);
  log.append(id, "restored", { turn_id: "123:11" });
  expect(visible()).toBe(true);
  log.append(id, "rewound", { turn_id: "123:11" });
  expect(visible()).toBe(false);
});

test("одного кэша доставки, незавершённого или скрытого хода недостаточно", () => {
  const { routes, log, store, id, version, complete } = setup();
  complete(id, "other");
  const turn_id = "123:12";
  const visible = () => routes.visibleResult(binding, id, turn_id);
  store.enqueue(binding, turn_id, id, Date.now(), "Вопрос", version);
  store.mark(binding, turn_id, "sent", "Ответ");
  expect(visible()).toBe(false);
  log.append(id, "turn_started", { turn_id });
  log.append(id, "user", { message: userMessage("Вопрос") });
  log.append(id, "assistant", { message: assistantMessage([text("Ответ")]), hidden: true });
  expect(visible()).toBe(false);
  log.append(id, "turn_done", { turn_id });
  expect(visible()).toBe(false);
});
