import { expect, spyOn, test } from "bun:test";
import {
  MenuUnavailable,
  privateMessage,
  TelegramApi,
  TelegramError,
  TopicUnavailable,
} from "../src/channels/telegram-api.ts";

const bot = { id: 123, token: "123:fake_only", bot: "test_bot", enabled: true };
const signal = new AbortController().signal;
const target = { chat_id: 42, message_thread_id: 17 };
const image = { message_id: 40, photo: [{ file_id: "small" }, { file_id: "large" }] };
const document = { message_id: 41, document: { file_id: "doc" } };
const ok = (result: unknown) => Response.json({ ok: true, result });
const bad = (description: string, status = 400) =>
  Response.json({ ok: false, error_code: status, description }, { status });

/** Только переданный транспорт, без HTTP и профиля. */
function fixture(reply: (method: string) => Response, allowed = true) {
  const calls: { method: string; init: RequestInit }[] = [];
  const api = new TelegramApi(
    async (url, init) => {
      const method = url.split("/").at(-1) ?? "";
      calls.push({ method, init });
      return reply(method);
    },
    () => allowed,
  );
  return { api, calls };
}

for (const [method, field, name, result] of [
  ["sendDocument", "document", "Сводка за май.pdf", document],
  ["sendPhoto", "photo", "menu.jpg", image],
] as const) {
  test(`${method} · multipart с исходными байтами, темой, подписью и клавиатурой`, async () => {
    const { api, calls } = fixture(() => ok(result));
    const bytes = new Uint8Array([11, 0, 255, 128, 4]).subarray(1, 4);
    const markup = { inline_keyboard: [[{ text: "Чаты", callback_data: "/chats" }]] };
    const body = {
      ...target,
      [field]: { name, bytes },
      caption: "Пример\nфайла",
      reply_markup: markup,
      disable_notification: false,
      parse_mode: undefined,
    };
    expect(await api.request(bot.token, method, body, signal)).toEqual(result);
    expect(calls.map((c) => c.method)).toEqual([method]);
    const init = calls[0]?.init;
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("manual");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(init?.body).toBeInstanceOf(FormData);
    const request = new Request("https://example.invalid/", init);
    expect(request.headers.get("content-type")).toMatch(/^multipart\/form-data; boundary=/);
    const form = await request.formData();
    expect(form.get("chat_id")).toBe("42");
    expect(form.get("message_thread_id")).toBe("17");
    expect(form.get("disable_notification")).toBe("false");
    expect(form.has("parse_mode")).toBe(false);
    expect(form.get("caption")?.toString().replaceAll("\r\n", "\n")).toBe(body.caption);
    expect(form.get("reply_markup")).toBe(JSON.stringify(markup));
    const file = form.get(field);
    if (!file || typeof file === "string") throw Error("Нет файла");
    expect(file.name).toBe(name);
    if (field === "photo") expect(file.type).toBe("image/jpeg");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
  });

  test(`${method} · повтор по file_id остаётся JSON`, async () => {
    const { api, calls } = fixture(() => ok(result));
    const body = { ...target, [field]: "cached_1-A" };
    expect(await api.request(bot.token, method, body, signal)).toEqual(result);
    expect(calls[0]?.init.body).toBe(JSON.stringify(body));
    expect(new Headers(calls[0]?.init.headers).get("content-type")).toBe("application/json");
  });
}

