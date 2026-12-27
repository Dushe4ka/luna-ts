import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { FakeProvider, toAbsPath } from "@luna/core";
import { assistantMessage, text, userMessage } from "@luna/protocol";
import { ChannelRoutes } from "../src/channels/routes.ts";
import { Telegram } from "../src/channels/telegram.ts";
import { createApp, shutdown } from "../src/server/app.ts";
import { makeSessionBuild } from "../src/server/runtime.ts";
import { dbPath } from "../src/store.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

const binding = "owner";
const close: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const finish of close.splice(0)) await finish();
});

function setup() {
  const { tmp, env } = makeEnv("telegram-legacy-");
  let app = makeApp(env);
  const verified = spyOn(Telegram.prototype, "verifiedBinding").mockReturnValue(binding);
  const send = spyOn(Telegram.prototype, "send").mockResolvedValue("sent");
  close.push(async () => {
    verified.mockRestore();
    send.mockRestore();
    await shutdown(app);
    cleanup(tmp);
  });
  const routes = new ChannelRoutes(app.state);
  routes.init(binding);
  // Миграция прежней явно ограниченной привязки, установленной до тестовых сообщений.
  const store = app.state.log.channels();
  const config = JSON.parse(store.config(binding) ?? "{}");
  store.save(binding, JSON.stringify({ ...config, control: "limited", controlChangedAt: 1 }));
  const grant = routes.selected(binding)?.grant;
  if (!grant?.chatVersion) throw Error("Нет доступа к чатам");
  const provider = new FakeProvider([FakeProvider.text("Ответ")]);
  async function restartBefore(column: "grant_version" | "history_version") {
    await shutdown(app);
    // Восстанавливаем старую схему до первого открытия очереди новым сервером.
    const db = new Database(dbPath(env));
    try {
      db.run("DROP TRIGGER channel_archive_turn");
      db.run("ALTER TABLE channel_jobs DROP COLUMN history_version");
      if (column === "grant_version") db.run("ALTER TABLE channel_jobs DROP COLUMN grant_version");
    } finally {
      db.close();
    }
    app = createApp({
      env,
      token: "test",
      trustCheck: () => true,
      build: makeSessionBuild({ env, providerFactory: () => provider }),
      channels: { model: { provider, model: "fake" } },
    });
    const { channels, log, runtimes } = app.state;
    return { channels, log, runtimes, routes: new ChannelRoutes(app.state) };
  }
  return { log: app.state.log, routes, grant, provider, send, restartBefore };
}

for (const waiting of [false, true]) {
  const when = waiting ? "при ожидании блокировки" : "до старта";
  test(`после миграции starting отзыв истории ${when} блокирует запуск хода`, async () => {
    const f = setup();
    const id = f.routes.current(binding);
    if (!id) throw Error("Нет чата Telegram");
    if (!waiting) f.routes.configure(binding, []);
    // Старый bindHistory записывал версию истории вместо версии проекта.
    const jobs = f.log.channels();
    jobs.enqueue(binding, "pending", id, Date.now(), "Вопрос", f.grant.chatVersion);
    jobs.mark(binding, "pending", "starting");
    const { channels, log, routes, runtimes } = await f.restartBefore("history_version");
    const latest = () => log.channels().latest(binding, id);
    expect(latest()).toMatchObject({
      grant_version: f.grant.version,
      history_version: f.grant.chatVersion,
    });
    if (waiting) {
      const runtime = await runtimes.get(id, f.grant.path);
      await runtime.lock.run(async () => {
        channels.start();
        await Promise.resolve();
        expect(latest()?.state).toBe("starting");
        routes.configure(binding, []);
      });
    } else channels.start();
    await channels.settled();
    expect(latest()?.state).toBe(waiting ? "revoked" : "interrupted");
    expect(f.provider.requests).toHaveLength(0);
    if (!waiting) expect(f.send).not.toHaveBeenCalled();
  });
}

test("/status не возвращает старый ответ Desktop без grant_version после повторной выдачи прав", async () => {
  const f = setup();
  const id = f.log.create(toAbsPath(f.grant.path));
  const turn_id = "old";
  f.log.append(id, "turn_started", { turn_id });
  f.log.append(id, "user", { message: userMessage("Вопрос") });
  f.log.append(id, "assistant", { message: assistantMessage([text("Старый ответ")]) });
  f.log.append(id, "turn_done", { turn_id });
  f.log.channels().enqueue(binding, turn_id, id, Date.now(), "Вопрос");
  f.log.channels().mark(binding, turn_id, "sent", "Старый ответ");
  const { channels, routes } = await f.restartBefore("grant_version");
  channels.start();
  routes.configure(binding, []);
  routes.configure(binding, [], "all");
  const chat = routes.chats(binding, 1, 10)?.chats.find((item) => item.id === id);
  if (!chat) throw Error("Нет чата Desktop");
  expect(routes.choose(binding, chat.key)?.scope.shared).toBe(true);
  expect(routes.visibleResult(binding, id, turn_id)).toBe(true);
  await channels.receive({ binding, id: "status", text: "/status", at: Date.now() });
  await channels.settled();
  const status = f.send.mock.calls.at(-1)?.[2];
  expect(status).toContain("Готово");
  expect(status).not.toContain("Старый ответ");
});
