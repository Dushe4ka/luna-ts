import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeProvider, type FetchLike, toAbsPath } from "@luna/core";
import { messageText, type QueueAction } from "@luna/protocol";
import { commandsFor } from "../src/channels/menu.ts";
import { ChannelRoutes } from "../src/channels/routes.ts";
import { privateMessage } from "../src/channels/telegram-api.ts";
import { TelegramStore } from "../src/channels/telegram-store.ts";
import { createApp, shutdown } from "../src/server/app.ts";
import { makeSessionBuild } from "../src/server/runtime.ts";
import { cleanup, makeEnv, settle, turn, until } from "./support/server.ts";

const binding = "a".repeat(48);
const bot = {
  id: 123,
  token: "123:fake_only",
  bot: "test_bot",
  enabled: true,
  owner: { id: 42, account: "42", binding, startMessage: 1 },
};
type Reply = {
  text: string;
  reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] };
};
function button(reply: Reply, label: string) {
  const data = reply.reply_markup?.inline_keyboard
    .flat()
    .find((b) => b.text.includes(label))?.callback_data;
  if (!data) throw Error(`Нет кнопки «${label}» в ${reply.text}`);
  return data;
}
const done: (() => Promise<void>)[] = [];
afterEach(async () => {
  setSystemTime();
  for (const finish of done.splice(0)) await finish();
});

function holdModel(provider: FakeProvider) {
  const started = Promise.withResolvers<void>();
  const stream = spyOn(provider, "stream").mockImplementationOnce(async function* (request) {
    started.resolve();
    await new Promise<void>((resolve) =>
      request.signal.addEventListener("abort", () => resolve(), { once: true }),
    );
    request.signal.throwIfAborted();
    yield { type: "stop", reason: "end" } as const;
  });
  return { started: started.promise, restore: () => stream.mockRestore() };
}

async function setup(access: "edit" | "read" = "edit", chats = true, approval = false) {
  const { tmp, env } = makeEnv("tg-queue-");
  const path = toAbsPath(join(tmp, "Reports"));
  mkdirSync(path);
  const config = TelegramStore.open(env, true);
  if (!config) throw Error("Нет временного хранилища");
  config.save(bot);
  config.close();
  const sent: Reply[] = [];
  const typing: AbortSignal[] = [];
  let delivery: Promise<void> | undefined;
  function holdDelivery() {
    const gate = Promise.withResolvers<void>();
    delivery = gate.promise;
    return gate.resolve;
  }
  const bytes = Buffer.from("city,units\nOrel,82\n");
  let downloads = 0;
  let polling = false;
  const ok = (result: unknown) => Response.json({ ok: true, result });
  const api: FetchLike = async (url, init) => {
    switch (new URL(url).pathname.split("/").at(-1)) {
      case "getFile":
        return ok({ file_path: "documents/units.csv", file_size: bytes.length });
      case "units.csv":
        downloads++;
        return new Response(bytes);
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
        return ok(true);
      case "sendChatAction":
        if (init.signal && JSON.parse(String(init.body)).action === "typing")
          typing.push(init.signal);
        return ok(true);
      case "sendMessage":
      case "editMessageText": {
        if (delivery) await delivery;
        sent.push(JSON.parse(String(init.body)));
        return ok({ message_id: sent.length + 2 });
      }
      default:
        throw Error("unexpected method");
    }
  };
  const local = new FakeProvider([
    ...(approval
      ? [FakeProvider.call("write_file", { file_path: "proposal.txt", content: "draft" })]
      : []),
    ...Array.from({ length: 10 }, () => FakeProvider.text("Ответ")),
  ]);
  const isolated = new FakeProvider([FakeProvider.text("Только Telegram")]);
  let clock = 0;
  const app = createApp({
    env,
    token: "local",
    trustCheck: () => true,
    build: makeSessionBuild({ env, providerFactory: () => local }),
    channels: {
      fetch: api,
      sendClock: () => (clock += 1100),
      model: { provider: isolated, model: "fake" },
    },
  });
  const { state } = app;
  done.push(async () => {
    await shutdown(app);
    cleanup(tmp);
  });
  const routes = new ChannelRoutes(state);
  routes.init(binding, "selected");
  routes.configure(binding, [{ path, access, chats }]);
  routes.select(binding, "Reports");
  const id = routes.current(binding);
  if (!id) throw Error("Нет чата");
  state.channels.start();
  await until(() => polling);
  let count = 0;
  const receive = (text: string, callback = false, threadId?: number, event = String(++count)) =>
    state.channels.receive({
      binding,
      id: event,
      at: Date.now(),
      text,
      ...(callback && { callback: true, menuMessage: 3 }),
      ...(threadId && { threadId }),
    });
  const say = async (text: string, callback = false, threadId?: number) => {
    const start = sent.length;
    await receive(text, callback, threadId);
    await state.channels.settled();
    const answer = sent[start];
    if (!answer) throw Error(`Нет ответа на ${text}`);
    return answer;
  };
  const click = (reply: Reply, label: string) => say(button(reply, label), true);
  const act = (action: QueueAction) => state.messageQueue.act(id, action);
  const snapshot = () => state.messageQueue.snapshot(id);
  const desktop = (content: string) =>
    act({
      action: "send",
      source: "desktop",
      body: { workdir: path, content },
      requestId: crypto.randomUUID(),
    });
  const idle = async (n: number) => {
    await until(
      () =>
        local.requests.length === n &&
        !state.runtimes.running(id) &&
        !state.runtimes.finishing.has(id),
    );
    await settle(app);
    await state.channels.settled();
  };
  const inputs = () =>
    local.requests.map((req) =>
      req.messages
        .filter((m) => m.role === "user")
        .map(messageText)
        .at(-1),
    );
  return {
    id,
    path,
    state,
    routes,
    say,
    click,
    receive,
    act,
    snapshot,
    desktop,
    local,
    isolated,
    sent,
    idle,
    inputs,
    downloads: () => downloads,
    holdDelivery,
    typing,
    mode: (mode: "queue" | "interrupt") => state.messageQueue.act("_", { action: "mode", mode }),
    // Удерживаем запуск до явной паузы с компьютера, как во время завершения хода.
    async defer(send: () => ReturnType<typeof receive>) {
      state.runtimes.finishing.add(id);
      try {
        await send();
        await state.channels.settled();
        await act({ action: "pause" });
      } finally {
        state.runtimes.finishing.delete(id);
        state.channels.wakeQueue();
      }
    },
    localTurn: (content: string) => turn(app, id, path, content),
    settle: () => settle(app),
  };
}

