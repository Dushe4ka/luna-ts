import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FetchLike } from "@luna/core";
import { ChannelStatus } from "@luna/protocol";
import { botCommands } from "../src/channels/menu.ts";
import { Telegram, type TelegramEvent } from "../src/channels/telegram.ts";
import { TelegramApi } from "../src/channels/telegram-api.ts";
import { TelegramStore } from "../src/channels/telegram-store.ts";

const TOKEN = "123:fake_token_only_for_tests";
const OWNER = 5_123_456_789;
const DATE = 1_700_000_000;
const ok = (result: unknown) => Response.json({ ok: true, result });
const badEdit = (description: string) =>
  Response.json(
    { ok: false, error_code: 400, description: `Bad Request: ${description}` },
    { status: 400 },
  );
const fail = (code: number, retryAfter = 1) =>
  Response.json(
    {
      ok: false,
      error_code: code,
      description: TOKEN,
      parameters: { retry_after: retryAfter },
    },
    { status: code },
  );

function message(update_id: number, text: string, id = OWNER, chat = id, type = "private") {
  return {
    update_id,
    message: {
      message_id: 4,
      date: DATE,
      from: { id, username: "owner", is_bot: false },
      chat: { type, id: chat },
      text,
    },
  };
}
function button(update_id: number, from = OWNER, chat = OWNER, message_id = 5) {
  return {
    update_id,
    callback_query: {
      id: "button-id",
      from: { id: from },
      data: "/tasks",
      message: {
        message_id,
        chat: { id: chat, type: "private" },
        from: { id: 123, is_bot: true },
        date: DATE,
      },
    },
  };
}

function decision(id: number, data: string, rows = [[data]]) {
  const { callback_query } = button(id, OWNER, OWNER, id + 10);
  return {
    update_id: id,
    callback_query: {
      ...callback_query,
      data,
      id: `cb-${id}`,
      message: {
        ...callback_query.message,
        reply_markup: {
          inline_keyboard: rows.map((row) =>
            row.map((callback_data) => ({ text: "Кнопка", callback_data })),
          ),
        },
      },
    },
  };
}

async function until(condition: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Не дождались события Telegram");
    await Bun.sleep(5);
  }
}

type Call = {
  method: string;
  body: Record<string, unknown>;
  signal: AbortSignal;
  init: RequestInit;
};
type Poll = Call & { reply: (response: Response) => void };
type Options = ConstructorParameters<typeof Telegram>[0];
const fixtures: BotFixture[] = [];

class BotFixture {
  readonly root = mkdtempSync(join(tmpdir(), "luna-telegram-"));
  readonly env = { XDG_CONFIG_HOME: this.root };
  readonly dir = join(this.root, "luna", "telegram");
  readonly channels: Telegram[] = [];
  readonly calls: Call[] = [];
  readonly polls: Poll[] = [];
  readonly messages: TelegramEvent[] = [];
  readonly revoked: string[] = [];
  online = true;
  checks = 0;
  receive: Options["onMessage"] = async (event) => {
    this.messages.push(event);
  };
  respond?: (call: Call) => Response | Promise<Response> | undefined;

  constructor() {
    fixtures.push(this);
  }

  readonly fetch: FetchLike = async (url, init) => {
    const path = new URL(url);
    if (
      path.origin !== "https://api.telegram.org" ||
      !/^\/bot(?:123|456):fake_/.test(path.pathname) ||
      !init.signal
    )
      throw new Error("Лишний запрос");
    const call = {
      method: path.pathname.split("/").at(-1) ?? "",
      body:
        init.body instanceof FormData
          ? { chat_id: init.body.get("chat_id"), document: init.body.get("document") }
          : JSON.parse(String(init.body)),
      signal: init.signal,
      init,
    };
    this.calls.push(call);
    const custom = this.respond?.(call);
    if (custom) return custom;
    switch (call.method) {
      case "getMe":
        return ok({ id: 123, is_bot: true, username: "luna_test_bot" });
      case "getWebhookInfo":
        return ok({ url: "" });
      case "getUpdates":
        return new Promise<Response>((resolve, reject) => {
          this.polls.push({ ...call, reply: resolve });
          call.signal.addEventListener("abort", () => reject(new Error(TOKEN)), { once: true });
        });
      case "answerCallbackQuery":
      case "setMyCommands":
      case "setChatMenuButton":
      case "sendChatAction":
        return ok(true);
      case "editMessageReplyMarkup":
      case "editMessageText":
        return ok({ message_id: call.body.message_id });
      case "sendMessage":
        return ok({ message_id: 50 });
      default:
        throw new Error("Лишний метод");
    }
  };

  create(closed = false, hooks: Pick<Options, "onReady" | "onPair"> = {}): Telegram {
    const bot = new Telegram({
      ...hooks,
      env: this.env,
      closed,
      allowed: () => {
        this.checks++;
        return this.online;
      },
      onMessage: (event) => this.receive(event),
      onRevoke: (id) => this.revoked.push(id),
      fetch: this.fetch,
    });
    this.channels.push(bot);
    return bot;
  }

  async setup(bot: Telegram): Promise<string> {
    const status = ChannelStatus.parse(await bot.change({ action: "setup", token: TOKEN }));
    expect(status.state).toBe("pairing");
    expect(status.link).toMatch(/^https:\/\/t\.me\/luna_test_bot\?start=[\w-]{20,64}$/);
    expect(status.expiresAt).toBeGreaterThan(Date.now());
    expect(JSON.stringify(status)).not.toContain(TOKEN);
    return new URL(status.link ?? "").searchParams.get("start") ?? "";
  }

  async poll(): Promise<Poll> {
    await until(() => this.polls.some((p) => !p.signal.aborted));
    const poll = this.polls.findLast((p) => !p.signal.aborted);
    if (!poll) throw new Error("Нет опроса");
    return poll;
  }

  async connect(bot: Telegram, start = 1, owner = OWNER) {
    const code = await this.setup(bot);
    (await this.poll()).reply(ok([message(start, `/start ${code}`, owner)]));
    await until(() => bot.status().state === "confirm");
    const result = await bot.change({ action: "confirm", account: bot.status().account ?? "" });
    expect(result.state).toBe("connected");
    if (!result.binding) throw new Error("Нет привязки");
    return result.binding;
  }

  sends() {
    return this.calls.filter((c) => c.method === "sendMessage");
  }

  edits() {
    return this.calls.filter((c) => c.method === "editMessageText");
  }

  menu() {
    return this.calls.filter(
      (c) => c.method === "setMyCommands" || c.method === "setChatMenuButton",
    );
  }

  actions() {
    return this.calls.filter((c) => c.method === "sendChatAction");
  }

  dispose() {
    for (const bot of this.channels) bot.stop();
    rmSync(this.root, { recursive: true, force: true });
  }
}

afterEach(() => {
  for (const f of fixtures.splice(0)) f.dispose();
});

test("до старта нет I/O, без токена нет таймеров и запросов, closed и offline скрывают канал", async () => {
  const f = new BotFixture();
  const idle = f.create();
  expect(idle.status()).toEqual({ state: "off", projects: [] });
  expect(f.checks).toBe(0);
  idle.start();
  idle.stop();
  for (const closed of [true, false]) {
    f.online = closed;
    const bot = f.create(closed);
    bot.start();
    expect(bot.status()).toEqual({ state: "closed", projects: [] });
    for (const action of ["pair", "test", "enable", "unlink", "disable"] as const)
      expect((await bot.change({ action })).state).toBe("closed");
    expect((await bot.change({ action: "setup", token: TOKEN })).state).toBe("closed");
    expect(await bot.send("binding", "key", "text")).toBe("failed");
    await bot.typing("binding", new AbortController().signal);
    bot.stop();
  }
  expect(f.calls).toHaveLength(0);
  expect(readdirSync(f.root)).toEqual([]);
});

test("меню только для личного чата после подтверждения, включения и успешной проверки при старте", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const code = await f.setup(bot);
  (await f.poll()).reply(ok([message(1, `/start ${code}`)]));
  await until(() => bot.status().state === "confirm");
  expect(f.menu()).toEqual([]);
  const confirmed = await bot.change({ action: "confirm", account: bot.status().account ?? "" });
  expect(confirmed.state).toBe("connected");
  await until(() => f.menu().length === 2);
  const [commands, button] = f.menu();
  expect(commands?.body).toEqual({
    commands: botCommands,
    scope: { type: "chat", chat_id: OWNER },
  });
  expect(button?.body).toEqual({ chat_id: OWNER, menu_button: { type: "commands" } });
  const poll = await f.poll();
  poll.reply(ok([message(2, "/menu")]));
  await until(() => f.polls.at(-1) !== poll);
  bot.start();
  await bot.change({ action: "disable" });
  bot.stop();
  bot.start();
  expect(f.menu()).toHaveLength(2);
  await bot.change({ action: "enable" });
  await until(() => f.menu().length === 4);
  bot.stop();
  const verifying = Promise.withResolvers<Response>();
  f.respond = (c) => (c.method === "getWebhookInfo" ? verifying.promise : undefined);
  bot.start();
  await until(() => f.calls.at(-1)?.method === "getWebhookInfo");
  expect(f.menu()).toHaveLength(4);
  await bot.typing(confirmed.binding ?? "", new AbortController().signal);
  expect(f.actions()).toEqual([]);
  verifying.resolve(ok({ url: "" }));
  await until(() => f.menu().length === 6);
  expect(f.menu().map((c) => c.body)).toEqual(Array(3).fill([commands?.body, button?.body]).flat());
});

