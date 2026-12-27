import { afterEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeProvider, type FetchLike, toAbsPath } from "@luna/core";
import { assistantMessage, messageText, text, userMessage } from "@luna/protocol";
import { ChannelRoutes } from "../src/channels/routes.ts";
import { privateMessage } from "../src/channels/telegram-api.ts";
import { TelegramStore } from "../src/channels/telegram-store.ts";
import { createApp, shutdown } from "../src/server/app.ts";
import { makeSessionBuild } from "../src/server/runtime.ts";
import { cleanup, makeEnv, settle, until } from "./support/server.ts";

const binding = "b".repeat(48);
const bot = {
  id: 123,
  token: "123:mock_only",
  bot: "test_bot",
  enabled: true,
  owner: { id: 42, account: "42", binding, startMessage: 1 },
};
type Reply = {
  text: string;
  reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] };
};
const done: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const finish of done.splice(0)) await finish();
});

async function setup() {
  const { tmp, env } = makeEnv("tg-edit-");
  const path = toAbsPath(join(tmp, "Orders"));
  mkdirSync(path);
  const config = TelegramStore.open(env, true);
  if (!config) throw Error("Нет временного хранилища");
  config.save(bot);
  config.close();
  const sent: Reply[] = [];
  let polling = false;
  const ok = (result: unknown) => Response.json({ ok: true, result });
  const api: FetchLike = async (url, init) => {
    switch (new URL(url).pathname.split("/").at(-1)) {
      case "getMe":
        return ok({ id: bot.id, username: bot.bot, is_bot: true });
      case "getWebhookInfo":
        return ok({ url: "" });
      case "getUpdates":
        polling = true;
        return new Promise<Response>((_, reject) =>
          init.signal?.addEventListener("abort", () => reject(Error("stop")), { once: true }),
        );
      case "setMyCommands":
      case "setChatMenuButton":
      case "sendChatAction":
        return ok(true);
      case "sendMessage":
      case "editMessageText": {
        sent.push(JSON.parse(String(init.body)));
        return ok({ message_id: sent.length + 2 });
      }
      default:
        throw Error("unexpected method");
    }
  };
  const local = new FakeProvider([
    FakeProvider.text("Первый ответ"),
    FakeProvider.text("Второй ответ"),
  ]);
  let clock = 0;
  const app = createApp({
    env,
    token: "local",
    trustCheck: () => true,
    build: makeSessionBuild({ env, providerFactory: () => local }),
    channels: {
      fetch: api,
      sendClock: () => (clock += 1100),
      model: { provider: new FakeProvider([]), model: "fake" },
    },
  });
  const { state } = app;
  done.push(async () => {
    await shutdown(app);
    cleanup(tmp);
  });
  const routes = new ChannelRoutes(state);
  routes.init(binding, "selected");
  routes.configure(binding, [{ path, access: "edit", chats: true }]);
  routes.select(binding, "Orders");
  const id = routes.current(binding);
  if (!id) throw Error("Нет чата");
  state.channels.start();
  await until(() => polling);
  let count = 0;
  async function receive(text: string, callback = false, event = String(++count)) {
    await state.channels.receive({
      binding,
      id: event,
      at: Date.now(),
      text,
      ...(callback && { callback: true, menuMessage: 3 }),
    });
    await state.channels.settled();
    await settle(app);
    await state.channels.settled();
  }
  async function propose(content: string) {
    await receive(`/edit ${content}`);
    const prompt = sent.at(-1);
    const approval = prompt?.reply_markup?.inline_keyboard
      .flat()
      .find((item) => item.callback_data.startsWith("/edit c"))?.callback_data;
    if (!approval) throw Error(`Нет подтверждения: ${prompt?.text}`);
    const press = (data: string) =>
      privateMessage(
        {
          callback_query: {
            id: "1",
            data,
            from: { id: 42 },
            message: {
              message_id: 3,
              chat: { id: 42, type: "private" },
              from: { id: 123, is_bot: true },
              reply_markup: prompt?.reply_markup,
            },
          },
        },
        bot,
      );
    expect(press(approval)?.callback?.keyboard).toBe("menu");
    expect(press(`/edit c${"1".repeat(32)}`)).toBeNull();
    return approval;
  }
  const version = () => {
    const child = state.log.children(id)[0];
    if (!child) throw Error(sent.map((m) => m.text).join("\n"));
    expect(routes.selected(binding)?.grant.session).toBe(child.id);
    return child.id;
  };
  return { id, state, path, receive, propose, local, version };
}

test("Telegram /edit повторно отправляет исправленный вопрос в отдельную версию ровно один раз", async () => {
  const { id, state, receive, propose, local, version } = await setup();
  await receive("Первый вопрос");
  const before = state.log.records(id);
  const content = "/stop  это текст\n  вторая строка";
  const approve = await propose(content);
  await receive(approve);
  expect(state.log.children(id)).toEqual([]);
  expect(local.requests).toHaveLength(1);
  await receive(approve, true, "234");
  const child = version();
  await receive(approve, true, "234");
  await receive(approve, true);
  expect(local.requests).toHaveLength(2);
  expect(local.requests[1]?.messages.filter((m) => m.role === "user").map(messageText)).toEqual([
    content,
  ]);
  expect(state.log.records(id)).toEqual(before);
  expect(state.log.children(id)).toHaveLength(1);
  expect([...state.log.dialoguePairs(child)]).toMatchObject([
    { body: content, result: "Второй ответ" },
  ]);
});

test("Telegram /edit копирует принятое вложение в версию и передаёт его вместе с правкой", async () => {
  const { id, path, state, receive, propose, local, version } = await setup();
  const { session } = await state.runtimes.get(id, path);
  const store = state.materials;
  const { id: file } = await store.upload(
    id,
    { displayName: "file.txt", mediaType: "text/plain", requestId: crypto.randomUUID() },
    (async function* () {
      yield Buffer.from("Отчёт");
    })(),
  );
  store.finishExtraction(id, file, [{ locator: "text", text: "Отчёт" }]);
  const card = store.get(id, file);
  if (!card) throw Error("Нет вложения");
  const turn = "source";
  session.append("turn_started", { turn_id: turn });
  store.reserveSubmission(id, turn, turn, [file], turn);
  session.appendSubmission(userMessage("Объясни"), userMessage("Служебное"), [card], () =>
    store.acceptSubmission(id, turn, turn),
  );
  session.append("assistant", { message: assistantMessage([text("Ответ")]) });
  session.append("turn_done", { turn_id: turn });
  const approve = await propose("Уточни");
  await receive(approve, true);
  const child = version();
  expect(local.requests).toHaveLength(1);
  expect(store.list(child).inputs).toMatchObject([{ displayName: "file.txt", sessionId: child }]);
  expect(store.list(child).inputs[0]?.id).not.toBe(file);
  expect(store.isAcceptedInput(id, file)).toBe(true);
  expect([...state.log.dialoguePairs(child)][0]?.body).toBe("Уточни");
});