test("Telegram · /queue доступна вручную, подмена callback отклоняется", async () => {
  const f = await setup();
  for (const control of ["session", "ask", "full", "limited"] as const)
    expect(commandsFor(control).some((c) => c.command === "queue")).toBe(false);
  const menu = await f.say("/queue");
  expect(JSON.stringify(menu)).not.toMatch(/Когда Luna занята|Прерывать и отправлять|В очередь/);
  const data = button(menu, "Пауза");
  expect(data).toMatch(/^\/queue [a-f0-9]{32}$/);
  const press = (value: string) =>
    privateMessage(
      {
        callback_query: {
          id: "1",
          data: value,
          from: { id: 42 },
          message: {
            message_id: 3,
            chat: { id: 42, type: "private" },
            from: { id: 123, is_bot: true },
            reply_markup: menu.reply_markup,
          },
        },
      },
      bot,
    );
  expect(press(data)?.callback?.keyboard).toBe("menu");
  expect(press(`/queue ${"0".repeat(32)}`)).toBeNull();
  await f.say(data);
  expect(f.snapshot().paused).toBe(false);
  await f.say(data, true);
  expect(f.snapshot().paused).toBe(true);
  expect((await f.say(data, true)).text).toContain("изменились");
  await f.click(await f.say("/queue"), "Возобновить");
  expect(f.snapshot().paused).toBe(false);
  expect(f.snapshot().mode).toBe("queue");
  expect(f.local.requests).toHaveLength(0);
});

// На Windows эти сценарии затрагивают системное хранилище. Сроки ожидания событий прежние.
const winTimeout = process.platform === "win32" ? 20_000 : 10_000;

test(
  "Telegram · очередь с Desktop, правка сохраняет место, пауза переживает 15 минут, без повторных уведомлений",
  async () => {
    const f = await setup();
    await f.click(await f.say("/queue"), "Пауза");
    await f.desktop("Первое");
    await f.defer(() => f.receive("Второе"));
    expect(JSON.stringify(f.sent)).not.toMatch(/Сообщение в очереди|Отправить сейчас/);
    const queue = f.snapshot();
    expect(queue.items.map((item) => item.source)).toEqual(["desktop", "telegram"]);
    const list = await f.say("/queue");
    expect(list.text).toContain("Первое");
    const next = await f.click(list, "Дальше");
    expect(next.text).toContain("Второе");
    const edit = await f.click(next, "Изменить");
    const command = `/queue edit ${queue.items[1]?.id}`;
    expect(edit.text).toContain(command);
    const content = "Новый  текст\nвторая строка";
    await f.say(`${command} ${content}`);
    expect(f.snapshot().items.map((i) => i.content)).toEqual(["Первое", content]);
    expect((await f.click(next, "Сейчас")).text).toContain("изменились");
    const now = Date.now();
    setSystemTime(now + 16 * 60_000);
    await f.desktop("Третье");
    expect(f.snapshot().items).toHaveLength(3);
    await f.state.channels.receive({ binding, id: "stale", text: "Устарело", at: now });
    await f.state.channels.settled();
    expect(f.sent.at(-1)?.text).toContain("устарело");
    expect(f.snapshot().items).toHaveLength(3);
    await f.click(await f.say("/queue"), "Возобновить");
    await f.settle();
    setSystemTime();
    await f.idle(3);
    expect(f.inputs()).toEqual(["Первое", content, "Третье"]);
    expect(f.snapshot().items).toEqual([]);
  },
  winTimeout,
);

for (const mode of ["queue", "interrupt"] as const) {
  test(`Telegram · при ${mode} сообщение обходит паузу один раз без карточки и смены режима`, async () => {
    const f = await setup();
    await f.act({ action: "pause" });
    await f.desktop("Позже");
    await f.mode(mode);
    const original = "Первая  строка\nВторая строка";
    const accepted = spyOn(f.state.messageQueue, "accepted");
    try {
      await f.receive(original, false, undefined, "same");
      await f.receive(original, false, undefined, "same");
      await f.idle(1);
      expect(accepted).toHaveBeenCalledTimes(1);
    } finally {
      accepted.mockRestore();
    }
    expect(f.inputs()).toEqual([original]);
    expect(f.sent.map((r) => r.text)).toEqual(["Ответ"]);
    expect(f.snapshot()).toMatchObject({
      mode,
      paused: true,
      items: [{ content: "Позже", now: false }],
    });
  });
}