test("проверка связи всегда даёт владельцу кнопку Меню, само сопряжение не создаёт сообщений", async () => {
  const f = new BotFixture();
  const bot = f.create();
  await f.connect(bot);
  await Bun.sleep(0);
  expect(f.sends()).toHaveLength(0);
  expect((await bot.change({ action: "test" })).error).toBeUndefined();
  expect(f.sends().map((c) => c.body)).toEqual([
    {
      chat_id: OWNER,
      text: "Luna подключена к Telegram.",
      link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: [[{ text: "Меню", callback_data: "/menu" }]] },
    },
  ]);
});

for (const [method, code, notice] of [
  ["setMyCommands", 401, "список команд"],
  ["setChatMenuButton", 429, "кнопку меню"],
] as const) {
  test(`проверка сообщает о сбое ${method} без секрета, команда /menu работает`, async () => {
    const f = new BotFixture();
    const bot = f.create();
    f.respond = (c) => (c.method === method ? fail(code, 3600) : undefined);
    const binding = await f.connect(bot);
    await Bun.sleep(0);
    const state = await bot.change({ action: "test" });
    expect(state).toMatchObject({ state: "connected", binding });
    expect(state.error).toBeUndefined();
    const payload = f.sends()[0]?.body;
    expect(payload?.text).toContain(notice);
    expect(payload?.text).toContain("/menu");
    expect(JSON.stringify(payload)).not.toContain(TOKEN);
    expect(payload?.reply_markup).toEqual({
      inline_keyboard: [[{ text: "Меню", callback_data: "/menu" }]],
    });
    (await f.poll()).reply(ok([decision(2, "/menu")]));
    await until(() => f.messages.length === 1);
    expect(f.messages[0]).toMatchObject({ text: "/menu", menuMessage: 12, binding });
    expect(f.menu()).toHaveLength(2);
  });
}

test("при успехе фонового повтора из тестового сообщения исчезает предупреждение", async () => {
  const f = new BotFixture();
  const bot = f.create();
  let attempts = 0;
  f.respond = (c) => (c.method === "setMyCommands" && ++attempts === 1 ? fail(502) : undefined);
  await f.connect(bot);
  await Bun.sleep(0);
  await bot.change({ action: "test" });
  expect(f.sends()[0]?.body.text).toContain("список команд");
  await until(() => attempts === 2);
  await bot.change({ action: "test" });
  expect(f.sends()[1]?.body.text).toBe("Luna подключена к Telegram.");
  expect(f.menu().filter((c) => c.method === "setChatMenuButton")).toHaveLength(1);
});

for (const [code, delays] of [
  [401, [300, 300, 300, 1800]],
  [429, [3600, 3600, 3600, 3600]],
  [502, [1, 30, 300, 1800]],
] as const) {
  test(`регистрация меню после ${code} ограничена пятью попытками и соблюдает паузы`, async () => {
    const f = new BotFixture();
    const controller = new AbortController();
    let attempts = 0;
    let time = Date.now();
    const now = spyOn(Date, "now").mockImplementation(() => time);
    const waits: number[] = [];
    try {
      const api = new TelegramApi(
        f.fetch,
        () => true,
        async (ms) => {
          waits.push(ms / 1000);
          time += ms;
          if (waits.length > 4) controller.abort();
        },
      );
      f.respond = (c) => {
        if (c.method !== "setMyCommands") return;
        attempts++;
        if (code === 502 && attempts === 5) return ok(true);
        return fail(code, 3600);
      };
      const menu = api.installMenu(TOKEN, OWNER, controller.signal);
      await Bun.sleep(0);
      expect(waits).toEqual([...delays]);
      expect(attempts).toBe(5);
      expect(f.menu().filter((c) => c.method === "setChatMenuButton")).toHaveLength(1);
      expect(menu.setMyCommands).toBe(code === 502 ? "ready" : "failed");
      expect(menu.setChatMenuButton).toBe("ready");
      expect(api.retryAt(TOKEN)).toBe(0);
    } finally {
      controller.abort();
      now.mockRestore();
    }
  });
}

test("незавершённая настройка меню не блокирует опрос, отправку и отменяется при отключении", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const pending = Promise.withResolvers<Response>();
  f.respond = ({ method }) => (method.startsWith("set") ? pending.promise : undefined);
  await f.connect(bot);
  const poll = await f.poll();
  poll.reply(ok([message(2, "проверка")]));
  await until(() => f.messages.length === 1);
  expect((await bot.change({ action: "test" })).state).toBe("connected");
  expect(f.sends()[0]?.body.text).toContain("пока не подтвердил");
  expect(f.sends()[0]?.body.reply_markup).toEqual({
    inline_keyboard: [[{ text: "Меню", callback_data: "/menu" }]],
  });
  expect(f.menu()).toHaveLength(2);
  await bot.change({ action: "disable" });
  expect(f.menu().every((c) => c.signal.aborted)).toBe(true);
  pending.reject(new Error(TOKEN));
  expect(bot.status().state).toBe("disabled");
});

test("изменение политики во время регистрации меню отменяет дальнейшие запросы", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const binding = await f.connect(bot);
  bot.stop();
  const before = f.calls.length;
  f.respond = ({ method }) => {
    if (method === "setMyCommands") f.online = false;
    return undefined;
  };
  bot.start();
  await until(() => !f.online);
  expect(bot.status().state).toBe("closed");
  await bot.typing(binding, new AbortController().signal);
  expect(f.calls.slice(before).map((c) => c.method)).toEqual([
    "getMe",
    "getWebhookInfo",
    "setMyCommands",
  ]);
  expect(f.menu().at(-1)?.signal.aborted).toBe(true);
  f.respond = () => undefined;
  f.online = true;
  bot.start();
  await f.poll();
  expect(bot.verifiedBinding()).toBe(binding);
  expect(
    f
      .menu()
      .slice(-2)
      .map((c) => c.method),
  ).toEqual(["setMyCommands", "setChatMenuButton"]);
});

test("429 меню не блокирует чат, повторяется только неуспешный метод и сохраняется пауза", async () => {
  const f = new BotFixture();
  const bot = f.create();
  let attempted = 0;
  f.respond = ({ method }) =>
    method === "setChatMenuButton" && ++attempted === 1 ? fail(429, 1) : undefined;
  const start = performance.now();
  const binding = await f.connect(bot);
  await Bun.sleep(10);
  expect(await bot.send(binding, "key", "ответ")).toBe("sent");
  const poll = await f.poll();
  poll.reply(ok([message(2, "отправить")]));
  await until(() => f.polls.at(-1) !== poll);
  expect(f.menu()).toHaveLength(2);
  await until(() => attempted === 2);
  expect(performance.now() - start).toBeGreaterThanOrEqual(980);
  expect(f.menu().map((c) => c.method)).toEqual([
    "setMyCommands",
    "setChatMenuButton",
    "setChatMenuButton",
  ]);
  expect(bot.status().state).toBe("connected");
});

test("отзыв останавливает повтор меню, новая привязка регистрирует команды только новому владельцу", async () => {
  const f = new BotFixture();
  const bot = f.create();
  f.respond = ({ method }) => (method === "setMyCommands" ? fail(502) : undefined);
  const old = await f.connect(bot);
  await Bun.sleep(10);
  await bot.change({ action: "unlink" });
  f.respond = () => undefined;
  const current = await f.connect(bot, 2, 42);
  await bot.typing(old, new AbortController().signal);
  await bot.typing(current, new AbortController().signal);
  await Bun.sleep(1100);
  expect(f.menu().map((c) => c.body.scope ?? c.body.chat_id)).toEqual([
    { type: "chat", chat_id: OWNER },
    OWNER,
    { type: "chat", chat_id: 42 },
    42,
  ]);
  expect(f.actions().map((c) => c.body)).toEqual([{ chat_id: 42, action: "typing" }]);
});