test("ошибки входных данных и запрет канала исключают отправку", async () => {
  const { api, calls } = fixture(() => ok(image));
  for (const photo of [
    "",
    "https://example.invalid/file",
    "attach://file",
    null,
    { name: "x", bytes: [1] },
    { name: "x", bytes: new Uint8Array() },
    { name: "../x", bytes: new Uint8Array([1]) },
    { name: "x\r\ny", bytes: new Uint8Array([1]) },
    { name: "large.png", bytes: new Uint8Array(10 * 1024 * 1024 + 1) },
  ])
    await expect(
      api.request(bot.token, "sendPhoto", { ...target, photo }, signal),
    ).rejects.toMatchObject({ rejected: true });
  for (const name of ["", " ", "a".repeat(129)])
    await expect(
      api.request(bot.token, "createForumTopic", { chat_id: 42, name }, signal),
    ).rejects.toMatchObject({ rejected: true });
  await expect(
    api.request(bot.token, "sendMessage", { ...target, message_thread_id: -1 }, signal),
  ).rejects.toThrow(TelegramError);
  expect(calls).toHaveLength(0);
  const closed = fixture(() => ok(document), false);
  await expect(
    closed.api.request(bot.token, "sendDocument", { ...target, document: "doc" }, signal),
  ).rejects.toThrow(TelegramError);
  expect(closed.calls).toHaveLength(0);
});

test("создание темы возвращает её идентификатор, редактирование меняет подпись того же сообщения", async () => {
  const topic = { message_thread_id: 17, name: "Отчёт", icon_color: 7322096 };
  const { api, calls } = fixture((method) => ok(method === "createForumTopic" ? topic : image));
  const create = { chat_id: 42, name: topic.name };
  const edit = { chat_id: 42, message_id: 40, caption: "Другая страница" };
  expect(await api.request(bot.token, "createForumTopic", create, signal)).toEqual(topic);
  expect(await api.request(bot.token, "editMessageCaption", edit, signal)).toEqual(image);
  expect(calls.map(({ init }) => JSON.parse(String(init.body)))).toEqual([create, edit]);
});

test("неполный либо чужой ответ не доказывает отправку или отказ", async () => {
  for (const [method, body, result] of [
    ["sendPhoto", { ...target, photo: "id" }, { ...image, message_id: 0 }],
    ["sendPhoto", { ...target, photo: "id" }, { ...image, photo: [] }],
    ["sendPhoto", { ...target, photo: "id" }, { ...image, photo: [{ file_id: "" }] }],
    ["sendDocument", { ...target, document: "id" }, { message_id: 1 }],
    ["sendDocument", { ...target, document: "id" }, { ...document, message_thread_id: 3 }],
    ["sendDocument", { ...target, document: "id" }, { ...document, chat: { id: 43 } }],
    ["editMessageCaption", { chat_id: 42, message_id: 11 }, image],
    ["createForumTopic", { chat_id: 42, name: "Тема" }, { message_thread_id: "17" }],
    ["createForumTopic", { chat_id: 42, name: "Тема" }, { message_thread_id: 0 }],
  ] as const) {
    const { api, calls } = fixture(() => ok(result));
    await expect(api.request(bot.token, method, body, signal)).rejects.toMatchObject({
      rejected: false,
    });
    expect(calls).toHaveLength(1);
  }
});

test("только явный отказ в теме или в правке меню получает специальный тип", async () => {
  const edit = { chat_id: 42, message_id: 11, caption: "Меню" };
  const api = (detail: string) => fixture(() => bad(`Bad Request: ${detail}`)).api;
  expect(
    await api("message is not modified").request(bot.token, "editMessageCaption", edit, signal),
  ).toBe(true);
  await expect(
    api("message to edit not found").request(bot.token, "editMessageCaption", edit, signal),
  ).rejects.toThrow(MenuUnavailable);
  await expect(
    api("message thread not found").request(
      bot.token,
      "sendMessage",
      { ...target, text: "тест" },
      signal,
    ),
  ).rejects.toThrow(TopicUnavailable);
  await expect(
    api("MESSAGE_THREAD_NOT_FOUND").request(
      bot.token,
      "sendPhoto",
      { ...target, photo: "id" },
      signal,
    ),
  ).rejects.toMatchObject({ fatal: false, rejected: true });
  for (const response of [
    bad(bot.token),
    bad("message thread not found", 502),
    new Response(bot.token),
  ]) {
    const { api } = fixture(() => response);
    const error = await api.request(bot.token, "editMessageCaption", edit, signal).catch((e) => e);
    expect(error).toBeInstanceOf(TelegramError);
    expect(error).not.toBeInstanceOf(MenuUnavailable);
    expect(error).not.toBeInstanceOf(TopicUnavailable);
    expect(String(error)).not.toContain(bot.token);
  }
});