test("Telegram · удаление и очистка требуют подтверждения по актуальному списку", async () => {
  const f = await setup();
  await f.act({ action: "pause" });
  await f.desktop("Первое");
  await f.desktop("Второе");
  const prompt = await f.click(await f.say("/queue"), "Удалить");
  expect(f.snapshot().items).toHaveLength(2);
  const remaining = await f.click(prompt, "Удалить");
  expect(f.snapshot().items.map((i) => i.content)).toEqual(["Второе"]);
  const clear = await f.click(remaining, "Очистить");
  await f.desktop("Из другого окна");
  expect((await f.click(clear, "Очистить очередь")).text).toContain("изменились");
  expect(f.snapshot().items).toHaveLength(2);
  await f.click(await f.click(await f.say("/queue"), "Очистить"), "Очистить очередь");
  expect(f.snapshot().items).toEqual([]);
  expect(f.local.requests).toHaveLength(0);
});

test("Telegram · выбранный проект без истории не открывает локальную очередь и не прерывает её", async () => {
  const f = await setup("edit", false);
  await f.act({ action: "pause" });
  await f.desktop("Только на компьютере");
  await f.mode("interrupt");
  const read = spyOn(f.state.messageQueue, "snapshot");
  const accept = spyOn(f.state.messageQueue, "accepted");
  try {
    const unavailable = await f.say("/queue");
    expect(JSON.stringify(unavailable)).not.toContain("Только на компьютере");
    expect(unavailable.text).toContain("истори");
    expect(read).not.toHaveBeenCalled();
    expect((await f.say("Текст")).text).toContain("Только Telegram");
    expect(accept).not.toHaveBeenCalled();
    expect(f.isolated.requests).toHaveLength(1);
    expect(f.local.requests).toHaveLength(0);
  } finally {
    read.mockRestore();
    accept.mockRestore();
  }
  expect(f.snapshot().items.map((i) => i.content)).toEqual(["Только на компьютере"]);
});

test("Telegram · отзыв и повторная выдача истории не восстанавливают запись и кнопки", async () => {
  const f = await setup();
  await f.act({ action: "pause" });
  await f.desktop("Локальное");
  await f.defer(() => f.receive("Удалённое"));
  const before = await f.say("/queue");
  const grant = (chats: boolean) =>
    f.state.channels.change({
      action: "projects",
      binding,
      projectMode: "selected",
      projects: [{ path: f.path, access: "edit", chats }],
    });
  await grant(false);
  expect(f.snapshot().items.map((i) => i.content)).toEqual(["Локальное"]);
  expect(JSON.stringify(await f.click(before, "Сейчас"))).not.toContain("Локальное");
  await grant(true);
  expect((await f.click(before, "Сейчас")).text).toContain("изменились");
  expect(f.snapshot().items[0]?.now).toBe(false);
  expect(f.local.requests).toHaveLength(0);
});

test("Telegram · чужая тема и другой чат не получают содержимое по старой кнопке", async () => {
  const f = await setup();
  await f.act({ action: "pause" });
  await f.desktop("Локальное");
  const before = await f.say("/queue");
  const grant = f.routes.selected(binding)?.grant;
  if (!grant) throw Error("Нет привязки");
  f.state.log.channels().bindTopic(binding, 8, f.id, grant.version);
  const data = button(before, "Сейчас");
  const topic = await f.say(data, true, 8);
  expect(topic.text).toContain("изменились");
  expect(JSON.stringify(topic)).not.toContain("Локальное");
  expect((await f.say("/queue", false, 8)).text).toContain("Локальное");
  f.routes.current(binding, true);
  const switched = await f.say(data, true);
  expect(switched.text).toContain("изменились");
  expect(JSON.stringify(switched)).not.toContain("Локальное");
  expect(f.snapshot().items[0]?.now).toBe(false);
});

test("Telegram · чтение не даёт менять очередь и глобальную настройку", async () => {
  const f = await setup("read");
  await f.act({ action: "pause" });
  await f.desktop("Документ");
  const view = await f.say("/queue");
  expect(view.text).toContain("только чтение");
  expect(view.reply_markup?.inline_keyboard.flat().map((b) => b.callback_data)).toEqual(["/menu"]);
  await f.say("/queue edit 1 Подмена");
  expect(f.snapshot().items[0]?.content).toBe("Документ");
});