test("typing одиночный, не делит очередь и лимиты с сообщениями, допускает недоступный метод", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const binding = await f.connect(bot);
  const signal = new AbortController().signal;
  const held = Promise.withResolvers<Response>();
  f.respond = ({ method }) =>
    method === "sendMessage" ? held.promise : method === "sendChatAction" ? fail(404) : undefined;
  const sending = bot.send(binding, "active", "сообщение");
  await until(() => f.sends().length === 1);
  await bot.typing(binding, signal);
  expect(f.actions().map((c) => c.body)).toEqual([{ chat_id: OWNER, action: "typing" }]);
  held.resolve(ok({ message_id: 1 }));
  expect(await sending).toBe("sent");
  f.respond = ({ method }) => (method === "sendChatAction" ? fail(429, 3600) : undefined);
  await bot.typing(binding, signal);
  await bot.typing(binding, signal);
  expect(f.actions()).toHaveLength(2);
  expect(await bot.send(binding, "next", "следующее")).toBe("sent");
  expect(bot.status().state).toBe("connected");
});

for (const [code, retryAfter, pause] of [
  [401, 1, 60],
  [429, 1, 15],
  [429, 90, 90],
] as const) {
  test(`typing после ${code} пропускает такты на ${pause} с, не останавливая доставку`, async () => {
    const f = new BotFixture();
    const bot = f.create();
    const binding = await f.connect(bot);
    const signal = new AbortController().signal;
    f.respond = (c) => (c.method === "sendChatAction" ? fail(code, retryAfter) : undefined);
    const start = Date.now();
    const now = spyOn(Date, "now").mockReturnValue(start);
    try {
      await bot.typing(binding, signal);
      f.respond = () => undefined;
      for (const sec of [4, 8, pause - 1]) {
        now.mockReturnValue(start + sec * 1000);
        await bot.typing(binding, signal);
      }
      expect(f.actions()).toHaveLength(1);
      expect(await bot.send(binding, "ok", "готово")).toBe("sent");
      now.mockReturnValue(start + pause * 1000);
      await bot.typing(binding, signal);
      expect(f.actions()).toHaveLength(2);
      expect(bot.verifiedBinding()).toBe(binding);
    } finally {
      now.mockRestore();
    }
  });
}

test("typing учитывает отмену вызывающего кода, отключение канала и текущую политику", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const binding = await f.connect(bot);
  const cancel = new AbortController();
  f.respond = ({ method, signal }) =>
    method === "sendChatAction"
      ? new Promise<Response>((_, reject) => {
          signal.addEventListener("abort", () => reject(new Error(TOKEN)), { once: true });
        })
      : undefined;
  const inflight = bot.typing(binding, cancel.signal);
  await until(() => f.actions().length === 1);
  cancel.abort();
  await inflight;
  await bot.typing(binding, cancel.signal);
  expect(f.actions()).toHaveLength(1);
  const signal = new AbortController().signal;
  const stopping = bot.typing(binding, signal);
  await until(() => f.actions().length === 2);
  await bot.change({ action: "disable" });
  await stopping;
  expect(f.actions().every((c) => c.signal.aborted)).toBe(true);
  await bot.typing(binding, signal);
  await bot.change({ action: "enable" });
  f.online = false;
  await bot.typing(binding, signal);
  expect(f.actions()).toHaveLength(2);
  expect(bot.status().state).toBe("closed");
});

test("проверки не пересылают секрет, не удаляют webhook и сохраняют прежнего владельца при ошибке", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const binding = await f.connect(bot);
  const attempts = [
    () => fail(401),
    () => {
      throw new Error(TOKEN);
    },
    () => Response.redirect("https://example.invalid/"),
    () => ok({ id: 123, is_bot: false, username: "other" }),
    () => ok({ id: 123, is_bot: true, username: "../invalid" }),
  ];
  for (const attempt of attempts) {
    f.respond = attempt;
    const status = await bot.change({ action: "setup", token: TOKEN });
    expect(status.error).toBeTruthy();
    expect(JSON.stringify(status)).not.toContain(TOKEN);
    expect(status.binding).toBe(binding);
  }
  f.respond = ({ method }) =>
    method === "getWebhookInfo" ? ok({ url: `https://example.invalid/${TOKEN}` }) : undefined;
  const conflict = await bot.change({ action: "setup", token: TOKEN });
  expect(conflict.error).toContain("webhook");
  expect(JSON.stringify(conflict)).not.toContain(TOKEN);
  expect(bot.status().binding).toBe(binding);
  expect(f.revoked).toEqual([]);
  expect(f.calls.every((c) => c.init.method === "POST" && c.init.redirect === "manual")).toBe(true);
  expect(f.calls.some((c) => c.method === "deleteWebhook")).toBe(false);
  const n = f.calls.length;
  expect((await bot.change({ action: "setup", token: `${TOKEN}/getUpdates` })).error).toBeTruthy();
  expect(f.calls).toHaveLength(n);
});

test("вход по одноразовой ссылке требует совпадения личного чата и подтверждения точного ID на хосте", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const code = await f.setup(bot);
  const text = `/start ${code}`;
  const poll = await f.poll();
  expect(poll.body).toMatchObject({
    offset: 0,
    timeout: 30,
    allowed_updates: ["message", "callback_query"],
  });
  poll.reply(
    ok([
      message(1, text, 24, 24, "group"),
      message(2, text, 24, OWNER),
      message(3, "/start bad", 24),
      message(4, `/start@wrong_bot ${code}`, 24),
      message(5, text),
      message(6, text, 24),
      message(7, "не выполнять"),
    ]),
  );
  await until(() => bot.status().state === "confirm");
  const candidate = bot.status();
  expect(candidate.account).toBe(`@owner · ${OWNER}`);
  expect(candidate.link).toBeUndefined();
  expect((await bot.change({ action: "confirm", account: "@owner · 24" })).error).toBeTruthy();
  expect(bot.status().binding).toBeUndefined();
  const status = await bot.change({ action: "confirm", account: candidate.account ?? "" });
  expect(status.state).toBe("connected");
  expect(status.projects).toEqual([]);
  expect(status.binding).toMatch(/^[0-9a-f]{48}$/);
  expect(
    (await bot.change({ action: "confirm", account: candidate.account ?? "" })).error,
  ).toBeTruthy();
  expect(f.messages).toEqual([]);
  const file = join(f.dir, "credentials.json");
  if (process.platform !== "win32") {
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(f.dir).mode & 0o777).toBe(0o700);
  }
  expect(readFileSync(file, "utf8")).not.toContain(code);
  expect(f.env).toEqual({ XDG_CONFIG_HOME: f.root });
});

test("пять неудач гасят код, новая ссылка и перезапуск не принимают прежний код", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const old = await f.setup(bot);
  (await f.poll()).reply(ok([1, 2, 3, 4, 5].map((i) => message(i, "/start bad"))));
  await until(() => bot.status().state === "error");
  expect(bot.status().link).toBeUndefined();
  const pair = await bot.change({ action: "pair" });
  expect(pair.state).toBe("pairing");
  expect(pair.link).not.toContain(old);
  const poll = await f.poll();
  expect(poll.body.offset).toBe(6);
  poll.reply(ok([message(6, `/start ${old}`)]));
  await until(() => f.polls.at(-1) !== poll);
  expect(bot.status().state).toBe("pairing");
  bot.stop();
  bot.start();
  expect(bot.status().link).toBeUndefined();
  expect(bot.status().binding).toBeUndefined();
});

test("только сообщения и кнопки владельца, миллисекунды события, подтверждение callback, без дублей", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const binding = await f.connect(bot);
  const poll = await f.poll();
  const before = Date.now();
  const own = message(10, "работать");
  poll.reply(
    ok([
      message(2, "чужое", 42),
      message(3, "группа", OWNER, OWNER, "group"),
      message(4, "подмена", OWNER, 42),
      { update_id: 5, edited_message: own.message },
      { update_id: 6, message: { ...own.message, forward_origin: { type: "user" } } },
      button(7, 42),
      button(8, OWNER, 42),
      message(9, "/start repeated"),
      own,
      own,
      button(11),
      button(12, OWNER, OWNER, 2),
      message(13, TOKEN),
    ]),
  );
  await until(() => f.polls.at(-1) !== poll);
  expect(f.messages).toHaveLength(2);
  expect(f.messages[0]).toEqual({ binding, id: "123:10", text: "работать", at: DATE * 1000 });
  expect(f.messages[1]).toMatchObject({ binding, id: "123:11", text: "/tasks" });
  expect(f.messages[1]?.at).toBeGreaterThanOrEqual(before);
  expect(f.messages[1]?.at).toBeLessThanOrEqual(Date.now());
  expect(f.calls.filter((x) => x.method === "answerCallbackQuery").map((x) => x.body)).toEqual([
    { callback_query_id: "button-id" },
  ]);
  expect((await f.poll()).body.offset).toBe(14);
  bot.stop();
  const restarted = f.create();
  restarted.start();
  expect((await f.poll()).body.offset).toBe(14);
  expect(restarted.status().binding).toBe(binding);
  const bytes = readFileSync(join(f.dir, "delivery.db"));
  for (const hidden of [TOKEN, "чужое", "работать"]) expect(bytes.includes(hidden)).toBe(false);
});