test("при отмене загрузки не повторяем запрос и не раскрываем URL из ошибки fetch", async () => {
  const controller = new AbortController();
  let calls = 0;
  const api = new TelegramApi(
    async (url, init) => {
      calls++;
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(Error(url)), { once: true });
      });
    },
    () => true,
  );
  const photo = { name: "menu.png", bytes: new Uint8Array([1]) };
  const pending = api.request(bot.token, "sendPhoto", { ...target, photo }, controller.signal);
  controller.abort();
  const error = await pending.catch((e) => e);
  expect(error).toBeInstanceOf(TelegramError);
  expect(error).toMatchObject({ rejected: false });
  expect(String(error)).not.toContain(bot.token);
  expect(calls).toBe(1);
});

test("таймаут загрузки · поздний ответ не подтверждает доставку и не вызывает повтор", async () => {
  const deadline = new AbortController();
  const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  try {
    const { api, calls } = fixture(() => {
      deadline.abort();
      return ok(document);
    });
    const file = { name: "note.txt", bytes: new Uint8Array([65]) };
    await expect(
      api.request(bot.token, "sendDocument", { ...target, document: file }, signal),
    ).rejects.toMatchObject({ rejected: false });
    expect(timeout).toHaveBeenCalledWith(60_000);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init.signal?.aborted).toBe(true);
  } finally {
    timeout.mockRestore();
  }
});

test("verify читает флаги getMe, без изменения настроек бота", async () => {
  const verify = (flags: Record<string, unknown>) => {
    const { api, calls } = fixture((method) =>
      ok(
        method === "getMe"
          ? { id: bot.id, username: bot.bot, is_bot: true, ...flags }
          : { url: "" },
      ),
    );
    return { verified: api.verify(bot.token, signal), calls };
  };
  const { verified, calls } = verify({
    has_topics_enabled: true,
    allows_users_to_create_topics: false,
    has_topic_sidebar: true,
  });
  expect(await verified).toMatchObject({
    hasTopicsEnabled: true,
    allowsUsersToCreateTopics: false,
    hasTopicSidebar: true,
  });
  expect(calls.map((call) => call.method)).toEqual(["getMe", "getWebhookInfo"]);
  expect(await verify({}).verified).toMatchObject({
    hasTopicsEnabled: false,
    allowsUsersToCreateTopics: false,
    hasTopicSidebar: false,
  });
  for (const key of ["has_topics_enabled", "allows_users_to_create_topics", "has_topic_sidebar"])
    await expect(verify({ [key]: "false" }).verified).rejects.toThrow(TelegramError);
});

const from = { id: 42 };
const message = {
  message_id: 12,
  chat: { id: 42, type: "private" },
  date: 123,
  from,
  text: "/menu",
};
const key = "ab".repeat(16);
function button(data: string, fields = {}, actual = data) {
  return privateMessage(
    {
      callback_query: {
        id: "cb",
        from,
        data,
        message: {
          ...message,
          from: { id: bot.id, is_bot: true },
          reply_markup: { inline_keyboard: [[{ callback_data: actual }]] },
          ...fields,
        },
      },
    },
    bot,
  );
}