test("Telegram · два быстрых «Продолжай» прерывают подготовку без карточки", async () => {
  const f = await setup();
  const runtime = await f.state.runtimes.get(f.id, f.path);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const lock = runtime.lock.run(async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  try {
    await f.receive("Продолжай");
    expect(f.state.channels.waitForTurn(f.id)).toBeDefined();
    await f.receive("Продолжай");
    expect(f.snapshot().items).toMatchObject([{ content: "Продолжай", now: true }]);
  } finally {
    release.resolve();
    await lock;
  }
  await f.idle(1);
  expect(f.inputs()).toEqual(["Продолжай"]);
  expect(f.sent.map((r) => r.text)).toEqual(["Ответ"]);
}, 10000);

test("Telegram · /edit передаёт новый вопрос общей очереди ровно один раз и сохраняет исходный чат", async () => {
  const f = await setup();
  await f.say("Исходное сообщение");
  await f.idle(1);
  const original = f.state.log.records(f.id);
  const content = "/queue  как текст\nпо строкам";
  const prompt = await f.say(`/edit ${content}`);
  const confirm = button(prompt, "Отправить");
  expect(confirm).toMatch(/^\/edit c[0-9a-f]{32}$/);
  expect(
    privateMessage(
      {
        callback_query: {
          id: "2",
          data: confirm,
          from: { id: 42 },
          message: {
            message_id: 3,
            chat: { id: 42, type: "private" },
            from: { id: 123, is_bot: true },
            reply_markup: prompt.reply_markup,
          },
        },
      },
      bot,
    )?.callback?.keyboard,
  ).toBe("menu");
  await f.say(confirm);
  expect(f.state.log.children(f.id)).toEqual([]);
  const accepted = spyOn(f.state.messageQueue, "accepted");
  try {
    await f.say(confirm, true);
    await f.idle(2);
    const child = f.routes.selected(binding)?.grant.session;
    if (!child || child === f.id) throw Error(`Не создана версия: ${f.sent.at(-1)?.text}`);
    await f.say(confirm, true);
    expect(accepted).toHaveBeenCalledTimes(1);
    expect(accepted.mock.calls[0]?.[0]).toBe(child);
    expect(f.inputs()).toEqual(["Исходное сообщение", content]);
    expect(f.state.log.records(f.id)).toEqual(original);
    expect(f.state.log.children(f.id)).toHaveLength(1);
    expect(f.state.log.channels().latest(binding, child)?.body).toBe(content);
  } finally {
    accepted.mockRestore();
  }
}, 10000);

test("Telegram · /edit не открывает общую очередь после отмены или отзыва истории", async () => {
  const f = await setup();
  await f.say("Исходное сообщение");
  await f.idle(1);
  const a = await f.say("/edit Ошибка");
  await f.click(a, "Отмена");
  await f.click(a, "Отправить");
  const b = await f.say("/edit Обновление");
  await f.state.channels.change({
    action: "projects",
    binding,
    projects: [{ path: f.path, access: "edit", chats: false }],
  });
  await f.click(b, "Отправить");
  expect(f.state.log.children(f.id)).toEqual([]);
  expect(f.local.requests).toHaveLength(1);
  expect(f.snapshot().items).toEqual([]);
});

test("Telegram · очередь и команды общей сессии недоступны в Telegram-only после отзыва истории", async () => {
  const f = await setup();
  const runtime = await f.state.runtimes.get(f.id, f.path);
  const changed: string[] = [];
  runtime.activity.observe(
    {
      id: "actor",
      sessionId: f.id,
      parentId: null,
      childId: null,
      callId: null,
      name: "Закрытый исполнитель",
      dynamic: false,
      background: true,
      status: "running",
      createdAt: 1,
      startedAt: 2,
      endedAt: null,
      steps: 2,
      maxSteps: 9,
    },
    () => changed.push("stop"),
    {
      messages: [{ role: "assistant", text: "Номер локального заказа" }],
      canSend: true,
      send(text) {
        changed.push(text);
        return true;
      },
    },
  );
  expect((await f.say("/agent 1")).text).toContain("Номер локального заказа");
  const prompt = await f.say("/agent 1 Сверь  ещё\nза май");
  expect(prompt.text).toContain("Сверь  ещё\nза май");
  await f.act({ action: "pause" });
  await f.desktop("Локальная реплика");
  await f.state.channels.change({
    action: "projects",
    binding,
    projects: [{ path: f.path, access: "edit", chats: false }],
  });
  const start = f.sent.length;
  await f.click(prompt, "Передать");
  for (const cmd of [
    "/agent",
    "/agent 1",
    "/queue",
    "/edit Текст",
    "/branches",
    "/tools",
    "/model",
    "/profile",
  ]) {
    const message = await f.say(cmd);
    expect(JSON.stringify(message)).not.toMatch(/\/approve |\/edit c|\/queue [a-f\d]{32}/);
  }
  expect(JSON.stringify(f.sent.slice(start))).not.toMatch(
    /Закрытый исполнитель|Номер локального заказа|Локальная реплика/,
  );
  expect(changed).toEqual([]);
  expect(f.local.requests).toHaveLength(0);
  expect(f.isolated.requests).toHaveLength(0);
});

test("Telegram · изолированный limited не может просматривать и менять общую очередь Desktop", async () => {
  const f = await setup();
  await f.act({ action: "pause" });
  await f.desktop("Локальная реплика");
  const action = button(await f.say("/queue"), "Сейчас");
  await f.state.channels.change({ action: "control", binding, control: "limited" });
  setSystemTime(Date.now() + 1100);
  for (const cmd of ["/queue", action]) {
    const reply = await f.say(cmd, cmd === action);
    expect(JSON.stringify(reply)).not.toContain("Локальная реплика");
    expect(
      reply.reply_markup?.inline_keyboard.flat().every((b) => b.callback_data === "/menu") ?? true,
    ).toBe(true);
  }
  expect(f.snapshot().items[0]?.now).toBe(false);
  expect(f.local.requests).toHaveLength(0);
});

test("Telegram · приоритет Telegram сохраняет паузу и порядок сообщений других клиентов", async () => {
  const f = await setup();
  await f.act({ action: "pause" });
  for (const source of ["desktop", "orb", "tui"] as const)
    await f.act({
      action: "send",
      source,
      requestId: crypto.randomUUID(),
      body: { workdir: f.path, content: source },
    });
  const paused = f.snapshot();
  await f.say("Вопрос Telegram");
  await f.idle(1);
  expect(f.snapshot()).toEqual(paused);
  expect(f.sent.map((item) => item.text)).toEqual(["Ответ"]);
  await f.click(await f.say("/queue"), "Возобновить");
  await f.idle(4);
  expect(f.inputs()).toEqual(["Вопрос Telegram", "desktop", "orb", "tui"]);
  expect(f.snapshot().items).toHaveLength(0);
}, 10000);

test("Telegram · во время доставки сохраняет готовый ответ и контекст следующего сообщения", async () => {
  const f = await setup();
  const release = f.holdDelivery();
  try {
    await f.receive("Первый вопрос");
    await until(() => f.state.log.channels().latest(binding, f.id)?.state === "sending");
    await f.receive("Продолжай");
    expect(f.local.requests).toHaveLength(1);
    expect(f.snapshot().items).toMatchObject([{ content: "Продолжай", now: true }]);
  } finally {
    release();
  }
  await f.idle(2);
  expect(f.inputs()).toEqual(["Первый вопрос", "Продолжай"]);
  expect(
    f.local.requests[1]?.messages.filter((m) => m.role === "assistant").map(messageText),
  ).toContain("Ответ");
  expect(f.sent.map((item) => item.text)).toEqual(["Ответ", "Ответ"]);
  expect(f.typing).toHaveLength(2);
  expect(f.typing.every((signal) => signal.aborted)).toBe(true);
}, 10000);

for (const stage of ["lock", "delivery"] as const) {
  test(`Telegram · три сообщения во время ${stage} не меняют порядок и не оставляют старый вопрос на паузе`, async () => {
    const f = await setup();
    await f.act({ action: "pause" });
    await f.desktop("После паузы");
    const paused = f.snapshot();
    const tail = async () => {
      await f.receive("Второй вопрос");
      await f.receive("Третий вопрос");
      expect(
        f
          .snapshot()
          .items.filter((i) => i.source === "telegram")
          .map((i) => i.content),
      ).toEqual(["Второй вопрос", "Третий вопрос"]);
    };
    if (stage === "lock") {
      const runtime = await f.state.runtimes.get(f.id, f.path);
      await runtime.lock.run(async () => {
        await f.receive("Первый вопрос");
        await tail();
      });
    } else {
      const release = f.holdDelivery();
      try {
        await f.receive("Первый вопрос");
        await until(() => f.state.log.channels().latest(binding, f.id)?.state === "sending");
        await tail();
      } finally {
        release();
      }
    }
    const expected =
      stage === "lock"
        ? ["Второй вопрос", "Третий вопрос"]
        : ["Первый вопрос", "Второй вопрос", "Третий вопрос"];
    await f.idle(expected.length);
    expect(f.inputs()).toEqual(expected);
    expect(f.sent.map((r) => r.text)).toEqual(expected.map(() => "Ответ"));
    expect(f.snapshot()).toEqual(paused);
    await f.act({ action: "resume" });
    await f.idle(expected.length + 1);
    expect(f.inputs()).toEqual([...expected, "После паузы"]);
  }, 10000);
}

test("Telegram · отзыв истории во время проверки нового контекста не возобновляет локальную очередь", async () => {
  const f = await setup();
  await f.act({ action: "pause" });
  await f.desktop("Локальный вопрос");
  const rt = await f.state.runtimes.get(f.id, f.path);
  rt.setAccess("auto");
  await f.act({ action: "resume" });
  await f.settle();
  expect(f.snapshot().paused).toBe(true);
  const list = await f.say("/queue");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const get = spyOn(f.state.runtimes, "get").mockImplementationOnce(async () => {
    entered.resolve();
    await release.promise;
    return rt;
  });
  try {
    const result = f.receive(button(list, "Возобновить"), true);
    await entered.promise;
    await f.state.channels.change({
      action: "projects",
      binding,
      projects: [{ path: f.path, access: "edit", chats: false }],
    });
    release.resolve();
    await result;
    await f.settle();
    expect(f.snapshot().paused).toBe(true);
    expect(f.local.requests).toHaveLength(0);
  } finally {
    release.resolve();
    get.mockRestore();
  }
});

test("Telegram · новый текст прерывает ожидание решения и отправляется без кнопки один раз", async () => {
  const f = await setup("edit", true, true);
  await f.receive("Подготовь черновик");
  await until(() => f.state.manager.get(f.id)?.status === "waiting");
  const previous = f.state.manager.get(f.id);
  await f.receive("Нет, новая  задача");
  await f.idle(2);
  expect(previous?.status).toBe("cancelled");
  expect(f.inputs()).toEqual(["Подготовь черновик", "Нет, новая  задача"]);
  expect(JSON.stringify(f.sent)).not.toMatch(/в очереди|Отправить сейчас|Задача остановлена/);
  expect(f.typing.length).toBeGreaterThanOrEqual(2);
  expect(f.typing.every((signal) => signal.aborted)).toBe(true);
  expect(f.snapshot().items).toEqual([]);
  expect(f.sent.filter((r) => r.text === "Ответ")).toHaveLength(1);
}, 10000);

test("Telegram · новый ввод прерывает подтверждение даже с ожидающим срочным сообщением", async () => {
  const f = await setup("edit", true, true);
  f.state.runtimes.finishing.add(f.id);
  try {
    await f.receive("Подготовь черновик");
    await f.receive("Второй вопрос");
  } finally {
    f.state.runtimes.finishing.delete(f.id);
    f.state.channels.wakeQueue();
  }
  await until(() => f.state.manager.get(f.id)?.status === "waiting");
  const active = f.state.manager.get(f.id);
  try {
    expect(f.snapshot().items).toMatchObject([{ content: "Второй вопрос", now: true }]);
    await f.receive("Новый  вопрос");
    await until(() => active?.finished != null, 1500);
    expect(active?.status).toBe("cancelled");
    await f.idle(3);
    expect(f.inputs()).toEqual(["Подготовь черновик", "Второй вопрос", "Новый  вопрос"]);
    expect(f.snapshot()).toMatchObject({ items: [], paused: false });
    expect(f.sent.filter((r) => r.text === "Ответ")).toHaveLength(2);
  } finally {
    f.state.manager.cancel(f.id);
  }
});

test("Telegram · в Личном с доступом к истории владелец прерывает ход Desktop", async () => {
  const f = await setup();
  f.routes.configure(binding, [], "all");
  f.routes.select(binding, "0");
  const grant = f.routes.selected(binding)?.grant;
  if (!grant?.chatVersion) throw Error("Нет доступа к Личному");
  const id = f.state.log.create(toAbsPath(grant.path), { title: "Личное" });
  expect(f.routes.chooseTask(binding, id, grant.chatVersion)).toBe(true);
  const model = holdModel(f.local);
  try {
    await f.state.messageQueue.act(id, {
      action: "send",
      source: "desktop",
      requestId: crypto.randomUUID(),
      body: { workdir: grant.path, content: "С компьютера" },
    });
    await model.started;
    const active = f.state.manager.get(id);
    expect(active?.telegram).toBeFalsy();
    await f.receive("С телефона");
    await until(() => active?.finished != null, 1500);
    await until(() => f.sent.length > 0);
    await f.state.channels.settled();
    expect(active?.status).toBe("cancelled");
    expect(f.inputs()).toEqual(["С телефона"]);
    expect(f.sent.map((r) => r.text)).toEqual(["Ответ"]);
    expect(f.state.log.channels().latest(binding, id)?.body).toBe("С телефона");
  } finally {
    model.restore();
    f.state.manager.cancel(id);
  }
});

test("Telegram · документ прерывает локальный ход с правом правки, данные и подпись приняты один раз", async () => {
  const f = await setup("edit", true, true);
  await f.localTurn("Черновик с компьютера");
  const previous = f.state.manager.get(f.id);
  expect(previous?.status).toBe("waiting");
  const event = {
    binding,
    id: "urgent-csv",
    at: Date.now(),
    text: "Проверь  продажи\nв Орле",
    attachment: { kind: "document" as const, fileId: "units", name: "units.csv" },
  };
  await f.state.channels.receive(event);
  await f.state.channels.receive(event);
  await f.idle(2);
  expect(previous?.status).toBe("cancelled");
  expect(f.downloads()).toBe(1);
  expect(f.state.log.channels().latest(binding, f.id)).toMatchObject({
    body: event.text,
    state: "sent",
  });
  expect(f.inputs()[1]).toContain(event.text);
  expect(f.inputs()[1]).toContain("Orel");
  expect(f.inputs()[1]).toContain("82");
  expect(f.state.materials.list(f.id).inputs).toHaveLength(1);
  expect(f.state.materials.list(f.id).draft).toEqual([]);
  expect(f.snapshot().items).toEqual([]);
  expect(f.sent.map((r) => r.text)).toEqual(["Ответ"]);
}, 10000);

test("Telegram · загруженный CSV при удержании lock не теряется за двумя быстрыми сообщениями", async () => {
  const f = await setup();
  await f.act({ action: "pause" });
  await f.desktop("После паузы");
  const paused = f.snapshot();
  const rt = await f.state.runtimes.get(f.id, f.path);
  await rt.lock.run(async () => {
    await f.state.channels.receive({
      binding,
      id: "held-csv",
      at: Date.now(),
      text: "Сводка продаж",
      attachment: { kind: "document", fileId: "units", name: "units.csv" },
    });
    await until(() => f.state.log.channels().latest(binding, f.id)?.state === "starting");
    expect(f.state.materials.list(f.id).draft).toHaveLength(1);
    await f.receive("Назови город");
    await f.receive("И количество");
  });
  await f.idle(3);
  expect(f.inputs()[0]).toContain("Сводка продаж");
  expect(f.inputs()[0]).toContain("Orel");
  expect(f.inputs().slice(1)).toEqual(["Назови город", "И количество"]);
  expect(f.downloads()).toBe(1);
  expect(f.state.materials.list(f.id).inputs).toHaveLength(1);
  expect(f.state.materials.list(f.id).draft).toEqual([]);
  expect(f.snapshot()).toEqual(paused);
  expect(f.sent.map((r) => r.text)).toEqual(["Ответ", "Ответ", "Ответ"]);
}, 10000);

test("Telegram · /stop во время смены запроса отменяет новый ввод, сохраняя паузу компьютера", async () => {
  const f = await setup();
  await f.act({ action: "pause" });
  await f.desktop("Позже");
  const paused = f.snapshot();
  const runtime = await f.state.runtimes.get(f.id, f.path);
  await runtime.lock.run(async () => {
    await f.receive("Первый");
    await f.receive("Второй");
    await f.receive("/stop");
  });
  await f.state.channels.settled();
  await f.settle();
  expect(f.sent.map((r) => r.text)).toEqual(["Задача отменена."]);
  expect(f.local.requests).toHaveLength(0);
  expect(f.snapshot()).toEqual(paused);
});

test("Telegram · /stop по номеру снимает только выбранное сообщение серии", async () => {
  const f = await setup();
  await f.act({ action: "pause" });
  await f.desktop("Позже");
  const paused = f.snapshot();
  const runtime = await f.state.runtimes.get(f.id, f.path);
  await runtime.lock.run(async () => {
    await f.receive("Первый");
    await f.receive("Второй");
    await f.receive("Третий");
    const second = f.snapshot().items.find((item) => item.content === "Второй");
    if (!second) throw Error("Нет второго сообщения");
    await f.receive(`/stop ${second.id}`);
  });
  await f.idle(1);
  expect(f.inputs()).toEqual(["Третий"]);
  expect(f.snapshot()).toEqual(paused);
});

test("Telegram · изменение подписи бережёт вложение, очистка с Desktop удаляет непринятый черновик", async () => {
  const f = await setup();
  await f.act({ action: "pause" });
  await f.defer(() =>
    f.state.channels.receive({
      binding,
      id: "csv",
      at: Date.now(),
      text: "Сводка",
      attachment: { kind: "document", fileId: "units", name: "units.csv" },
    }),
  );
  const item = f.snapshot().items[0];
  if (!item) throw Error("Нет записи с вложением");
  expect(item.attachments).toBe(1);
  const original = f.state.materials.list(f.id).draft;
  expect(original).toHaveLength(1);
  await f.click(await f.say("/queue"), "Изменить");
  await f.say(`/queue edit ${item.id} Итог за май`);
  expect(f.snapshot().items).toEqual([{ ...item, content: "Итог за май" }]);
  expect(f.state.materials.list(f.id).draft).toEqual(original);
  await f.act({ action: "clear" });
  expect(f.state.materials.list(f.id).draft).toEqual([]);
  expect(f.local.requests).toHaveLength(0);
});

test("Telegram · /edit повторно отправляет CSV только в новой версии без второго скачивания", async () => {
  const f = await setup();
  await f.state.channels.receive({
    binding,
    id: "rows",
    at: Date.now(),
    text: "Данные",
    attachment: { kind: "document", fileId: "units", name: "units.csv" },
  });
  await f.state.channels.settled();
  await f.idle(1);
  const prompt = await f.say("/edit Выдели города");
  await f.click(prompt, "Отправить");
  await f.settle();
  await f.state.channels.settled();
  const child = f.state.log.children(f.id)[0];
  if (!child) throw Error(f.sent.at(-1)?.text);
  expect(f.local.requests).toHaveLength(2);
  expect(JSON.stringify(f.local.requests[1]?.messages)).toContain("Orel");
  expect(f.state.materials.list(f.id).inputs).toHaveLength(1);
  expect(f.state.materials.list(child.id).inputs).toHaveLength(1);
  expect(f.downloads()).toBe(1);
  expect(f.state.materials.list(child.id).draft).toEqual([]);
}, 10000);

test("Telegram · прежнее «Возобновить» не подтверждает другую причину паузы или очередную смену модели", async () => {
  const f = await setup();
  await f.act({ action: "pause" });
  await f.desktop("Текст со старой моделью");
  const paused = await f.say("/queue");
  const runtime = await f.state.runtimes.get(f.id, f.path);
  await runtime.switchModel("fake-second");
  await f.act({ action: "resume" });
  await f.settle();
  const reason = f.snapshot().reason;
  expect(reason).toContain("модель");
  expect((await f.click(paused, "Возобновить")).text).toContain("изменились");
  const warning = await f.say("/queue");
  await runtime.switchModel("fake-third");
  expect(f.snapshot().reason).toBe(reason);
  expect((await f.click(warning, "Возобновить")).text).toContain("изменились");
  expect(f.snapshot().paused).toBe(true);
  expect(f.local.requests).toHaveLength(0);
  await f.click(await f.say("/queue"), "Возобновить");
  await f.idle(1);
  expect(f.inputs()).toEqual(["Текст со старой моделью"]);
}, 10000);

test("Telegram · повторная пауза с той же моделью, но другой причиной требует новой кнопки", async () => {
  const f = await setup();
  await f.act({ action: "pause" });
  await f.desktop("Сохрани");
  const before = await f.say("/queue");
  f.state.messageQueue.changed(f.id, true);
  await f.settle();
  expect(f.snapshot().reason).toContain("ошибк");
  expect((await f.click(before, "Возобновить")).text).toContain("изменились");
  expect(f.snapshot().paused).toBe(true);
  expect(f.local.requests).toHaveLength(0);
});

for (const restriction of ["read", "limited", "без истории"] as const) {
  const restricted = async (approval = false) => {
    const f = await setup(
      restriction === "read" ? "read" : "edit",
      restriction !== "без истории",
      approval,
    );
    if (restriction === "limited") {
      await f.state.channels.change({ action: "control", binding, control: "limited" });
      setSystemTime(Date.now() + 1100);
    }
    return f;
  };
  test(`Telegram · ${restriction} прерывает свой запрос без карточки`, async () => {
    const f = await restricted();
    const provider = restriction === "read" ? f.local : f.isolated;
    const model = holdModel(provider);
    try {
      await f.receive("Первый вопрос");
      await model.started;
      const previous = f.state.manager.get(f.id);
      await f.receive("Продолжай");
      await until(() => f.sent.length > 0);
      await f.state.channels.settled();
      expect(previous?.status).toBe("cancelled");
      expect(provider.requests).toHaveLength(1);
      const last = provider.requests[0]?.messages.at(-1);
      expect(last && messageText(last)).toBe("Продолжай");
      expect(f.sent.map((r) => r.text)).toEqual([
        restriction === "read" ? "Ответ" : "Только Telegram",
      ]);
      expect(f.typing.every((signal) => signal.aborted)).toBe(true);
    } finally {
      model.restore();
      f.state.manager.cancel(f.id);
    }
  });
  test(`Telegram · ${restriction} не прерывает локальный ход даже с глобальным interrupt`, async () => {
    const f = await restricted(true);
    await f.mode("interrupt");
    await f.localTurn("Черновик с компьютера");
    const active = f.state.manager.get(f.id);
    expect(active?.status).toBe("waiting");
    expect(active?.telegram).toBeFalsy();
    try {
      await f.receive("Вопрос только на чтение");
      await f.state.channels.settled();
      expect(f.sent).toEqual([]);
      expect(f.typing).toHaveLength(0);
      const pending = f.state.log.channels().queue(binding);
      expect(pending).toMatchObject([{ session: f.id, body: "Вопрос только на чтение", now: 0 }]);
      const job = pending[0];
      if (!job) throw Error("Нет принятого сообщения");
      await f.say(`/stop ${job.seq}`);
      expect(f.state.log.channels().queue(binding)).toHaveLength(0);
      expect(f.state.manager.get(f.id)).toBe(active);
      expect(active?.status).toBe("waiting");
      expect(f.local.requests).toHaveLength(1);
      expect(f.isolated.requests).toHaveLength(0);
    } finally {
      f.state.manager.cancel(f.id);
      await f.state.manager.wait(f.id);
    }
  }, 10000);
}

test("Telegram · после смены модели ожидающее сообщение TG требует проверки и нового возобновления", async () => {
  const f = await setup();
  await f.act({ action: "pause" });
  const original = "Разбери  документ\nпо разделам";
  await f.defer(() => f.receive(original));
  const queued = f.snapshot().items[0];
  if (!queued) throw Error("Сообщение Telegram не попало в очередь");
  expect(queued).toMatchObject({ source: "telegram", content: original, now: false });
  const before = await f.say("/queue");
  const runtime = await f.state.runtimes.get(f.id, f.path);
  await runtime.switchModel("fake-updated");
  expect((await f.click(before, "Возобновить")).text).toContain("изменились");
  const attempt = await f.click(await f.say("/queue"), "Возобновить");
  await f.settle();
  expect(f.snapshot().paused).toBe(true);
  expect(f.snapshot().reason).toContain("модель");
  expect(attempt.text).toContain("модель");
  expect(f.snapshot().items).toEqual([queued]);
  expect(f.local.requests).toHaveLength(0);
  expect((await f.click(before, "Возобновить")).text).toContain("изменились");
  await f.click(attempt, "Возобновить");
  await f.idle(1);
  expect(f.inputs()).toEqual([original]);
  expect(f.snapshot().items).toEqual([]);
  expect(f.sent.filter((r) => r.text === "Ответ")).toHaveLength(1);
}, 10000);

test("Telegram · смена модели во время ожидания блокировки возвращает сообщение на проверку", async () => {
  const f = await setup();
  const rt = await f.state.runtimes.get(f.id, f.path);
  const gate = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const pending = rt.lock.run(async () => {
    ready.resolve();
    await gate.promise;
    await rt.switchModel("fake-after-lock");
  });
  await ready.promise;
  try {
    await f.receive("До смены модели");
  } finally {
    gate.resolve();
    await pending;
  }
  await f.state.channels.settled();
  await f.settle();
  expect(f.local.requests).toHaveLength(0);
  expect(f.snapshot().items[0]?.content).toBe("До смены модели");
  expect(f.snapshot().paused).toBe(true);
});
test("Telegram · при ошибке фиксации контекста повторное пробуждение не запускает сообщение", async () => {
  const f = await setup();
  const key = spyOn(f.state.messageQueue, "contextKey").mockImplementationOnce(() => {
    throw Error("Ошибка конфигурации");
  });
  try {
    expect((await f.say("Новая задача")).text).toContain("проверить настройки");
  } finally {
    key.mockRestore();
  }
  f.state.channels.wakeQueue();
  await f.settle();
  await f.state.channels.settled();
  expect(f.local.requests).toHaveLength(0);
  expect(f.snapshot().items).toEqual([]);
});

for (const removal of ["none", "desktop", "telegram"] as const) {
  test(`Telegram · приоритет после afterTurn отменённого хода · снятие первого сообщения через ${removal}`, async () => {
    const f = await setup("edit", true, true);
    await f.desktop("Черновик");
    await until(() => f.state.manager.get(f.id)?.status === "waiting");
    const previous = f.state.manager.get(f.id);
    const runtime = await f.state.runtimes.get(f.id, f.path);
    const afterTurn = runtime.afterTurn.bind(runtime);
    const release = Promise.withResolvers<void>();
    const blocked = spyOn(runtime, "afterTurn").mockImplementationOnce(async (scheduled) => {
      await release.promise;
      await afterTurn(scheduled);
    });
    try {
      expect(f.state.manager.cancel(f.id)).toBe(true);
      await until(() => blocked.mock.calls.length === 1);
      expect(previous?.status).toBe("cancelled");
      if (removal !== "none") await f.receive("Отменить меня");
      await f.receive("Новый вопрос");
      if (removal !== "none") {
        const first = f.snapshot().items[0];
        if (first?.content !== "Отменить меня") throw Error("Неверный порядок");
        if (removal === "desktop") await f.act({ action: "remove", id: first.id });
        else await f.receive(`/stop ${first.id}`);
      }
      expect(f.snapshot().items).toMatchObject([{ content: "Новый вопрос", now: true }]);
    } finally {
      release.resolve();
      blocked.mockRestore();
    }
    await f.settle();
    expect(f.snapshot().paused).toBe(false);
    await f.idle(2);
    expect(f.inputs()).toEqual(["Черновик", "Новый вопрос"]);
    expect(f.sent.map((r) => r.text)).toEqual(
      removal === "telegram" ? ["Задача отменена.", "Ответ"] : ["Ответ"],
    );
    expect(f.snapshot().items).toEqual([]);
  }, 10000);
}

test("Telegram · серия сообщений прерывает ход и оставляет очередь Desktop без паузы", async () => {
  const f = await setup("edit", true, true);
  const initial = f.snapshot();
  expect(initial.paused).toBe(false);
  await f.desktop("Черновик");
  await until(() => f.state.manager.get(f.id)?.status === "waiting");
  const previous = f.state.manager.get(f.id);
  // Оба сообщения поступают до завершения отмены одного и того же хода.
  await Promise.all([f.receive("Первый вопрос"), f.receive("Второй вопрос")]);
  await f.idle(3);
  expect(previous?.status).toBe("cancelled");
  expect(f.inputs()).toEqual(["Черновик", "Первый вопрос", "Второй вопрос"]);
  expect(f.sent.map((r) => r.text)).toEqual(["Ответ", "Ответ"]);
  expect(f.snapshot()).toEqual(initial);

  await f.desktop("Дальше с компьютера");
  await f.idle(4);
  expect(f.inputs()).toEqual(["Черновик", "Первый вопрос", "Второй вопрос", "Дальше с компьютера"]);
  expect(f.snapshot()).toEqual(initial);
}, 10000);