test("кнопки навигации доходят без изменения аргументов и не снимаются после выбора", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const binding = await f.connect(bot);
  const data = [
    "/menu",
    "/projects",
    "/projects 2",
    "/project #37b9145d-f030-464c-9a92-e5733e993059",
    "/chats",
    "/chats P-K_21",
    "/chats 0123456789abcdef0123456789abcdef.2",
    "/chat qX_r2-J",
    "/new",
    "/new 0123456789abcdef0123456789abcdef",
    "/tasks",
    "/planner",
    "/status",
    "/help",
    "/stop 123",
  ];
  const buttons = data.map((item) => ({ label: item, data: item }));
  expect(await bot.send(binding, "menu", "выберите", buttons)).toBe("sent");
  expect(f.sends()[0]?.body.reply_markup).toEqual({
    inline_keyboard: data.map((text) => [{ text, callback_data: text }]),
  });
  const poll = await f.poll();
  poll.reply(ok(data.map((item, i) => decision(2 + i, item))));
  await until(() => f.polls.at(-1) !== poll);
  expect(f.messages.map((m) => m.text)).toEqual(data);
  expect(f.messages.map((m) => m.menuMessage)).toEqual(
    data.map((text, i) => (text === "/stop 123" ? undefined : 12 + i)),
  );
  expect(f.calls.filter((c) => c.method === "answerCallbackQuery")).toHaveLength(data.length);
  expect(f.calls.some((c) => c.method === "editMessageReplyMarkup")).toBe(false);
  expect(await bot.send(binding, "many", "лимит", [...buttons, ...buttons])).toBe("failed");
});

test("листание уже изменённого меню требует совпадения с кнопкой самого бота", async () => {
  const f = new BotFixture();
  const bot = f.create();
  await f.connect(bot);
  const poll = await f.poll();
  const rows = [["/projects", "/chats"], ["/new"], ["/help"], ["/menu"]];
  const page = decision(2, "/chats", rows);
  const next = decision(3, "/menu", rows);
  Object.assign(next.callback_query.message, { edit_date: DATE + 1, message_id: 12 });
  const foreign = decision(4, "/menu");
  foreign.callback_query.message.from.id = 456;
  const forwarded = decision(5, "/menu");
  Object.assign(forwarded.callback_query.message, { forward_origin: { type: "user" } });
  const oldForward = decision(6, "/menu");
  Object.assign(oldForward.callback_query.message, { forward_from: { id: 123 } });
  const edited = message(7, "/menu");
  Object.assign(edited.message, { edit_date: DATE + 1 });
  poll.reply(
    ok([
      page,
      next,
      foreign,
      forwarded,
      oldForward,
      edited,
      decision(8, "/projects 2", [["/projects 1"]]),
      button(9),
      message(10, "/menu"),
      decision(11, "/yes x"),
      decision(12, "/no x"),
      decision(13, "/confirm x.1"),
      decision(14, "/stop 123"),
      decision(15, "/chatsbad"),
      decision(16, "/new abc"),
      decision(17, "/new 0123456789abcdef0123456789abcdeg"),
      decision(18, "/chats 0123456789abcdef0123456789abcdef.x"),
    ]),
  );
  await until(() => f.polls.at(-1) !== poll);
  expect(f.messages.map((m) => m.text)).toEqual([
    "/chats",
    "/menu",
    "/projects 2",
    "/tasks",
    "/menu",
    "/yes x",
    "/no x",
    "/confirm x.1",
    "/stop 123",
    "/chatsbad",
    "/new abc",
    "/new 0123456789abcdef0123456789abcdeg",
    "/chats 0123456789abcdef0123456789abcdef.x",
  ]);
  expect(f.messages.filter((m) => m.menuMessage !== undefined).map((m) => m.menuMessage)).toEqual([
    12, 12,
  ]);
});

test("send обновляет меню на месте с клавиатурой и дедуплицирует повтор", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const binding = await f.connect(bot);
  const send = () =>
    bot.send(binding, "page", "Чаты", [{ label: "Назад", data: "/menu" }], () => true, 12);
  expect(await Promise.all([send(), send()])).toEqual(["sent", "sent"]);
  expect(f.edits().map((c) => c.body)).toEqual([
    {
      chat_id: OWNER,
      message_id: 12,
      text: "Чаты",
      link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: [[{ text: "Назад", callback_data: "/menu" }]] },
    },
  ]);
  expect(await bot.send(binding, "bad", "проверка", [], undefined, 0)).toBe("failed");
  expect(await bot.send(binding, "stale", "старая привязка", [], undefined, 4)).toBe("failed");
  expect(await bot.send(binding, "revoked", "доступ отозван", [], () => false, 12)).toBe("failed");
  bot.stop();
  const restarted = f.create();
  restarted.start();
  await f.poll();
  expect(await restarted.send(binding, "page", "повтор", [], undefined, 12)).toBe("sent");
  expect(f.edits()).toHaveLength(1);
  expect(f.sends()).toHaveLength(0);
});

for (const [description, result] of [
  [
    "message is not modified: specified new message content and reply markup are exactly the same",
    "sent",
  ],
  ["message text is empty", "failed"],
  ["network", "unknown"],
  ["502", "unknown"],
  ["429", "failed"],
  ["401", "failed"],
] as const) {
  test(`editMessageText без нового сообщения при ответе ${description}`, async () => {
    const f = new BotFixture();
    const bot = f.create();
    const binding = await f.connect(bot);
    f.respond = (c) => {
      if (c.method !== "editMessageText") return;
      if (description === "network") throw new Error(TOKEN);
      return Number(description) ? fail(Number(description)) : badEdit(description);
    };
    const send = () => bot.send(binding, "edit", "список", [], undefined, 12);
    expect(await send()).toBe(result);
    expect(await send()).toBe(result);
    expect(f.edits()).toHaveLength(1);
    expect(f.edits()[0]?.body.reply_markup).toEqual({ inline_keyboard: [] });
    expect(f.sends()).toHaveLength(0);
    expect(JSON.stringify(bot.status())).not.toContain(TOKEN);
  });
}

for (const [method, field, entities] of [
  ["sendMessage", "text", "entities"],
  ["editMessageCaption", "caption", "caption_entities"],
] as const) {
  test(`${method} после отказа ${entities} повторяет очищенный текст без исходной разметки и URL`, async () => {
    const f = new BotFixture();
    const bot = f.create();
    const binding = await f.connect(bot);
    const photo = method === "editMessageCaption";
    f.respond = (c) => {
      if (c.method !== method) return;
      return c.body[entities] ? badEdit("can't parse entities") : ok({ message_id: 12 });
    };
    const result = await bot.send(
      binding,
      "retry",
      "**итог** [док](file:///test)",
      [],
      undefined,
      photo ? 12 : undefined,
      undefined,
      { format: true, photo },
    );
    expect(result).toBe("sent");
    const calls = f.calls.filter((c) => c.method === method);
    expect(calls.map(({ body }) => [body[field], body[entities]])).toEqual([
      ["итог док", [{ type: "bold", offset: 0, length: 4 }]],
      ["итог док", undefined],
    ]);
  });
}

test("подпись из 1024 символов после снятия Markdown остаётся на обложке", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const binding = await f.connect(bot);
  const caption = "я".repeat(1024);
  f.respond = (c) => (c.method === "editMessageCaption" ? ok({ message_id: 12 }) : undefined);
  const result = await bot.send(binding, "fits", `**${caption}**`, [], undefined, 12, undefined, {
    photo: true,
    format: true,
  });
  expect(result).toBe("sent");
  const edits = f.calls.filter((c) => c.method === "editMessageCaption");
  expect(edits).toHaveLength(1);
  expect(edits[0]?.body).toMatchObject({
    message_id: 12,
    caption,
    caption_entities: [{ type: "bold", offset: 0, length: 1024 }],
  });
  expect(f.sends()).toHaveLength(0);
});

test("цитата со ссылкой, выросшая до 1025 символов, сразу уходит текстом вне обложки", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const binding = await f.connect(bot);
  const url = `https://example.org/${"я".repeat(166)}`;
  const quote = `> [сводка](${url})`;
  const text = `сводка (${new URL(url).href})`;
  expect(quote.length).toBeLessThan(1024);
  expect(text).toHaveLength(1025);
  const result = await bot.send(binding, "long", quote, [], undefined, 12, undefined, {
    photo: true,
    format: true,
  });
  expect(result).toBe("sent");
  expect(f.calls.some((c) => c.method === "editMessageCaption")).toBe(false);
  expect(f.sends()).toHaveLength(1);
  expect(f.sends()[0]?.body).toMatchObject({
    text,
    entities: [{ type: "blockquote", offset: 0, length: 1025 }],
  });
});

