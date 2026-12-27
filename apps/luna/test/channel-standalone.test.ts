import { afterEach, beforeEach, expect, test } from "bun:test";
import { FakeProvider } from "@luna/core";
import { userMessage } from "@luna/protocol";
import { ChannelRoutes } from "../src/channels/routes.ts";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

const binding = "a".repeat(48);
let app: LunaApp;
let tmp: string;
let session: string;
let version: string;

beforeEach(() => {
  const fixture = makeEnv("channel-standalone-");
  tmp = fixture.tmp;
  app = makeApp({ ...fixture.env, LUNA_PLUGIN_MODE: "local" });
  const routes = new ChannelRoutes(app.state);
  routes.init(binding, "selected");
  const id = routes.current(binding);
  const grant = routes.selected(binding)?.grant;
  if (!id || !grant) throw Error("Нет чата Telegram");
  session = id;
  version = grant.version;
});

afterEach(async () => {
  await shutdown(app);
  cleanup(tmp);
});

function pair(turn_id: string, body: string, result: string) {
  const { log } = app.state;
  log.append(session, "turn_started", { turn_id });
  log.append(session, "user", { message: userMessage(body) });
  log.append(session, "assistant", { message: FakeProvider.text(result) });
  log.append(session, "turn_done", { turn_id });
}

function evict(prefix = "cmd") {
  const { log } = app.state;
  const jobs = log.channels();
  for (let i = 0; i < 256; i++) {
    log.transaction(() => {
      jobs.enqueue(binding, `${prefix}-${i}`, "", Date.now(), "");
      jobs.mark(binding, `${prefix}-${i}`, "command");
    });
  }
  expect(jobs.latest(binding, session)).toBeNull();
}

test("selected сохраняет только собственную переписку после 256 команд и перезапуска", async () => {
  const { log, env } = app.state;
  const jobs = log.channels();
  jobs.enqueue(binding, "phone", session, Date.now(), "Телефон", version);
  jobs.mark(binding, "phone", "starting");
  jobs.mark(binding, "phone", "running");
  pair("phone", "Телефон", "Ответ из журнала");
  jobs.mark(binding, "phone", "sending");
  expect(jobs.standalone(binding, session, "phone")).toBe(true);
  jobs.mark(binding, "phone", "sent", "Кэш доставки");
  pair("desktop", "С компьютера", "Локальный ответ");
  const routes = new ChannelRoutes(app.state);
  routes.configure(binding, [], "all");
  const shared = routes.selected(binding)?.grant.chatVersion;
  if (!shared) throw Error("Нет доступа к локальным чатам");
  jobs.enqueue(binding, "mixed", session, Date.now(), "Продолжи", version);
  jobs.mark(binding, "mixed", "starting");
  expect(jobs.bindHistory(binding, "mixed", shared)).toBe(true);
  pair("mixed", "Продолжи", "Зависимый ответ");
  jobs.mark(binding, "mixed", "sent");
  expect(routes.history(binding, 1, 10)?.pairs).toHaveLength(3);
  evict();
  expect(jobs.exists(binding, "phone")).toBe(true);
  for (const grant of routes.configure(binding, [], "selected"))
    jobs.invalidate(binding, grant.version);
  const expected = [{ body: "Телефон", result: "Ответ из журнала" }];
  expect(routes.history(binding, 1, 10)?.pairs).toEqual(expected);
  await shutdown(app);
  app = makeApp(env);
  const reopened = new ChannelRoutes(app.state);
  const read = () => reopened.history(binding, 1, 10)?.pairs;
  expect(read()).toEqual(expected);
  app.state.log.append(session, "rewound", { turn_id: "phone" });
  expect(read()).toEqual([]);
  app.state.log.append(session, "restored", { turn_id: "phone" });
  expect(read()).toEqual(expected);
});

test("вытеснение сохраняет правила standalone, восстановление и отзыв прав", () => {
  const jobs = app.state.log.channels();
  for (const state of ["sent", "unknown", "failed", "cancelled", "interrupted", "sending"]) {
    jobs.enqueue(binding, state, session, Date.now(), "", version);
    jobs.mark(binding, state, state);
  }
  jobs.recover(binding);
  jobs.enqueue(binding, "legacy", session, Date.now(), "");
  jobs.mark(binding, "legacy", "sent");
  jobs.enqueue(binding, "dependent", session, Date.now(), "", "desktop");
  jobs.mark(binding, "dependent", "sent");
  const allowed = ["sent", "unknown", "failed", "legacy"];
  const denied = ["cancelled", "interrupted", "sending", "dependent", "missing", null];
  const check = () => {
    for (const id of allowed) expect(jobs.standalone(binding, session, id)).toBe(true);
    for (const id of denied) expect(jobs.standalone(binding, session, id)).toBe(false);
    expect(jobs.standalone("other", session, "sent")).toBe(false);
    expect(jobs.standalone(binding, "other", "sent")).toBe(false);
  };
  check();
  evict();
  check();
  jobs.invalidate(binding, "desktop");
  check();
  jobs.invalidate(binding, version);
  for (const id of allowed) expect(jobs.standalone(binding, session, id)).toBe(false);
});

test("удаление чата и отвязка стирают подтверждения происхождения вместе с кэшем", () => {
  const { log } = app.state;
  const jobs = log.channels();
  const info = log.info(session);
  if (!info) throw Error("Нет сессии");
  jobs.enqueue(binding, "old", session, Date.now(), "", version);
  jobs.mark(binding, "old", "sent");
  evict();
  expect(jobs.standalone(binding, session, "old")).toBe(true);
  expect(log.delete(session)).toBe(true);
  log.create(info.workdir, { id: session, meta: info.meta });
  expect(jobs.standalone(binding, session, "old")).toBe(false);
  jobs.enqueue(binding, "archived", session, Date.now(), "", version);
  jobs.mark(binding, "archived", "sent");
  evict("next");
  expect(jobs.standalone(binding, session, "archived")).toBe(true);
  jobs.enqueue(binding, "cached", session, Date.now(), "", version);
  jobs.mark(binding, "cached", "sent");
  jobs.revoke(binding);
  expect(jobs.standalone(binding, session, "archived")).toBe(false);
  expect(jobs.standalone(binding, session, "cached")).toBe(false);
});