test("тема у текста и callback · неверные данные не попадают в основной чат", () => {
  expect(privateMessage({ message }, bot)).not.toHaveProperty("threadId");
  expect(button("/menu")).not.toHaveProperty("threadId");
  expect(button("/menu", { message_thread_id: 42 })?.threadId).toBe(42);
  expect(button("/menu")).not.toHaveProperty("photo");
  const fields = { message_thread_id: 123, is_topic_message: true };
  expect(privateMessage({ message: { ...message, ...fields } }, bot)?.threadId).toBe(123);
  expect(button("/menu", { ...fields, photo: image.photo })).toMatchObject({
    threadId: 123,
    photo: true,
  });
  for (const invalid of [
    { is_topic_message: true },
    ...[0, -7, 0.5, "1", null, Number.MAX_SAFE_INTEGER + 1].map((message_thread_id) => ({
      message_thread_id,
    })),
  ]) {
    expect(privateMessage({ message: { ...message, ...invalid } }, bot)).toBeNull();
    expect(button("/menu", invalid)).toBeNull();
  }
});

test("новые кнопки меню · загрузка и тема требуют точного совпадения с клавиатурой бота", () => {
  for (const data of ["/planner", "/status", "/topic", `/topic ${key}`, `/download ${key}`])
    expect(button(data)?.callback?.keyboard).toBe("menu");
  for (const data of ["/topic", `/topic ${key}`, `/download ${key}`]) {
    expect(button(data, {}, "/menu")).toBeNull();
    expect(button(data, { reply_markup: undefined })).toBeNull();
    expect(button(data, { from: { id: 124 } })).toBeNull();
  }
  for (const data of [
    "/download",
    "/topic x",
    `/download ${key}1`,
    `/topic ${"g".repeat(32)}`,
    `/download@bot ${key}`,
  ])
    expect(button(data)).toBeNull();
});

test("sendDocument принимает ровно 50 МиБ, увеличивает время загрузки и не отправляет лишний байт", async () => {
  const { api, calls } = fixture(() => ok(document));
  const limit = 50 * 1024 * 1024;
  const bytes = new Uint8Array(limit + 1);
  bytes[limit - 1] = 123;
  const upload = (data: Uint8Array) =>
    api.request(
      bot.token,
      "sendDocument",
      {
        ...target,
        document: { name: "Данные.csv", bytes: data },
      },
      signal,
    );
  const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(signal);
  try {
    await expect(upload(bytes)).rejects.toBeInstanceOf(TelegramError);
    expect(calls).toHaveLength(0);
    expect(await upload(bytes.subarray(0, limit))).toEqual(document);
    expect(timeout).toHaveBeenCalledWith(300_000);
    expect(calls).toHaveLength(1);
    const body = calls[0]?.init.body;
    if (!(body instanceof FormData)) throw Error("Нет формы");
    const file = body.get("document");
    if (!(file instanceof Blob)) throw Error("Нет вложения");
    expect(file.size).toBe(limit);
    expect(new Uint8Array(await file.slice(-1).arrayBuffer())[0]).toBe(123);
  } finally {
    timeout.mockRestore();
  }
});

test("ask_user · сверяет кнопки, автора и тему исходного сообщения", () => {
  const skip = `/pick ${key}.0.skip`;
  expect(button(skip)?.callback?.keyboard).toBe("menu");
  for (const fake of ["/stop", "/yes x", "/no x", "новая задача", `/pick ${key}.1.skip`])
    expect(button(fake, {}, skip)).toBeNull();
  expect(button(skip, {}, "/menu")).toBeNull();
  const source = {
    ...message,
    message_thread_id: 7,
    from: { id: bot.id, is_bot: true },
    reply_markup: { inline_keyboard: [[{ callback_data: skip }]] },
  };
  const reply = (fields: object) =>
    privateMessage(
      {
        message: {
          ...message,
          text: "/stop",
          message_thread_id: 7,
          reply_to_message: { ...source, ...fields },
        },
      },
      bot,
    );
  expect(reply({})).toMatchObject({ questionReply: skip, threadId: 7, text: "/stop" });
  for (const fields of [
    { message_thread_id: 8 },
    { from: { id: 777 } },
    { chat: { id: 23 } },
    { forward_origin: {} },
  ])
    expect(reply(fields)).toBeNull();
});