test("удалённое меню заменяется одним сообщением с той же клавиатурой после повторной проверки", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const binding = await f.connect(bot);
  let checks = 0;
  f.respond = (c) =>
    c.method === "editMessageText" ? badEdit("message to edit not found") : undefined;
  const send = () =>
    bot.send(
      binding,
      "deleted",
      "Проекты",
      [{ label: "далее", data: "/projects 2" }],
      () => ++checks > 0,
      12,
    );
  expect(await send()).toBe("sent");
  expect(await send()).toBe("sent");
  expect(checks).toBe(2);
  expect(f.edits()).toHaveLength(1);
  expect(f.sends()).toHaveLength(1);
  expect(f.sends()[0]?.body.message_id).toBeUndefined();
  expect(f.sends()[0]?.body.reply_markup).toEqual(f.edits()[0]?.body.reply_markup);
});

test("после потери ответа на запасную отправку перезапуск не повторяет правку или доставку", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const binding = await f.connect(bot);
  f.respond = ({ method }) => {
    if (method === "editMessageText") return badEdit("message can't be edited");
    if (method === "sendMessage") throw new Error(TOKEN);
  };
  const send = (target: Telegram) => target.send(binding, "lost", "Чаты", [], undefined, 12);
  expect(await send(bot)).toBe("unknown");
  bot.stop();
  const restarted = f.create();
  restarted.start();
  await f.poll();
  expect(await send(restarted)).toBe("unknown");
  expect(f.edits()).toHaveLength(1);
  expect(f.sends()).toHaveLength(1);
});

test("между отказом редактирования и новым ответом отозван проект", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const binding = await f.connect(bot);
  let allowed = true;
  const checks: boolean[] = [];
  f.respond = (c) => {
    if (c.method === "editMessageText") {
      allowed = false;
      return badEdit("message can't be edited");
    }
  };
  expect(
    await bot.send(
      binding,
      "late",
      "личное",
      [],
      () => {
        checks.push(allowed);
        return allowed;
      },
      12,
    ),
  ).toBe("failed");
  expect(checks).toEqual([true, false]);
  expect(f.edits()).toHaveLength(1);
  expect(f.sends()).toHaveLength(0);
});

test("callback подтверждается до долгой операции, очистка меняет только клавиатуру после успеха", async () => {
  const f = new BotFixture();
  const bot = f.create();
  await f.connect(bot);
  const first = await f.poll();
  const deferred = Promise.withResolvers<void>();
  f.receive = async (event) => {
    f.messages.push(event);
    if (event.text === "/yes ask") await deferred.promise;
    return { clear: true };
  };
  const edits = () => f.calls.filter((c) => c.method === "editMessageReplyMarkup");
  first.reply(
    ok([
      decision(2, "/yes ask", [["/yes ask"], ["/no ask"]]),
      decision(3, "/no second"),
      decision(4, "/confirm draft.1"),
    ]),
  );
  await until(() => f.messages.length > 0);
  expect(
    f.calls.filter((c) => c.method === "answerCallbackQuery").map((c) => c.body.callback_query_id),
  ).toEqual(["cb-2", "cb-3", "cb-4"]);
  expect(edits()).toHaveLength(0);
  expect(f.messages).toHaveLength(1);
  deferred.resolve();
  await until(() => f.polls.at(-1) !== first);
  expect(f.messages.map((e) => e.singleButton)).toEqual([undefined, undefined, true]);
  expect(edits().map((c) => c.body)).toEqual(
    [12, 13, 14].map((message_id) => ({
      chat_id: OWNER,
      message_id,
      reply_markup: { inline_keyboard: [] },
    })),
  );
  expect(f.calls.some((c) => c.method === "editMessageText")).toBe(false);
});

test("не удаляем чужие кнопки, проекты, несколько черновиков и запросы без подтверждённого решения", async () => {
  const f = new BotFixture();
  const bot = f.create();
  await f.connect(bot);
  const poll = await f.poll();
  f.receive = async (event) => {
    f.messages.push(event);
    if (event.text === "/yes stale") return;
    return { clear: event.text !== "/no stale" };
  };
  const foreign = decision(10, "/yes other");
  foreign.callback_query.message.from.id = 456;
  poll.reply(
    ok([
      decision(2, "/confirm a.1", [["/confirm a.1"], ["/confirm b.1"]]),
      decision(3, "/confirm a.1", [["/confirm a.1", "/project #shop"]]),
      decision(4, "/project #shop"),
      decision(5, "/projects"),
      decision(6, "/no ask", [["/yes other", "/no ask"]]),
      decision(7, "/yes stale"),
      decision(8, "/no stale"),
      decision(9, "/confirm a.1", [["/confirm b.1"]]),
      foreign,
      message(11, "/yes ask"),
    ]),
  );
  await until(() => f.polls.at(-1) !== poll);
  expect(f.messages.some((event) => event.singleButton)).toBe(false);
  expect(f.messages.some((event) => event.id === "123:10")).toBe(false);
  expect(f.calls.some((c) => c.method === "editMessageReplyMarkup")).toBe(false);
  expect((await f.poll()).body.offset).toBe(12);
});

test("сбой очистки кнопок не повторяет действие, не откатывает offset и не ждёт ответа Telegram", async () => {
  const f = new BotFixture();
  const bot = f.create();
  await f.connect(bot);
  const poll = await f.poll();
  const pending = Promise.withResolvers<Response>();
  f.respond = (c) =>
    c.method === "answerCallbackQuery"
      ? pending.promise
      : c.method === "editMessageReplyMarkup"
        ? fail(502)
        : undefined;
  f.receive = async (event) => {
    f.messages.push(event);
    return { clear: true };
  };
  const item = decision(2, "/no ask");
  poll.reply(ok([item]));
  await until(() => f.polls.at(-1) !== poll);
  const next = await f.poll();
  expect(next.body.offset).toBe(3);
  pending.reject(new Error(TOKEN));
  next.reply(ok([item, message(3, "ещё")]));
  await until(() => f.polls.at(-1) !== next);
  expect(f.messages.map((e) => e.id)).toEqual(["123:2", "123:3"]);
  expect(f.calls.filter((c) => c.method === "editMessageReplyMarkup")).toHaveLength(1);
  expect(bot.status().state).toBe("connected");
});

test("отключение во время решения запрещает позднее редактирование клавиатуры", async () => {
  const f = new BotFixture();
  const bot = f.create();
  await f.connect(bot);
  const pending = Promise.withResolvers<{ clear: boolean }>();
  f.receive = async (event) => {
    f.messages.push(event);
    return pending.promise;
  };
  (await f.poll()).reply(ok([decision(2, "/confirm draft.1")]));
  await until(() => f.messages.length === 1);
  expect(f.messages[0]?.singleButton).toBe(true);
  await bot.change({ action: "disable" });
  pending.resolve({ clear: true });
  await Bun.sleep(0);
  expect(f.calls.some((c) => c.method === "editMessageReplyMarkup")).toBe(false);
});

test("onMessage последователен, ошибка оставляет курсор на первом несохранённом событии", async () => {
  const f = new BotFixture();
  const bot = f.create();
  await f.connect(bot);
  const deferred = Promise.withResolvers<void>();
  let failed = false;
  f.receive = async (event) => {
    f.messages.push(event);
    if (event.text === "a") await deferred.promise;
    if (event.text === "b" && !failed) {
      failed = true;
      throw new Error(TOKEN);
    }
  };
  const poll = await f.poll();
  const batch = [message(2, "a"), message(3, "b"), message(4, "c")];
  poll.reply(ok(batch));
  await until(() => f.messages.length > 0);
  expect(f.messages.map((x) => x.text)).toEqual(["a"]);
  expect(f.polls.at(-1)).toBe(poll);
  deferred.resolve();
  await until(() => bot.status().state === "error");
  expect(bot.status().error).not.toContain(TOKEN);
  await until(() => f.polls.at(-1) !== poll);
  const retry = await f.poll();
  expect(retry.body.offset).toBe(3);
  retry.reply(ok(batch));
  await until(() => f.polls.at(-1) !== retry);
  expect(f.messages.map((x) => x.text)).toEqual(["a", "b", "b", "c"]);
  expect(f.messages[1]?.id).toBe(f.messages[2]?.id);
  expect((await f.poll()).body.offset).toBe(5);
  expect(bot.status().state).toBe("connected");
});

test("disable и offline прерывают ожидание, повторный start восстанавливает только включённый канал", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const binding = await f.connect(bot);
  const poll = await f.poll();
  const count = f.calls.length;
  expect(await bot.change({ action: "disable" })).toMatchObject({ state: "disabled", binding });
  expect(poll.signal.aborted).toBe(true);
  expect(await bot.send(binding, "key", "hello")).toBe("failed");
  expect((await bot.change({ action: "test" })).error).toBeTruthy();
  bot.stop();
  bot.start();
  expect(bot.status().state).toBe("disabled");
  expect(f.calls).toHaveLength(count);
  expect(f.revoked).toEqual([]);
  expect(await bot.change({ action: "enable" })).toMatchObject({ state: "connected", binding });
  const active = await f.poll();
  f.online = false;
  expect(await bot.send(binding, "key", "hello")).toBe("failed");
  expect(bot.status()).toEqual({ state: "closed", projects: [] });
  bot.stop();
  expect(active.signal.aborted).toBe(true);
  const offlineCalls = f.calls.length;
  bot.start();
  expect(f.calls).toHaveLength(offlineCalls);
  bot.stop();
  f.online = true;
  bot.start();
  bot.start();
  await f.poll();
  expect(bot.status().binding).toBe(binding);
  expect(f.polls.filter((p) => !p.signal.aborted)).toHaveLength(1);
});

test("опрос сам замечает offline, повторный start без stop восстанавливает его ровно один раз", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const binding = await f.connect(bot);
  const poll = await f.poll();
  const before = f.calls.length;
  const checked = f.checks;
  f.online = false;
  poll.reply(ok([message(2, "дождаться восстановления")]));
  await until(() => f.checks > checked);
  expect(f.messages).toEqual([]);
  expect(f.calls).toHaveLength(before);
  f.online = true;
  bot.start();
  bot.start();
  expect(poll.signal.aborted).toBe(true);
  const resumed = await f.poll();
  expect(resumed.body.offset).toBe(2);
  expect(f.calls.slice(before).map((c) => c.method)).toEqual([
    "getMe",
    "getWebhookInfo",
    "setMyCommands",
    "setChatMenuButton",
    "getUpdates",
  ]);
  expect(bot.status()).toMatchObject({ state: "connected", binding });
  resumed.reply(ok([message(2, "дождаться восстановления")]));
  await until(() => f.messages.length > 0);
  expect(f.messages.map((m) => m.id)).toEqual(["123:2"]);
});

test("явная проверка при возврате в онлайн до refresh тоже возобновляет опрос", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const binding = await f.connect(bot);
  const poll = await f.poll();
  f.online = false;
  expect(bot.status().state).toBe("closed");
  f.online = true;
  expect(await bot.change({ action: "test" })).toEqual({
    state: "connected",
    projects: [],
    binding,
    account: `@owner · ${OWNER}`,
    bot: "luna_test_bot",
  });
  bot.start();
  expect(await f.poll()).not.toBe(poll);
  expect(f.sends()).toHaveLength(1);
});

test("после отзыва новый владелец не наследует привязку, токен и сообщения", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const first = await f.connect(bot);
  const old = await f.poll();
  expect((await bot.change({ action: "setup", token: "123:fake_rotation" })).state).toBe("pairing");
  expect(old.signal.aborted).toBe(true);
  expect(f.revoked).toEqual([first]);
  expect(await bot.send(first, "old", "hello")).toBe("failed");
  const second = await f.connect(bot, 5, 321);
  expect(second).not.toBe(first);
  const poll = await f.poll();
  poll.reply(ok([message(6, "old"), message(7, "new", 321)]));
  await until(() => f.polls.at(-1) !== poll);
  expect(f.messages.map((e) => e.text)).toEqual(["new"]);
  expect(await bot.change({ action: "unlink" })).toEqual({ state: "off", projects: [] });
  expect(f.revoked).toEqual([first, second]);
  expect(existsSync(join(f.dir, "credentials.json"))).toBe(false);
  expect(await bot.send(second, "item", "hello")).toBe("failed");
  bot.start();
  expect(bot.status().state).toBe("off");
  expect(f.sends()).toEqual([]);
});

test("проверка политики между getMe и webhook, stop не даёт отложенному setup восстановить канал", async () => {
  const f = new BotFixture();
  const bot = f.create();
  f.respond = () => {
    f.online = false;
    return ok({ id: 123, is_bot: true, username: "luna_test_bot" });
  };
  expect((await bot.change({ action: "setup", token: TOKEN })).state).toBe("closed");
  expect(f.calls.map((c) => c.method)).toEqual(["getMe"]);
  f.online = true;
  const request = Promise.withResolvers<Response>();
  f.respond = () => request.promise;
  const result = bot.change({ action: "setup", token: TOKEN });
  bot.stop();
  request.resolve(ok({ id: 123, is_bot: true, username: "luna_test_bot" }));
  expect((await result).state).toBe("off");
  expect(f.calls.map((c) => c.method)).toEqual(["getMe", "getMe"]);
  expect(readdirSync(f.root)).toEqual([]);
});

test("второй экземпляр не начинает опрос, при удалённом конфликте 409 опрос останавливается", async () => {
  const f = new BotFixture();
  const bot = f.create();
  await f.connect(bot);
  const count = f.calls.length;
  const duplicate = f.create();
  duplicate.start();
  expect(duplicate.status().state).toBe("error");
  expect(f.calls).toHaveLength(count);
  const current = await f.poll();
  current.reply(fail(409));
  await until(() => bot.status().state === "error");
  expect(current.signal.aborted).toBe(true);
  expect(bot.status().error).toContain("уже используется");
  expect(JSON.stringify(bot.status())).not.toContain(TOKEN);
  bot.stop();
  duplicate.stop();
  duplicate.start();
  expect((await f.poll()).signal.aborted).toBe(false);
});

test("429 при опросе учитывает retry_after, временная ошибка восстанавливается", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const binding = await f.connect(bot);
  const poll = await f.poll();
  const start = performance.now();
  poll.reply(fail(429));
  await until(() => bot.status().state === "error");
  expect(await bot.send(binding, "key", "hello")).toBe("failed");
  expect(f.sends()).toEqual([]);
  await until(() => f.polls.at(-1) !== poll);
  expect(performance.now() - start).toBeGreaterThanOrEqual(980);
  const retry = await f.poll();
  retry.reply(ok([message(2, "после паузы")]));
  await until(() => f.messages.length === 1);
  expect(bot.status().state).toBe("connected");
  expect(f.menu()).toHaveLength(2);
});

test("429 на час при проверке другого бота не блокирует доставку и опрос текущего", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const binding = await f.connect(bot);
  const poll = await f.poll();
  const before = f.calls.length;
  f.respond = ({ method }) => (method === "getMe" ? fail(429, 3600) : undefined);
  for (let i = 0; i < 2; i++) {
    const result = await bot.change({ action: "setup", token: "456:fake_another" });
    expect(result.error).toContain("частоту");
    expect(result.binding).toBe(binding);
  }
  expect(f.calls).toHaveLength(before + 1);
  expect(await bot.send(binding, "current", "рабочая привязка")).toBe("sent");
  poll.reply(ok([message(2, "продолжить")]));
  await until(() => f.polls.at(-1) !== poll);
  expect((await f.poll()).body.offset).toBe(3);
  expect(f.revoked).toEqual([]);
});

test("429 у действующего бота не мешает проверить другого", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const binding = await f.connect(bot);
  (await f.poll()).reply(fail(429, 3600));
  await until(() => bot.status().state === "error");
  f.respond = ({ method }) =>
    method === "getMe" ? ok({ id: 456, is_bot: true, username: "other_bot" }) : undefined;
  const next = await bot.change({ action: "setup", token: "456:fake_another" });
  expect(next).toMatchObject({ state: "pairing", bot: "other_bot" });
  expect(f.revoked).toEqual([binding]);
});

test("send объединяет параллельные повторы и сохраняет результат без текста, токена и ключа", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const binding = await f.connect(bot);
  const key = "личный ключ доставки";
  const text = "личное сообщение";
  const buttons = [{ label: "Открыть", data: "/tasks" }];
  const send = () => bot.send(binding, key, text, buttons);
  expect(await Promise.all([send(), send(), send()])).toEqual(["sent", "sent", "sent"]);
  expect(f.sends()).toHaveLength(1);
  expect(f.sends()[0]?.body).toEqual({
    chat_id: OWNER,
    text,
    link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: [[{ text: "Открыть", callback_data: "/tasks" }]] },
  });
  bot.stop();
  const resumed = f.create();
  resumed.start();
  await f.poll();
  expect(await resumed.send(binding, key, "иной текст")).toBe("sent");
  expect(f.sends()).toHaveLength(1);
  const bytes = readFileSync(join(f.dir, "delivery.db"));
  for (const s of [TOKEN, text, key]) expect(bytes.includes(s)).toBe(false);
  expect(
    await resumed.send(binding, "other", "msg", [{ label: "Данные", data: "Я".repeat(33) }]),
  ).toBe("failed");
  expect(await resumed.send(binding, "other", TOKEN)).toBe("failed");
  expect(f.sends()).toHaveLength(1);
});

test("оборванная отправка и потерянный ответ остаются unknown после перезапуска", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const binding = await f.connect(bot);
  const lost = Promise.withResolvers<Response>();
  f.respond = (c) => (c.method === "sendMessage" ? lost.promise : undefined);
  const inFlight = bot.send(binding, "crash", "на отправке");
  await until(() => f.sends().length > 0);
  bot.stop();
  const resumed = f.create();
  resumed.start();
  await f.poll();
  expect(await resumed.send(binding, "crash", "повтор")).toBe("unknown");
  lost.resolve(ok({ message_id: 1 }));
  expect(await inFlight).toBe("unknown");
  f.respond = (c) => (c.method === "sendMessage" ? Promise.reject(new Error(TOKEN)) : undefined);
  expect(await resumed.send(binding, "network", "потеря")).toBe("unknown");
  resumed.stop();
  const retry = f.create();
  retry.start();
  await f.poll();
  expect(await retry.send(binding, "network", "повтор")).toBe("unknown");
  expect(f.sends()).toHaveLength(2);
});

test("миграция старого журнала сохраняет sent и unknown, срок отсчитывается с обновления", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const binding = await f.connect(bot);
  bot.stop();
  const db = new Database(join(f.dir, "delivery.db"));
  try {
    db.run("DROP TABLE delivery");
    db.run(`CREATE TABLE delivery(
      binding TEXT, digest TEXT, status TEXT NOT NULL, PRIMARY KEY(binding, digest)
    ) WITHOUT ROWID`);
    for (const status of ["sent", "unknown"]) {
      const digest = createHash("sha256").update(status).digest("hex");
      db.query("INSERT INTO delivery VALUES(?,?,?)").run(binding, digest, status);
    }
  } finally {
    db.close();
  }
  bot.start();
  expect((await f.poll()).body.offset).toBe(2);
  expect(await bot.send(binding, "sent", "повтор")).toBe("sent");
  expect(await bot.send(binding, "unknown", "повтор")).toBe("unknown");
  expect(f.sends()).toHaveLength(0);
  const day = 86_400_000;
  const time = Date.now();
  const now = spyOn(Date, "now").mockReturnValue(time + 29 * day);
  try {
    expect(await bot.send(binding, "unknown", "повтор")).toBe("unknown");
    expect(await bot.send(binding, "new", "новое")).toBe("sent");
    now.mockReturnValue(time + 31 * day);
    expect(await bot.send(binding, "sent", "после истечения")).toBe("sent");
    expect(await bot.send(binding, "new", "повтор")).toBe("sent");
    expect(f.sends().map((call) => call.body.text)).toEqual(["новое", "после истечения"]);
  } finally {
    now.mockRestore();
  }
  bot.stop();
  const check = new Database(join(f.dir, "delivery.db"), { readonly: true });
  try {
    expect(check.query("SELECT count(*) AS n FROM delivery").get()).toEqual({ n: 2 });
  } finally {
    check.close();
  }
});

test("журнал ограничен и при непрерывной работе, свежие квитанции переживают рестарт", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const binding = await f.connect(bot);
  bot.stop();
  const store = TelegramStore.open(f.env, false);
  if (!store) throw new Error("Нет хранилища");
  const db = new Database(join(f.dir, "delivery.db"));
  try {
    store.reserve(binding, "oldest");
    db.query(`WITH RECURSIVE rows(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM rows WHERE n<99999)
      INSERT INTO delivery(binding,digest,status,at) SELECT ?,n,'sent',? FROM rows`).run(
      binding,
      Date.now(),
    );
    store.reserve(binding, "recent");
    expect(store.result(binding, "oldest")).toBeUndefined();
    expect(db.query("SELECT count(*) AS n FROM delivery").get()).toEqual({ n: 100_000 });
  } finally {
    db.close();
    store.close();
  }
  bot.start();
  await f.poll();
  expect(await bot.send(binding, "recent", "повтор")).toBe("unknown");
  expect(f.sends()).toHaveLength(0);
});

test("явный отказ Telegram и неизвестный результат различаются, test идёт в личный чат", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const binding = await f.connect(bot);
  f.respond = (c) => (c.method === "sendMessage" ? fail(403) : undefined);
  expect(await bot.send(binding, "key", "hi")).toBe("failed");
  f.respond = (c) => (c.method === "sendMessage" ? fail(502) : undefined);
  const tested = await bot.change({ action: "test" });
  expect(tested.error).toContain("не подтверждена");
  expect(JSON.stringify(tested)).not.toContain(TOKEN);
  expect(f.sends().map((c) => c.body.chat_id)).toEqual([OWNER, OWNER]);
});

test("проверка проекта после ожидания лимита блокирует отзыв и исключения, очередь сбрасывается", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const binding = await f.connect(bot);
  let allowed = true;
  let checks = 0;
  const check = () => {
    checks++;
    return allowed;
  };
  expect(await bot.send(binding, "first", "первое")).toBe("sent");
  const queued = bot.send(binding, "second", "второе", [], check);
  await Bun.sleep(20);
  expect(checks).toBe(0);
  allowed = false;
  expect(await queued).toBe("failed");
  expect(checks).toBe(1);
  expect(
    await bot.send(binding, "third", "ошибка", [], () => {
      throw new Error(TOKEN);
    }),
  ).toBe("failed");
  expect(f.sends()).toHaveLength(1);
  expect(await bot.send(binding, "second", "разрешено", [], () => true)).toBe("sent");
  const stopped = bot.send(binding, "last", "отменено");
  await bot.change({ action: "disable" });
  expect(await stopped).toBe("failed");
  expect(f.sends()).toHaveLength(2);
});

test("повреждённый файл настроек не раскрывает данные и не запускает запросы", async () => {
  const f = new BotFixture();
  const bot = f.create();
  await f.connect(bot);
  bot.stop();
  writeFileSync(join(f.dir, "credentials.json"), TOKEN);
  const count = f.calls.length;
  bot.start();
  expect(bot.status().state).toBe("error");
  expect(JSON.stringify(bot.status())).not.toContain(TOKEN);
  expect(f.calls).toHaveLength(count);
});

for (const action of ["unlink", "setup"] as const) {
  test(`после повреждения credentials.json доступен ${action} с отзывом старой привязки`, async () => {
    const f = new BotFixture();
    const bot = f.create();
    const binding = await f.connect(bot);
    bot.stop();
    const file = join(f.dir, "credentials.json");
    writeFileSync(file, "{");
    const next = f.create();
    next.start();
    expect(next.status().state).toBe("error");
    const before = f.calls.length;
    if (action === "unlink") {
      expect(await next.change({ action })).toEqual({ state: "off", projects: [] });
      expect(existsSync(file)).toBe(false);
      expect(f.calls).toHaveLength(before);
    } else {
      f.respond = () => fail(401);
      expect((await next.change({ action, token: TOKEN })).error).toContain("токен");
      expect(readFileSync(file, "utf8")).toBe("{");
      expect(f.revoked).toEqual([]);
      f.respond = () => undefined;
      expect(await f.connect(next, 2)).not.toBe(binding);
    }
    expect(f.revoked).toEqual([binding]);
    expect(await next.send(binding, "stale", "чужое")).toBe("failed");
  });
}

test("восстановление не обходит проверку приватности credentials.json", async () => {
  const f = new BotFixture();
  const bot = f.create();
  await f.connect(bot);
  bot.stop();
  const file = join(f.dir, "credentials.json");
  writeFileSync(file, "{");
  linkSync(file, join(f.dir, "another"));
  const before = f.calls.length;
  bot.start();
  expect((await bot.change({ action: "unlink" })).error).toBeTruthy();
  expect((await bot.change({ action: "setup", token: TOKEN })).error).toBeTruthy();
  expect(readFileSync(file, "utf8")).toBe("{");
  expect(f.calls).toHaveLength(before);
});

test("ошибка записи идентификатора отзыва не удаляет действующие настройки", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const binding = await f.connect(bot);
  const db = new Database(join(f.dir, "delivery.db"));
  try {
    db.run(
      "CREATE TRIGGER reject_revoke BEFORE DELETE ON active BEGIN SELECT RAISE(ABORT,'busy'); END",
    );
    expect((await bot.change({ action: "unlink" })).error).toBeTruthy();
    expect(bot.status().binding).toBe(binding);
    expect(existsSync(join(f.dir, "credentials.json"))).toBe(true);
    expect(f.revoked).toEqual([]);
  } finally {
    db.close();
  }
});

test("onPair предшествует сохранению, исключение оставляет только кандидата, onReady видит подтверждённую привязку", async () => {
  const f = new BotFixture();
  const attempts: string[] = [];
  const ready: string[] = [];
  const states: (string | undefined)[] = [];
  const bot = f.create(false, {
    onPair: (binding) => {
      attempts.push(binding);
      states.push(bot.activeBinding());
      if (attempts.length === 1) throw new Error(TOKEN);
    },
    onReady: (binding) => {
      ready.push(binding);
      states.push(bot.verifiedBinding());
    },
  });
  expect(bot.activeBinding()).toBeUndefined();
  expect(bot.verifiedBinding()).toBeUndefined();
  expect(f.checks).toBe(0);
  const code = await f.setup(bot);
  (await f.poll()).reply(ok([message(1, `/start ${code}`)]));
  await until(() => bot.status().state === "confirm");
  const confirm = { action: "confirm" as const, account: bot.status().account ?? "" };
  const file = join(f.dir, "credentials.json");
  const before = readFileSync(file);
  const refused = await bot.change(confirm);
  expect(refused.error).toBeTruthy();
  expect(JSON.stringify(refused)).not.toContain(TOKEN);
  expect(bot.activeBinding()).toBeUndefined();
  expect(bot.status().state).toBe("confirm");
  expect(readFileSync(file)).toEqual(before);
  expect(ready).toEqual([]);
  expect(f.menu()).toEqual([]);
  const { binding } = await bot.change(confirm);
  if (!binding) throw new Error("Нет привязки");
  expect(attempts[0]).not.toBe(binding);
  expect(attempts[1]).toBe(binding);
  expect(ready).toEqual([binding]);
  expect(states).toEqual([undefined, undefined, binding]);
  await bot.change({ action: "disable" });
  expect(bot.activeBinding()).toBeUndefined();
  expect(bot.verifiedBinding()).toBeUndefined();
  await bot.change({ action: "enable" });
  expect(attempts).toHaveLength(2);
  expect(ready).toEqual([binding, binding]);
  expect(bot.activeBinding()).toBe(binding);
  expect(bot.verifiedBinding()).toBe(binding);
  f.online = false;
  expect(bot.verifiedBinding()).toBeUndefined();
  expect(bot.activeBinding()).toBeUndefined();
});

test("при рестарте адрес стабилен, onReady между webhook и опросом и ровно один раз после восстановления", async () => {
  const f = new BotFixture();
  const original = f.create();
  const binding = await f.connect(original);
  original.stop();
  const ready: unknown[] = [];
  const bot = f.create(false, {
    onReady: (id) =>
      ready.push([id, bot.verifiedBinding(), bot.status().state, f.calls.at(-1)?.method]),
  });
  const webhook = Promise.withResolvers<Response>();
  const checking: (string | undefined)[] = [];
  f.respond = ({ method }) => {
    if (method === "getMe" || method === "getWebhookInfo") checking.push(bot.verifiedBinding());
    return method === "getWebhookInfo" ? webhook.promise : undefined;
  };
  bot.start();
  expect(bot.activeBinding()).toBe(binding);
  expect(bot.verifiedBinding()).toBeUndefined();
  await until(() => f.calls.at(-1)?.method === "getWebhookInfo");
  expect(checking).toEqual([undefined, undefined]);
  expect(bot.verifiedBinding()).toBeUndefined();
  expect(ready).toEqual([]);
  webhook.resolve(ok({ url: "" }));
  const poll = await f.poll();
  expect(ready).toEqual([[binding, binding, "connected", "getWebhookInfo"]]);
  poll.reply(fail(502));
  await until(() => bot.status().state === "error");
  expect(bot.verifiedBinding()).toBe(binding);
  expect(bot.activeBinding()).toBe(binding);
  await until(() => f.polls.at(-1) !== poll);
  const retry = await f.poll();
  expect(ready).toHaveLength(1);
  retry.reply(ok([message(2, "после восстановления")]));
  await until(() => f.polls.at(-1) !== retry);
  expect(ready[1]).toEqual([binding, binding, "connected", "getUpdates"]);
  const normal = await f.poll();
  normal.reply(ok([message(3, "продолжить")]));
  await until(() => f.polls.at(-1) !== normal);
  expect(ready).toHaveLength(2);
  (await f.poll()).reply(fail(409));
  await until(() => bot.status().state === "error");
  expect(bot.verifiedBinding()).toBeUndefined();
  bot.stop();
  expect(bot.activeBinding()).toBeUndefined();
});

test("временный сбой самой проверки не выдаёт подтверждённую привязку до повтора webhook", async () => {
  const f = new BotFixture();
  const original = f.create();
  const binding = await f.connect(original);
  original.stop();
  let tries = 0;
  const ready: string[] = [];
  const bot = f.create(false, { onReady: (id) => ready.push(id) });
  f.respond = ({ method }) =>
    method === "getWebhookInfo" && ++tries === 1 ? fail(502) : undefined;
  bot.start();
  await until(() => bot.status().state === "error");
  expect(bot.activeBinding()).toBe(binding);
  expect(bot.verifiedBinding()).toBeUndefined();
  expect(ready).toEqual([]);
  await f.poll();
  expect(bot.status().state).toBe("connected");
  expect(bot.verifiedBinding()).toBe(binding);
  expect(ready).toEqual([binding]);
});

test("при перезапуске исходящие ждут проверки того же бота даже до первого опроса", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const binding = await f.connect(bot);
  bot.stop();
  const verify = Promise.withResolvers<Response>();
  f.respond = (c) => (c.method === "getMe" ? verify.promise : undefined);
  bot.start();
  const delivery = bot.send(binding, "work", "результат");
  await Bun.sleep(5);
  expect(f.sends()).toHaveLength(0);
  verify.resolve(ok({ id: 666, is_bot: true, username: "another_bot" }));
  expect(await delivery).toBe("failed");
  await until(() => bot.status().state === "error");
  expect(f.sends()).toHaveLength(0);
  expect(bot.verifiedBinding()).toBeUndefined();
  expect(f.polls.at(-1)?.signal.aborted).toBe(true);
});

test("просроченное подтверждение не сохраняет доступ", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const code = await f.setup(bot);
  (await f.poll()).reply(ok([message(1, `/start ${code}`)]));
  await until(() => bot.status().state === "confirm");
  const candidate = bot.status();
  const now = spyOn(Date, "now").mockReturnValue((candidate.expiresAt ?? 0) + 1);
  try {
    const result = await bot.change({ action: "confirm", account: candidate.account ?? "" });
    expect(result.error).toContain("не действует");
    expect(result.binding).toBeUndefined();
    expect(bot.status().account).toBeUndefined();
  } finally {
    now.mockRestore();
  }
  bot.stop();
  bot.start();
  expect(bot.status().binding).toBeUndefined();
});

test("отмена ожидающего документа освобождает очередь до завершения первой загрузки", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const binding = await f.connect(bot);
  const pending = Promise.withResolvers<Response>();
  const uploaded = () => f.calls.filter((c) => c.method === "sendDocument");
  f.respond = (c) => (c.method === "sendDocument" ? pending.promise : undefined);
  const file = { name: "письмо.txt", bytes: Buffer.from("Привет") };
  const upload = (key: string, signal: AbortSignal) =>
    bot.send(binding, key, file.name, [], undefined, undefined, undefined, { file, signal });
  const first = upload("first", new AbortController().signal);
  try {
    await until(() => uploaded().length === 1);
    const second = new AbortController();
    const queued = upload("second", second.signal);
    second.abort();
    expect(await Promise.race([queued, Bun.sleep(400).then(() => "timeout")])).toBe("failed");
    expect(uploaded()).toHaveLength(1);
  } finally {
    pending.resolve(ok({ message_id: 44, document: { file_id: "sent" } }));
    await first;
  }
  expect(await first).toBe("sent");
  expect(uploaded()).toHaveLength(1);
});

test("текст и документ соблюдают общий интервал даже при одновременном пробуждении очередей", async () => {
  const f = new BotFixture();
  const bot = f.create();
  const binding = await f.connect(bot);
  const calls: number[] = [];
  f.respond = (c) => {
    if (c.method === "sendMessage" || c.method === "sendDocument") calls.push(performance.now());
    return c.method === "sendDocument"
      ? ok({ message_id: 45, document: { file_id: "sent" } })
      : undefined;
  };
  const file = { name: "итог.txt", bytes: Buffer.from("итог") };
  expect(await bot.send(binding, "start", "Начало")).toBe("sent");
  const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 3000);
  try {
    const results = await Promise.all([
      bot.send(binding, "item", "тест"),
      bot.send(binding, "file", file.name, [], undefined, undefined, undefined, { file }),
    ]);
    expect(results).toEqual(["sent", "sent"]);
  } finally {
    clock.mockRestore();
  }
  expect(calls).toHaveLength(3);
  for (const [index, time] of calls.slice(1).entries())
    expect(time - (calls[index] ?? time)).toBeGreaterThanOrEqual(950);
}, 7500);
