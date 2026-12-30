import { afterEach, expect, setSystemTime, test } from "bun:test";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { LunaClient } from "@luna/client";
import { canonicalPath, FakeProvider, type FetchLike, type ScriptItem } from "@luna/core";
import { assistantMessage, ChannelStatus, text as textBlock, userMessage } from "@luna/protocol";
import { SessionStore } from "@luna/react";
import { safeReply } from "../src/channels/files.ts";
import { ChannelQuestions, type QuestionAnswer } from "../src/channels/questions.ts";
import { ChannelRoutes } from "../src/channels/routes.ts";
import { projectAccessOf, setProjectAccess } from "../src/config/config.ts";
import { createApp, shutdown } from "../src/server/app.ts";
import { personalDir } from "../src/server/personal.ts";
import { makeSessionBuild } from "../src/server/runtime.ts";
import { cleanup, makeEnv, seed, turn } from "./support/server.ts";

const close: (() => Promise<void>)[] = [];
afterEach(async () => {
  setSystemTime();
  for (const done of close.splice(0)) await done();
});
async function waitFor(condition: () => boolean) {
  const deadline = performance.now() + 3500;
  while (!condition()) {
    if (performance.now() > deadline) throw Error("Channel timeout");
    await Bun.sleep(10);
  }
}
function setup(script: ScriptItem[] = [], closed = false, local?: FakeProvider, model = "fake") {
  const { env, tmp } = makeEnv("gateway-");
  if (closed) env.LUNA_PLUGIN_MODE = "local";
  if (model !== "fake") env.LUNA_MODEL = model;
  const root = canonicalPath(tmp);
  const path = join(root, "Orders");
  mkdirSync(path);
  const file = join(path, "orders.log");
  writeFileSync(file, "142 PAY-408");
  const calls: string[] = [];
  const documents: File[] = [];
  let beforeUpload: ((signal: AbortSignal) => Promise<void>) | undefined;
  function holdUpload() {
    const gate = Promise.withResolvers<void>();
    let pending = false;
    let aborted = false;
    beforeUpload = async (signal) => {
      beforeUpload = undefined;
      signal.throwIfAborted();
      const abort = () => {
        aborted = true;
        gate.reject(Error("Upload cancelled"));
      };
      const timer = setTimeout(() => gate.reject(Error("Upload timeout")), 10_000);
      signal.addEventListener("abort", abort, { once: true });
      pending = true;
      try {
        await gate.promise;
      } finally {
        pending = false;
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
      }
    };
    return { pending: () => pending, aborted: () => aborted, release: gate.resolve };
  }
  const network = {
    bytes: Buffer.from("city,units\nOrel,82\n"),
    commands: [] as string[],
    topics: false,
    failures: 0,
    editFailures: [] as ("reject" | "offline" | "lost")[],
    editResponse: undefined as Promise<void> | undefined,
    id: 123,
    drop: () => poll?.(new Response(null, { status: 502 })),
  };
  const sent: {
    text: string;
    message_thread_id?: number;
    photo?: unknown;
    entities?: { type: string; offset: number; length: number }[];
    reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] };
  }[] = [];
  let poll: ((r: Response) => void) | undefined;
  const provider = new FakeProvider(script);
  const ok = (result: unknown) => Response.json({ ok: true, result });
  const api: FetchLike = async (url, init) => {
    const method = new URL(url).pathname.split("/").at(-1) ?? "";
    calls.push(method);
    switch (method) {
      case "getFile":
        return ok({ file_path: "documents/sales.csv", file_size: network.bytes.length });
      case "sales.csv":
        return new Response(network.bytes);
      case "getMe":
        if (network.failures > 0) {
          network.failures--;
          return new Response(null, { status: 502 });
        }
        return ok({
          id: network.id,
          is_bot: true,
          username: "test_bot",
          has_topics_enabled: network.topics,
        });
      case "getWebhookInfo":
        return ok({ url: "" });
      case "getUpdates":
        return new Promise<Response>((resolve, reject) => {
          poll = resolve;
          init.signal?.addEventListener(
            "abort",
            () => {
              if (poll === resolve) poll = undefined;
              reject(Error("cancelled"));
            },
            { once: true },
          );
        });
      case "createForumTopic":
        return ok({
          message_thread_id: 100 + calls.filter((c) => c === "createForumTopic").length,
        });
      case "sendDocument":
      case "sendPhoto": {
        const form = init.body instanceof FormData ? init.body : undefined;
        const fields = form
          ? {
              photo: form.get("photo"),
              document: form.get("document"),
              caption: form.get("caption"),
              reply_markup: form.get("reply_markup"),
              message_thread_id: form.get("message_thread_id"),
            }
          : JSON.parse(String(init.body));
        const message_thread_id = fields.message_thread_id
          ? Number(fields.message_thread_id)
          : undefined;
        if (method === "sendDocument") {
          if (!form || !(fields.document instanceof File)) throw Error("Expected multipart file");
          if (beforeUpload) {
            if (!init.signal) throw Error("Missing upload signal");
            await beforeUpload(init.signal);
          }
          documents.push(fields.document);
          sent.push({
            text: fields.document.name,
            ...(message_thread_id && { message_thread_id }),
          });
          return ok({ message_id: sent.length + 2, document: { file_id: "doc-1" } });
        }
        const photo = [{ file_id: "cover-1" }];
        sent.push({
          ...fields,
          text: fields.caption,
          reply_markup: form ? JSON.parse(fields.reply_markup) : fields.reply_markup,
          message_thread_id,
        });
        return ok({ message_id: sent.length + 2, photo });
      }
      case "editMessageCaption":
      case "editMessageText": {
        const failure = network.editFailures.shift();
        if (failure === "reject") return Response.json({ ok: false }, { status: 400 });
        if (failure === "offline") throw Error("Edit not delivered");
        const msg = JSON.parse(String(init.body));
        const index = msg.message_id - 3;
        sent[index] = { ...sent[index], ...msg, text: msg.caption ?? msg.text };
        if (network.editResponse) await network.editResponse;
        if (failure === "lost") throw Error("Edit response lost");
        return ok({ message_id: msg.message_id });
      }
      case "sendMessage":
        sent.push(JSON.parse(String(init.body)));
        return ok({ message_id: sent.length + 2 });
      case "setMyCommands":
        network.commands = JSON.parse(String(init.body)).commands.map(
          (item: { command: string }) => item.command,
        );
        return ok(true);
      case "sendChatAction":
      case "setChatMenuButton":
      case "editMessageReplyMarkup":
      case "answerCallbackQuery":
        return ok(true);
      default:
        throw Error("Unexpected method");
    }
  };
  let sendAdvance = 0;
  const create = () =>
    createApp({
      env,
      token: "local",
      trustCheck: (p) => p.startsWith(`${root}/`) || p.startsWith(`${root}\\`),
      build: makeSessionBuild({
        env,
        providerFactory: () => {
          if (local) return local;
          throw Error("Local agent forbidden");
        },
      }),
      channels: {
        fetch: api,
        model: { provider, model },
        sendClock: () => performance.now() + sendAdvance,
      },
    });
  const app = create();
  const { state } = app;
  state.channels.start();
  // Запросы клиента проходят через маршруты и авторизацию сервера без открытия порта.
  let live = app;
  const client = new LunaClient({
    baseUrl: "http://luna.invalid",
    token: "local",
    fetch: async (url, init) => live.request(url, init),
  });
  async function restart() {
    await shutdown(live);
    live = create();
    live.state.channels.start();
    return live.state;
  }
  close.push(async () => {
    await shutdown(live);
    cleanup(tmp);
  });
  let counter = 0;
  async function send(
    text: string,
    button?: number,
    threadId?: number,
    date?: number,
    replyTo?: number,
  ) {
    const source = button ? sent[button - 3] : undefined;
    const topic = threadId ?? source?.message_thread_id;
    const thread = topic ? { message_thread_id: topic, is_topic_message: true } : {};
    await waitFor(() => !!poll);
    const callback = poll;
    poll = undefined;
    const id = ++counter;
    callback?.(
      ok([
        {
          update_id: id,
          ...(button
            ? {
                callback_query: {
                  id: `button${id}`,
                  data: text,
                  from: { id: 777, is_bot: false, username: "tester" },
                  message: {
                    ...thread,
                    ...(!!source?.photo && { photo: [{ file_id: "cover-1" }] }),
                    message_id: button,
                    reply_markup: sent[button - 3]?.reply_markup,
                    from: { id: 123, is_bot: true },
                    chat: { id: 777, type: "private" },
                    date: Math.floor(Date.now() / 1000),
                  },
                },
              }
            : {
                message: {
                  ...thread,
                  message_id: id,
                  ...(replyTo && {
                    reply_to_message: {
                      ...thread,
                      message_id: replyTo,
                      from: { id: 123, is_bot: true },
                      chat: { id: 777, type: "private" },
                      text: sent[replyTo - 3]?.text,
                      reply_markup: sent[replyTo - 3]?.reply_markup,
                    },
                  }),
                  date: date ?? Math.floor(Date.now() / 1000),
                  text,
                  from: { id: 777, is_bot: false, username: "tester" },
                  chat: { id: 777, type: "private" },
                },
              }),
        },
      ]),
    );
  }
  async function pair({
    control,
    ...options
  }: Pick<ChannelStatus, "projectMode" | "control"> = {}) {
    const s = await client.channel({ action: "setup", token: "123:fake_token_only_for_tests" });
    expect(s.state).toBe("pairing");
    await send(`/start ${new URL(s.link ?? "").searchParams.get("start")}`);
    await waitFor(() => state.channels.status().state === "confirm");
    const connected = await client.channel({
      action: "confirm",
      account: (await client.channels()).account ?? "",
      ...options,
    });
    const { binding } = connected;
    if (!binding) throw Error("No binding");
    expect(connected.control).toBe("session");
    if (control && control !== "session") {
      const before = Date.now();
      const enabled = await client.channel({ action: "control", binding, control });
      expect(enabled.control).toBe(control);
      // Реальный выбор на хосте должен зафиксировать controlChangedAt.
      expect(new ChannelRoutes(live.state).acceptsDate(binding, before)).toBe(false);
      setSystemTime(Date.now() + 1000);
    }
    return binding;
  }
  async function desktopChat(title: string, answer: string, workdir?: string) {
    const chat = workdir
      ? { id: await client.createSession(workdir), workdir }
      : await client.createPersonalSession();
    const { id } = chat;
    state.log.setTitle(id, title);
    state.log.append(id, "turn_started", { turn_id: "desktop" });
    state.log.append(id, "user", { message: userMessage("Что известно?") });
    state.log.append(id, "assistant", { message: assistantMessage([textBlock(answer)]) });
    state.log.append(id, "turn_done", { turn_id: "desktop" });
    return chat;
  }
  async function telegram(
    text: string,
    menu?: (typeof sent)[number],
    threadId?: number,
    date?: number,
  ) {
    // Пропускаем секундный интервал между ответами бота только на тестовых часах.
    sendAdvance += 1000;
    const start = sent.length;
    const index = menu ? sent.indexOf(menu) : start;
    if (index < 0) throw Error("Menu already replaced");
    await send(text, menu ? index + 3 : undefined, threadId, date);
    // Навигация заменяет меню, решение по правке приходит отдельным сообщением.
    await waitFor(() => sent[index] !== menu || sent.length > start);
    const reply = sent[start] ?? sent[index];
    if (!reply) throw Error("Missing Telegram reply");
    return reply;
  }
  function click(menu: (typeof sent)[number], name: string) {
    const button = menu.reply_markup?.inline_keyboard.flat().find((b) => b.text.includes(name));
    if (!button) throw Error(`Missing button ${name} in ${menu.text}`);
    return telegram(button.callback_data, menu);
  }
  return {
    env,
    network,
    documents,
    holdUpload,
    restart,
    path,
    file,
    client,
    state,
    send,
    pair,
    desktopChat,
    telegram,
    click,
    calls,
    sent,
    provider,
    app,
  };
}

test("closed mode refuses setup and performs no calls", async () => {
  const { client, calls, app } = setup([], true);
  expect((await client.channels()).state).toBe("closed");
  expect((await client.channel({ action: "setup", token: "123:fake_only" })).state).toBe("closed");
  expect(await client.channel({ action: "control", binding: "unknown", control: "full" })).toEqual({
    state: "closed",
    projects: [],
  });
  expect((await app.request("/channels")).status).toBe(401);
  expect(calls).toHaveLength(0);
});
test("private chat, duplicate update, blocked command, host-only pairing and revocation", async () => {
  const { client, state, calls, pair, send, provider, sent } = setup([FakeProvider.text("Поняла")]);
  expect(calls).toHaveLength(0);
  const binding = await pair({ control: "limited" });
  await send("Привет");
  await waitFor(() => sent.length > 0);
  expect(sent[0]?.text).toContain("Поняла");
  const names = provider.requests[0]?.tools.map((t) => t.name);
  expect(names).not.toContain("execute");
  expect(names).not.toContain("read_file");
  expect(names).toContain("schedule_task");
  await state.channels.settled();
  const cache = state.log.channels();
  for (let i = 0; i < 270; i++) {
    const event = `cmd${i}`;
    cache.enqueue(binding, event, "", Date.now(), "");
    cache.mark(binding, event, "command");
  }
  expect(cache.exists(binding, "123:2")).toBe(true);
  await state.channels.receive({ binding, id: "123:2", at: Date.now(), text: "дубль" });
  await state.channels.settled();
  expect(provider.requests.length).toBe(1);
  await state.channels.receive({ binding, id: "123:3", at: Date.now(), text: "/access full" });
  await client.channel({ action: "unlink" });
  await state.channels.receive({ binding, id: "123:4", at: Date.now(), text: "Привет" });
  expect(provider.requests.length).toBe(1);
  expect(state.log.list()[0]?.title).toContain("Telegram");
});
test("approval is single-use, pinned to project and file revision", async () => {
  const { state, path, file, provider, sent, client, pair } = setup([
    FakeProvider.call("read_file", { file_path: "orders.log" }),
    FakeProvider.call("edit_file", {
      file_path: "orders.log",
      old_string: "PAY-408",
      new_string: "timeout",
    }),
    FakeProvider.text("Конец"),
    FakeProvider.text("Другой проект"),
  ]);
  const other = join(path, "..", "Payments");
  mkdirSync(other);
  const binding = await pair({ control: "limited" });
  await client.channel({
    action: "projects",
    binding,
    projects: [
      { path, access: "edit" },
      { path: other, access: "read" },
    ],
  });
  const send = (id: string, text: string) =>
    state.channels.receive({ binding, id, at: Date.now(), text });
  await send("1", "/project Orders");
  await send("2", "исправь");
  await waitFor(() => sent.some((s) => s.text.includes("PAY-408")));
  const token = sent
    .find((s) => s.text.includes("PAY-408"))
    ?.reply_markup?.inline_keyboard.flat()
    .find((b) => b.callback_data.startsWith("/yes"))?.callback_data;
  if (!token) throw Error("Missing approval action");
  expect(JSON.stringify(provider.requests[1]?.messages)).toContain("142 PAY-408");
  writeFileSync(file, "updated 142 PAY-408");
  await send("3", "/project Payments");
  await send("4", token);
  await send("5", token);
  await waitFor(() => provider.requests.length === 3);
  expect(readFileSync(file, "utf8")).toBe("updated 142 PAY-408");
  expect(JSON.stringify(provider.requests[2]?.messages)).toContain("изменился");
  await send("6", "как дела?");
  await waitFor(() => provider.requests.length === 4);
  expect(JSON.stringify(provider.requests[3]?.messages)).not.toContain("PAY-408");
  expect(provider.requests[3]?.tools.map((t) => t.name)).not.toContain("edit_file");
  await state.channels.settled();
  expect(sent.find((s) => s.text.endsWith("Конец"))?.text).toStartWith("Из чата «Orders · ");
  expect(sent.find((s) => s.text.endsWith("Другой проект"))?.text).toBe("Другой проект");
}, 12000);
test("reminder created on phone stays in this binding, delivery needs no model", async () => {
  const { client, state, pair, send, sent, provider, calls, network } = setup([
    FakeProvider.call("schedule_task", {
      kind: "reminder",
      type: "once",
      in_seconds: 8,
      task_title: "Кофе",
      text: "Пора выпить кофе!",
    }),
    FakeProvider.text("Напомню через восемь секунд."),
  ]);
  const binding = await pair({ control: "limited" });
  await send("напомни про кофе через 8 секунд");
  await waitFor(() => sent.length > 0);
  await state.channels.settled();
  const task = (await client.planner()).tasks[0];
  expect(task?.delivery).toBe("telegram");
  expect(task?.binding?.id).toBe(binding);
  expect(task?.state).toBe("active");
  expect(JSON.stringify(sent)).not.toContain("/confirm ");
  await waitFor(() => calls.filter((c) => c === "getUpdates").length >= 3);
  network.drop();
  await waitFor(() => state.channels.status().state === "error");
  state.planner.tick(state, task?.nextAt ?? 0);
  await state.planner.settled();
  expect(sent.at(-1)?.text).toContain("Пора выпить кофе!");
  expect(provider.requests.length).toBe(2);
}, 9000);

test("reviewed edit applies only once and a bounded file check sees the new version", async () => {
  const { state, path, file, provider, sent, client, pair } = setup([
    FakeProvider.call("read_file", { file_path: "orders.log" }),
    FakeProvider.call("edit_file", {
      file_path: "orders.log",
      old_string: "PAY-408",
      new_string: "timeout",
    }),
    FakeProvider.call("check_file", { file_path: "orders.log", contains: "timeout" }),
    FakeProvider.text("Готово"),
  ]);
  const binding = await pair({ control: "limited" });
  const send = (id: string, text: string) =>
    state.channels.receive({ binding, id, at: Date.now(), text });
  await client.channel({ action: "projects", binding, projects: [{ path, access: "edit" }] });
  await send("one", "/project 1");
  await send("two", "замени код и проверь");
  await waitFor(() => sent.some((s) => s.text.includes("PAY-408")));
  const token = sent
    .find((s) => s.text.includes("PAY-408"))
    ?.reply_markup?.inline_keyboard.flat()
    .find((b) => b.callback_data.startsWith("/yes"))?.callback_data;
  if (!token) throw Error("Missing approval action");
  expect(readFileSync(file, "utf8")).toBe("142 PAY-408");
  await send("three", token);
  await waitFor(() => provider.requests.length === 4);
  expect(readFileSync(file, "utf8")).toBe("142 timeout");
  expect(JSON.stringify(provider.requests[3]?.messages)).toContain("Фрагмент найден");
});

test("old account cannot issue grants, and read-only sessions cannot use local capabilities", async () => {
  const { state, path, provider, client, pair } = setup([
    FakeProvider.call("read_file", { file_path: "../no.txt" }),
    FakeProvider.call("read_file", { file_path: "private.key" }),
    FakeProvider.call("read_file", { file_path: "info.txt" }),
    FakeProvider.text("Без доступа"),
  ]);
  const binding = await pair({ control: "limited" });
  writeFileSync(join(path, "info.txt"), "password=do-not-send");
  writeFileSync(join(path, "private.key"), "do-not-send");
  const stale = await client.channel({
    action: "projects",
    binding: "old",
    projects: [{ path, access: "edit" }],
  });
  expect(stale.state).toBe("error");
  expect((await client.channels()).projects).toEqual([]);
  await client.channel({ action: "projects", binding, projects: [{ path, access: "read" }] });
  const send = (id: string, text: string) =>
    state.channels.receive({ binding, id, at: Date.now(), text });
  await send("select", "/project 1");
  await send("read", "прочитай данные");
  await waitFor(() => provider.requests.length === 4);
  expect(provider.requests[0]?.tools.map((t) => t.name).sort()).toEqual([
    "ask_user",
    "check_file",
    "list_files",
    "read_file",
    "send_file",
    "send_text_file",
  ]);
  expect(JSON.stringify(provider.requests)).not.toContain("do-not-send");
  await client.channel({ action: "projects", binding, projects: [] });
  expect((await client.channels()).selected).toBeUndefined();
});

test("accepted jobs survive a restart without executing interrupted turns again", async () => {
  const { state, provider, pair, send, sent, restart } = setup([
    FakeProvider.text("Первый"),
    FakeProvider.text("Второй"),
  ]);
  const binding = await pair({ control: "limited" });
  await send("начать");
  await waitFor(() => sent.length === 1);
  await state.channels.settled();
  const store = state.log.channels();
  const session = state.log.list()[0]?.id;
  if (!session) throw Error("Missing session");
  store.enqueue(binding, "interrupted", session, Date.now(), "не повторять");
  store.mark(binding, "interrupted", "running");
  store.enqueue(binding, "pending", session, Date.now(), "продолжить");
  store.enqueue(binding, "sent?", session, Date.now(), "");
  store.mark(binding, "sent?", "sending", "не пересылать");
  const next = await restart();
  await waitFor(() => next.log.channels().latest(binding, session)?.state === "interrupted");
  await waitFor(() => provider.requests.length === 2);
  expect(JSON.stringify(provider.requests[1]?.messages)).not.toContain("не повторять");
  expect(JSON.stringify(provider.requests[1]?.messages)).toContain("продолжить");
  expect(next.log.list()).toHaveLength(1);
});

test("private paths in a hidden patch cannot be approved, and revocation clears pending work", async () => {
  expect(safeReply("source /srv/My Project/file.txt\nC:\\Users\\My Work\\report")).toBe(
    "source [локальный путь]\n[локальный путь]",
  );
  expect(safeReply("/projects\n/help")).toBe("/projects\n/help");
  const { state, path, file, sent, client, pair } = setup([
    FakeProvider.call("read_file", { file_path: "orders.log" }),
    FakeProvider.call("edit_file", {
      file_path: "orders.log",
      old_string: "PAY-408",
      new_string: "/srv/My Project/private",
    }),
    FakeProvider.text("Ответ"),
  ]);
  const binding = await pair({ control: "limited" });
  const send = (id: string, text: string) =>
    state.channels.receive({ binding, id, text, at: Date.now() });
  await client.channel({ action: "projects", binding, projects: [{ path, access: "edit" }] });
  await send("one", "/project 1");
  await send("two", "измени");
  await waitFor(() => sent.some((s) => s.text.includes("[локальный путь]")));
  const buttons = sent
    .find((s) => s.text.includes("[локальный путь]"))
    ?.reply_markup?.inline_keyboard.flat();
  expect(buttons).toHaveLength(1);
  const reject = buttons?.[0]?.callback_data;
  if (!reject?.startsWith("/no ")) throw Error("No rejection button");
  const session = state.log.list()[0]?.id;
  if (!session) throw Error("No session");
  const row = (await client.listAllSessions()).find((x) => x.id === session);
  expect(row?.activeRunId).toBeTruthy();
  expect(await client.cancel(session, "other")).toBe(false);
  await send("forged", reject.replace("/no ", "/yes "));
  expect(state.manager.get(session)?.status).toBe("waiting");
  await client.channel({ action: "projects", binding, projects: [] });
  await state.channels.settled();
  expect(readFileSync(file, "utf8")).toBe("142 PAY-408");
  expect(state.log.channels().latest(binding, session)).toMatchObject({
    state: "revoked",
    body: "",
    result: "",
  });
});
test("profile confirmation cannot silently trust HOME or persist a half-paired bot", async () => {
  const { env, client, send, state } = setup();
  if (!env.HOME) throw Error("Test home missing");
  env.LUNA_PERSONAL_DIR = env.HOME;
  const pairing = await client.channel({ action: "setup", token: "123:fake_token_only_for_tests" });
  await send(`/start ${new URL(pairing.link ?? "").searchParams.get("start")}`);
  await waitFor(() => state.channels.status().state === "confirm");
  const confirm = { action: "confirm" as const, account: (await client.channels()).account ?? "" };
  await client.channel(confirm).catch(() => {});
  expect((await client.channels()).binding).toBeUndefined();
  delete env.LUNA_PERSONAL_DIR;
  expect((await client.channel(confirm)).state).toBe("connected");
});
for (const valid of [true, false])
  test(`recovery waits for identity and resumes queued tasks only for the same bot (valid=${valid})`, async () => {
    const { state, pair, provider, restart, network } = setup([
      FakeProvider.text("Ответ 1"),
      FakeProvider.text("Ответ 2"),
    ]);
    const binding = await pair({ control: "limited" });
    await state.channels.receive({ binding, id: "new", text: "/new", at: Date.now() });
    await state.channels.settled();
    const session = state.log.list()[0]?.id;
    if (!session) throw Error("Missing session");
    const store = state.log.channels();
    store.enqueue(binding, "one", session, Date.now(), "один");
    store.mark(binding, "one", "starting");
    store.enqueue(binding, "two", session, Date.now(), "два");
    if (valid) network.failures = 1;
    else network.id = 456;
    const next = await restart();
    await waitFor(() => next.channels.status().state === "error");
    expect(provider.requests).toHaveLength(0);
    if (valid) {
      await waitFor(() => provider.requests.length === 2);
      await next.channels.settled();
      expect(next.log.channels().latest(binding, session)?.state).toBe("sent");
    }
  }, 7500);

test("disabling a running turn keeps /status and /tasks consistent after restart and enable", async () => {
  const { state, pair, client, path, send, sent, provider, restart } = setup([
    FakeProvider.call("read_file", { file_path: "orders.log" }),
    FakeProvider.call("edit_file", {
      file_path: "orders.log",
      old_string: "PAY-408",
      new_string: "timeout",
    }),
  ]);
  const binding = await pair({ control: "limited" });
  await client.channel({ action: "projects", binding, projects: [{ path, access: "edit" }] });
  await send("/project 1");
  await send("исправь");
  await waitFor(() => sent.some((message) => message.text.includes("PAY-408")));
  const session = state.log.list()[0]?.id;
  if (!session) throw Error("Missing session");
  expect(state.log.channels().latest(binding, session)?.state).toBe("running");
  expect((await client.channel({ action: "disable" })).state).toBe("disabled");
  await state.channels.settled();
  expect(state.manager.get(session)?.status).toBe("cancelled");

  const next = await restart();
  expect(next.channels.status().state).toBe("disabled");
  expect(next.log.channels().latest(binding, session)?.state).toBe("cancelled");
  expect(await next.channels.change({ action: "enable" })).toMatchObject({
    state: "connected",
    binding,
    selected: path,
  });
  await send("/status");
  await waitFor(() => sent.some((message) => message.text.includes("Остановлено")));
  await send("/tasks");
  await waitFor(() => sent.some((message) => message.text === "Нет активных задач."));
  expect(next.log.channels().latest(binding, session)?.state).toBe("cancelled");
  expect(provider.requests).toHaveLength(2);
}, 9000);

test("a stale second client cannot restore a grant or disconnect a new account", async () => {
  const { client, pair, path } = setup();
  const binding = await pair();
  const grant = { path, access: "read" as const };
  const first = await client.channel({ action: "projects", binding, projects: [grant] });
  if (!first.revision) throw Error("Missing channel revision");
  const revoked = await client.channel({
    action: "projects",
    binding,
    projects: [],
    expectedRevision: first.revision,
  });
  expect(revoked.revision).not.toBe(first.revision);
  const stale = await client.channel({
    action: "projects",
    binding,
    projects: [grant],
    expectedRevision: first.revision,
  });
  expect(stale.error).toBeTruthy();
  expect((await client.channels()).projects).toEqual([]);
  const replacement = await pair();
  expect(replacement).not.toBe(binding);
  const staleUnlink = await client.channel({ action: "unlink", expectedRevision: first.revision });
  expect(staleUnlink.error).toBeTruthy();
  expect((await client.channels()).binding).toBe(replacement);
});

test("untrust and re-add while the bot is off never restores a grant", async () => {
  const { client, path, pair } = setup();
  const binding = await pair();
  await client.addProject(path);
  await client.channel({ action: "projects", binding, projects: [{ path, access: "edit" }] });
  expect((await client.channels()).projects).toHaveLength(1);
  await client.channel({ action: "disable" });
  await client.removeProject(path);
  await client.addProject(path);
  expect((await client.channel({ action: "enable" })).projects).toEqual([]);
});

test("forget uses the stored project identity even after a directory was replaced", async () => {
  const { client, env, path, pair } = setup();
  const binding = await pair();
  const other = `${path}-other`;
  mkdirSync(other);
  await client.addProject(path);
  await client.addProject(other);
  setProjectAccess(path, "full", env);
  setProjectAccess(other, "full", env);
  const before = await client.channel({
    action: "projects",
    binding,
    projects: [{ path, access: "edit" }],
  });
  renameSync(path, `${path}-moved`);
  symlinkSync(other, path, "junction");
  try {
    expect((await client.listProjects()).map((p) => p.workdir)).toContain(path);
    await client.removeProject(path);
    await expect(client.removeProject(path)).rejects.toThrow();
  } finally {
    unlinkSync(path);
    renameSync(`${path}-moved`, path);
  }
  const after = await client.channels();
  expect(after.revision).not.toBe(before.revision);
  expect(after.projects).toEqual([]);
  const listed = (await client.listProjects()).map((p) => p.workdir);
  expect(listed).not.toContain(path);
  expect(listed).toContain(other);
  expect(projectAccessOf(path, env)).toBeNull();
  expect(projectAccessOf(other, env)).toBe("full");
});

test("recreating a personal folder cannot revive the previous Telegram session", async () => {
  const { client, state, send, sent, pair } = setup([FakeProvider.text("Поняла")]);
  const binding = await pair({ control: "limited" });
  await send("Привет");
  await waitFor(() => sent.length > 0);
  await state.channels.settled();
  const store = state.log.channels();
  const personal = () => JSON.parse(store.config(binding) ?? "{}").personal;
  const old = personal();
  expect(old.session).toBeTruthy();
  store.enqueue(binding, "waiting", old.session, Date.now(), "private");
  const before = await client.channels();
  await client.removeProject(old.path);
  await client.addProject(old.path);
  expect(personal().version).not.toBe(old.version);
  expect(personal().session).toBeUndefined();
  expect((await client.channels()).revision).not.toBe(before.revision);
  expect(store.queue(binding)).toHaveLength(0);
  expect(store.latest(binding, old.session)).toMatchObject({
    state: "revoked",
    body: "",
    result: "",
  });
});

test("deleting a Telegram chat removes cached messages but keeps duplicate receipts", async () => {
  const { state, send, sent, pair } = setup([FakeProvider.text("Поняла")]);
  const binding = await pair({ control: "limited" });
  await send("Привет");
  await waitFor(() => sent.length > 0);
  await state.channels.settled();
  const store = state.log.channels();
  const id = state.log.list()[0]?.id;
  if (!id) throw Error("Missing chat");
  const job = store.latest(binding, id);
  expect(job?.result).toContain("Поняла");
  expect(state.log.delete(id)).toBe(true);
  expect(store.latest(binding, id)).toBeNull();
  expect(store.exists(binding, job?.event ?? "")).toBe(true);
  // Recovery also covers profiles with old jobs left behind before the delete trigger.
  store.enqueue(binding, "orphan", id, Date.now(), "private");
  store.recover(binding);
  expect(store.latest(binding, id)).toBeNull();
  expect(store.exists(binding, "orphan")).toBe(true);
});

test("plain replies, native typing, old doubled delivery labels never reach the next model request", async () => {
  const { state, calls, pair, provider, sent } = setup([
    FakeProvider.text("Привет!"),
    FakeProvider.text("Личное · №2\nЛичное · №2\nВсё хорошо."),
  ]);
  const binding = await pair({ control: "limited" });
  const send = async (id: string, text: string) => {
    await state.channels.receive({ binding, id, text, at: Date.now() });
    await state.channels.settled();
  };
  await send("old", "Привет");
  expect(sent[0]?.text).toBe("Привет!");
  expect(calls.indexOf("sendChatAction")).toBeGreaterThan(-1);
  expect(calls.indexOf("sendChatAction")).toBeLessThan(calls.indexOf("sendMessage"));
  const store = state.log.channels();
  store.mark(binding, "old", "sent", "Личное · №1\nПривет!");
  await send("status", "/status");
  expect(sent.at(-1)?.text).not.toContain("Личное · №");
  await send("current", "Как дела?");
  expect(JSON.stringify(provider.requests.at(-1)?.messages)).not.toContain("Личное · №");
  expect(JSON.stringify(provider.requests.at(-1)?.messages)).toContain("Привет!");
  expect(sent.at(-1)?.text).toBe("Всё хорошо.");
  expect(store.latest(binding, state.log.list()[0]?.id ?? "")?.result).toBe("Всё хорошо.");
  expect(JSON.stringify(state.log.records(state.log.list()[0]?.id ?? ""))).not.toContain(
    "Личное · №2",
  );
  await send("cmd", "/menu");
  expect(
    sent
      .at(-1)
      ?.reply_markup?.inline_keyboard.flat()
      .map((b) => b.callback_data),
  ).toContainEqual(expect.stringMatching(/^\/chats [a-f0-9]{32}\.1$/));
  expect(calls.filter((c) => c === "sendChatAction")).toHaveLength(2);
  expect(provider.requests).toHaveLength(2);
}, 10000);

test("default pairing discovers existing and future projects and continues a desktop chat across restart", async () => {
  const local = new FakeProvider([FakeProvider.text("Платёж найден")]);
  const { client, path, pair, desktopChat, telegram, click, provider, restart } = setup(
    [],
    false,
    local,
  );
  await client.addProject(path);
  await desktopChat("Корзина", "В корзине три заказа", path);
  const binding = await pair();
  expect(await client.channels()).toMatchObject({
    projectMode: "all",
    projects: [{ path, access: "edit", chats: true }],
  });
  const first = await telegram("/projects");
  expect(first.text).toContain("Все проекты и чаты");
  await click(first, "Orders");
  await desktopChat("Возвраты", "Возврат одобрен", path);
  const chats = await telegram("/chats");
  expect(JSON.stringify(chats.reply_markup)).toContain("Возвраты");
  const opened = await click(chats, "Корзина");
  expect(opened.text).not.toContain("В корзине три заказа");
  expect((await telegram("/history")).text).toContain("В корзине три заказа");

  const other = join(path, "..", "Payments");
  mkdirSync(other);
  await client.addProject(other);
  const chat = await desktopChat("Сверка", "Номер платежа 142", other);
  // Telegram должен увидеть проект без обновления настроек канала на компьютере.
  const projects = await telegram("/projects");
  expect(JSON.stringify(projects.reply_markup)).toContain("Orders");
  await click(projects, "Payments");
  expect((await client.channels()).projects).toContainEqual({
    path: other,
    access: "edit",
    chats: true,
  });
  const payment = await click(await telegram("/chats"), "Сверка");
  expect(payment.text).not.toContain("Номер платежа 142");
  expect((await click(payment, "История")).text).toContain("Номер платежа 142");
  expect(provider.requests).toHaveLength(0);

  const next = await restart();
  expect(next.channels.status()).toMatchObject({
    binding,
    projectMode: "all",
    control: "session",
    selected: other,
  });
  expect((await telegram("Найди платёж")).text).toBe("Платёж найден");
  expect(JSON.stringify(local.requests[0]?.messages)).toContain("Номер платежа 142");
  expect(local.requests[0]?.tools.map((t) => t.name)).toContain("edit_file");
  expect(next.log.channels().latest(binding, chat.id)?.body).toBe("Найди платёж");
  expect((await telegram("/history")).text).toMatch(/Номер платежа 142.*Платёж найден/s);
  expect(local.requests).toHaveLength(1);
  expect(provider.requests).toHaveLength(0);
});

test("restricting all projects revokes personal desktop history and old buttons but keeps the bot chat", async () => {
  const { client, path, pair, desktopChat, telegram, click, provider } = setup([
    FakeProvider.text("Ответ бота"),
    FakeProvider.text("Встречаемся в пятницу"),
  ]);
  await client.addProject(path);
  const personal = await desktopChat("Отпуск", "Вылет в пятницу");
  const binding = await pair({ control: "limited" });
  await telegram("Чат с ботом");
  await desktopChat("Билеты", "Место у окна");
  const oldProjects = await telegram("/projects");
  await click(await telegram("/projects"), "Личное");
  const oldChats = await telegram("/chats");
  expect(JSON.stringify(oldChats.reply_markup)).toContain("Билеты");
  const opened = await click(await telegram("/chats"), "Отпуск");
  expect(opened.text).not.toContain("Вылет в пятницу");
  expect((await telegram("/history")).text).toContain("Вылет в пятницу");
  await telegram("Когда встречаемся?");
  expect(JSON.stringify(provider.requests[1]?.messages)).toContain("Вылет в пятницу");
  expect(provider.requests[1]?.tools.map((t) => t.name)).not.toContain("read_file");
  expect(await client.history(personal.id, personal.workdir)).toContainEqual(
    expect.objectContaining({ role: "assistant", content: "Встречаемся в пятницу" }),
  );

  const restricted = await client.channel({
    action: "projects",
    binding,
    projectMode: "selected",
    projects: [],
  });
  expect(restricted).toMatchObject({ projectMode: "selected", projects: [] });
  expect((await click(oldProjects, "Orders")).text).toContain("недоступен");
  expect((await telegram("/history")).text).not.toContain("пятницу");
  const chats = await telegram("/chats");
  expect(JSON.stringify(chats)).not.toMatch(/Отпуск|Билеты/);
  await click(chats, "Чат с ботом");
  expect((await click(opened, "История")).text).toContain("недоступна");
  expect((await telegram("/history")).text).toContain("Ответ бота");

  const restored = await client.channel({
    action: "projects",
    binding,
    projectMode: "all",
    projects: [],
  });
  expect(restored.projectMode).toBe("all");
  expect(restored.projects).toEqual([{ path, access: "edit", chats: true }]);
  expect((await click(oldChats, "Отпуск")).text).toContain("недоступен");
  await click(await telegram("/chats"), "Отпуск");
  expect((await telegram("/history")).text).toContain("Встречаемся в пятницу");
  expect(provider.requests).toHaveLength(2);
});

test("selected at confirmation starts empty, persists and only exposes explicitly granted chats", async () => {
  const { client, path, pair, desktopChat, telegram, click, provider, restart } = setup();
  await client.addProject(path);
  await desktopChat("Заказы", "Отгружено 15", path);
  const binding = await pair({ projectMode: "selected" });
  expect(await client.channels()).toMatchObject({ projectMode: "selected", projects: [] });
  const projects = await telegram("/projects");
  expect(projects.text).toContain("Выбранные проекты");
  expect(JSON.stringify(projects)).not.toContain("Orders");
  await desktopChat("Дневник", "Личная запись");
  expect(JSON.stringify(await telegram("/chats"))).not.toContain("Дневник");

  const grant = { path, access: "read" as const, chats: true };
  await client.channel({ action: "projects", binding, projectMode: "selected", projects: [grant] });
  const other = join(path, "..", "Payments");
  mkdirSync(other);
  await client.addProject(other);
  const next = await restart();
  expect(next.channels.status()).toMatchObject({
    binding,
    control: "session",
    projectMode: "selected",
    projects: [grant],
  });
  const allowed = await telegram("/projects");
  expect(JSON.stringify(allowed)).not.toContain("Payments");
  await click(allowed, "Orders");
  await click(await telegram("/chats"), "Заказы");
  expect((await telegram("/history")).text).toContain("Отгружено 15");
  expect(provider.requests).toHaveLength(0);
});

test("D9.2 · старый клиент получает строгий статус без control на GET и POST", async () => {
  const { client, pair, app } = setup();
  const binding = await pair({ control: "limited" });
  const legacy = ChannelStatus.omit({ control: true });
  const changed = await client.channel({ action: "control", binding, control: "ask" });
  expect(changed.control).toBe("ask");
  const headers = { authorization: "Bearer local", "content-type": "application/json" };
  for (const method of ["GET", "POST"]) {
    const response = await app.request("/channels", {
      method,
      headers,
      ...(method === "POST" && {
        body: JSON.stringify({ action: "projects", binding, projects: [] }),
      }),
    });
    expect(response.status).toBe(200);
    expect(legacy.parse(await response.json())).toMatchObject({ state: "connected", binding });
  }
  expect((await client.channels()).control).toBe("ask");
});

test("D9.2 · Telegram отсекает старые сообщения и секунду смены режима даже после перезапуска", async () => {
  const local = new FakeProvider([FakeProvider.text("Принято")]);
  const { client, pair, telegram, restart, provider } = setup([], false, local);
  const binding = await pair({ control: "limited" });
  const second = Math.floor(Date.now() / 1000) + 1;
  setSystemTime(second * 1000);
  const changed = await client.channel({ action: "control", binding, control: "full" });
  expect(changed.control).toBe("full");
  setSystemTime((second + 5) * 1000);
  const state = await restart();
  for (const date of [second - 60, second]) {
    const reply = await telegram("Старая задача", undefined, undefined, date);
    expect(reply.text).toContain("устарело");
  }
  expect(local.requests).toHaveLength(0);
  expect(provider.requests).toHaveLength(0);
  expect(state.log.channels().queue(binding)).toHaveLength(0);
  const fresh = await telegram("Новая задача", undefined, undefined, second + 1);
  expect(fresh.text).toContain("Принято");
  expect(local.requests).toHaveLength(1);
});

test("D9.2 · только хост меняет режим, старые подтверждения и очередь отзываются", async () => {
  const { client, path, pair, send, telegram, click, state, provider, documents } = setup([
    FakeProvider.call("send_file", { file_path: "orders.log" }),
  ]);
  await client.addProject(path);
  const binding = await pair({ control: "limited" });
  await telegram("/control full");
  const initial = await client.channels();
  expect(initial.control).toBe("limited");
  expect(provider.requests).toHaveLength(0);
  expect(
    (await client.channel({ action: "control", binding: "other", control: "full" })).error,
  ).toBeTruthy();
  await click(await telegram("/projects"), "Orders");
  const prompt = await telegram("Пришли orders.log");
  // В том же чате новый ввод прервал бы запрос подтверждения до смены прав.
  const held = new ChannelRoutes(state).current(binding, true);
  if (!held) throw Error("Нет второго чата");
  const store = state.log.channels();
  const change = {
    action: "control",
    binding,
    control: "ask",
    expectedRevision: initial.revision,
  } as const;
  let next: ChannelStatus;
  state.runtimes.finishing.add(held);
  try {
    await send("Задача в очереди");
    await waitFor(() => store.queue(binding)[0]?.session === held);
    next = await client.channel(change);
  } finally {
    state.runtimes.finishing.delete(held);
  }
  expect(next).toMatchObject({
    binding,
    control: "ask",
    selected: path,
    projectMode: "all",
    projects: initial.projects,
  });
  expect(next.revision).not.toBe(initial.revision);
  await state.channels.settled();
  expect(store.queue(binding)).toHaveLength(0);
  expect((await click(prompt, "Отправить файл")).text).toContain("закрыт");
  expect((await client.channel({ ...change, control: "full" })).error).toBeTruthy();
  expect((await client.channels()).control).toBe("ask");
  expect(provider.requests).toHaveLength(1);
  expect(documents).toHaveLength(0);
}, 15000);

test("default edit waits for approval and an empty selection revokes it and survives restart", async () => {
  const { client, path, file, pair, telegram, click, state, provider, restart } = setup([
    FakeProvider.call("read_file", { file_path: "orders.log" }),
    FakeProvider.call("edit_file", {
      file_path: "orders.log",
      old_string: "PAY-408",
      new_string: "timeout",
    }),
  ]);
  await client.addProject(path);
  const binding = await pair({ control: "limited" });
  await click(await telegram("/projects"), "Orders");
  const pending = await telegram("Замени код ошибки");
  expect(pending.text).toContain("PAY-408");
  expect(readFileSync(file, "utf8")).toBe("142 PAY-408");
  await client.channel({ action: "projects", binding, projectMode: "selected", projects: [] });
  await state.channels.settled();
  expect((await click(pending, "Разрешить")).text).toContain("закрыт");
  expect(readFileSync(file, "utf8")).toBe("142 PAY-408");
  const next = await restart();
  const status = next.channels.status();
  expect(status).toMatchObject({ binding, projectMode: "selected", projects: [] });
  expect(status.selected).toBeUndefined();
  expect(JSON.stringify(await telegram("/projects"))).not.toContain("Orders");
  expect(provider.requests).toHaveLength(2);
});

test("explicit project chats continue in the same log, without hidden turns, model input or another chat", async () => {
  const { client, path, pair, provider, state, sent } = setup([
    FakeProvider.text("Продолжение на телефоне"),
  ]);
  const binding = await pair({ control: "limited" });
  let n = 0;
  const execute = async (text: string) => {
    await state.channels.receive({ binding, id: `menu-${++n}`, text, at: Date.now() });
    await state.channels.settled();
    return sent.at(-1);
  };
  const grant = (chats: boolean) =>
    client.channel({ action: "projects", binding, projects: [{ path, access: "read", chats }] });
  const id = seed(state.log, path, "Корзина");
  state.log.append(id, "assistant", { message: assistantMessage([textBlock("Предыдущий ответ")]) });
  state.log.append(id, "turn_started", { turn_id: "discarded" });
  state.log.append(id, "user", { message: userMessage("HIDDEN") });
  state.log.append(id, "rewound", { turn_id: "discarded" });
  state.log.append(id, "turn_started", { turn_id: "visible" });
  state.log.append(id, "user", {
    message: userMessage("Продажи"),
    model_message: userMessage("UNSHARED-MATERIAL"),
  });
  state.log.append(id, "assistant", { message: assistantMessage([textBlock("В Орле 82")]) });
  state.log.append(id, "turn_done", { turn_id: "visible" });
  seed(state.log, path, "OTHER-CHAT");
  const sub = seed(state.log, path, "NO-CHILD");
  state.log.setMeta(sub, { kind: "subagent" });
  await grant(false);
  await execute("/project 1");
  const forbidden = await execute("/chats");
  expect(JSON.stringify(forbidden)).not.toContain("Корзина");
  expect(forbidden?.text).toContain("Чаты проекта");
  await grant(true);
  const list = await execute("/chats");
  const buttons = list?.reply_markup?.inline_keyboard.flat();
  expect(JSON.stringify(list)).not.toContain("NO-CHILD");
  expect(buttons?.every((b) => Buffer.byteLength(b.callback_data) <= 64)).toBe(true);
  const key = buttons?.find((b) => b.text.includes("Корзина"))?.callback_data;
  if (!key) throw Error("No chat choice");
  expect((await execute(key))?.text).toContain("Корзина");
  await execute("Что по Орлу?");
  const req = provider.requests[0];
  expect(JSON.stringify(req?.messages)).toContain("В Орле 82");
  expect(JSON.stringify(req?.messages)).not.toMatch(/HIDDEN|UNSHARED-MATERIAL|OTHER-CHAT/);
  expect(req?.tools.map((t) => t.name)).not.toContain("edit_file");
  expect(state.log.info(id)?.meta.telegram).toBeUndefined();
  expect(JSON.stringify(state.log.records(id))).toContain("Продолжение на телефоне");
  expect(state.log.channels().latest(binding, id)?.state).toBe("sent");
  await grant(false);
  expect(state.log.channels().latest(binding, id)).toMatchObject({
    state: "revoked",
    body: "",
    result: "",
  });
  await grant(true);
  expect((await execute(key))?.text).toContain("недоступен");
  expect(JSON.stringify(state.log.records(id))).toContain("Продолжение на телефоне");
  expect(provider.requests.length).toBe(1);
}, 18000);

test("stale project keyboard cannot create a chat under the current selection", async () => {
  const { state, client, pair, path, sent, provider } = setup();
  const binding = await pair({ control: "limited" });
  await client.channel({ action: "projects", binding, projects: [{ path, access: "read" }] });
  let n = 0;
  const command = async (text: string) => {
    await state.channels.receive({ binding, text, id: String(++n), at: Date.now() });
    await state.channels.settled();
    return sent.at(-1);
  };
  const menu = await command("/project 1");
  const key = menu?.reply_markup?.inline_keyboard
    .flat()
    .find((b) => b.text === "Новый чат")?.callback_data;
  if (!key) throw Error("No new chat button");
  await command("/project 0");
  const count = state.log.list().length;
  expect((await command(key))?.text).toContain("Проект изменился");
  await state.channels.receive({
    binding,
    id: "old",
    text: "/new",
    menuMessage: 3,
    at: Date.now(),
  });
  await state.channels.settled();
  expect(sent[0]?.text).toContain("устарело");
  expect(state.log.list().length).toBe(count);
  expect(provider.requests).toHaveLength(0);
}, 10000);

test("a Telegram turn waits for the local desktop without a typing timer", async () => {
  const { state, pair, provider, calls, sent } = setup([FakeProvider.text("Ответ после ожидания")]);
  const binding = await pair({ control: "limited" });
  await state.channels.receive({ binding, text: "/new", id: "new", at: Date.now() });
  await state.channels.settled();
  const id = state.log.list()[0]?.id;
  if (!id) throw Error("No session");
  state.runtimes.finishing.add(id);
  await state.channels.receive({ binding, text: "Подожди", id: "wait", at: Date.now() });
  expect(state.log.channels().latest(binding, id)?.state).toBe("queued");
  expect(calls).not.toContain("sendChatAction");
  state.runtimes.finishing.delete(id);
  state.channels.sessionIdle(id);
  await state.channels.settled();
  expect(sent.at(-1)?.text).toBe("Ответ после ожидания");
  expect(provider.requests).toHaveLength(1);
}, 10000);

test("decline resumes typing for the final response", async () => {
  const { state, client, path, pair, calls, sent } = setup([
    FakeProvider.call("read_file", { file_path: "orders.log" }),
    FakeProvider.call("edit_file", {
      file_path: "orders.log",
      old_string: "PAY-408",
      new_string: "timeout",
    }),
    FakeProvider.text("Без изменений"),
  ]);
  const binding = await pair({ control: "limited" });
  await client.channel({ action: "projects", binding, projects: [{ path, access: "edit" }] });
  const send = (id: string, text: string) =>
    state.channels.receive({ binding, id, text, at: Date.now() });
  await send("1", "/project 1");
  await send("2", "исправь");
  await waitFor(() => sent.some((m) => m.text.includes("PAY-408")));
  const key = sent
    .at(-1)
    ?.reply_markup?.inline_keyboard.flat()
    .find((b) => b.callback_data.startsWith("/no "))?.callback_data;
  if (!key) throw Error("No reject button");
  const n = calls.filter((c) => c === "sendChatAction").length;
  await send("3", key);
  await state.channels.settled();
  expect(calls.filter((c) => c === "sendChatAction").length).toBeGreaterThan(n);
  expect(sent.at(-1)?.text).toBe("Без изменений");
}, 10000);

test("native Telegram menu navigates in place through a project to an existing desktop chat", async () => {
  const { state, path, pair, client, sent, send, calls, provider } = setup([
    FakeProvider.text("Учла предыдущий ответ."),
  ]);
  const binding = await pair({ control: "limited" });
  const id = seed(state.log, path, "Тест корзины");
  state.log.append(id, "assistant", { message: assistantMessage([textBlock("Остаток 42")]) });
  await client.channel({
    action: "projects",
    binding,
    projects: [{ path, access: "read", chats: true }],
  });
  await send("/menu");
  await waitFor(() => sent.length === 1);
  expect(sent[0]?.photo).toBeInstanceOf(File);
  for (const [i, name] of ["Проекты", "Orders", "Чаты", "Тест корзины"].entries()) {
    const btn = sent[0]?.reply_markup?.inline_keyboard.flat().find((b) => b.text.includes(name));
    if (!btn) throw Error(`Missing button ${name}`);
    await send(btn.callback_data, 3);
    await waitFor(() => calls.filter((call) => call === "editMessageCaption").length === i + 1);
  }
  expect(sent).toHaveLength(1);
  expect(sent[0]?.text).toContain("Тест корзины");
  expect(calls.filter((call) => call === "answerCallbackQuery")).toHaveLength(4);
  expect(provider.requests).toHaveLength(0);
  await client.channel({
    action: "projects",
    binding,
    projects: [{ path, access: "edit", chats: true }],
  });
  await send("Продолжим");
  await waitFor(() => sent.length === 2);
  expect(JSON.stringify(provider.requests[0]?.messages)).toContain("Остаток 42");
  expect(sent[1]?.text).toBe("Учла предыдущий ответ.");
  expect(state.log.channels().latest(binding, id)?.body).toBe("Продолжим");
}, 12000);

test("turns based on the Desktop disappear from Telegram after revocation, independent phone turns stay", async () => {
  const { state, client, path, provider, pair, sent } = setup([
    FakeProvider.text("На телефоне"),
    FakeProvider.text("Общий ответ"),
    FakeProvider.text("Готово"),
  ]);
  const binding = await pair({ control: "limited" });
  const grant = (chats: boolean) =>
    client.channel({ action: "projects", binding, projects: [{ path, access: "read", chats }] });
  const send = async (id: string, text: string) => {
    await state.channels.receive({ id, binding, text, at: Date.now() });
    await state.channels.settled();
  };
  await grant(true);
  await send("select", "/project 1");
  await send("phone", "Первый вопрос");
  const id = state.log.list().find((s) => s.workdir === path)?.id;
  if (!id) throw Error("No chat");
  expect(state.log.channels().standalone(binding, id, "phone")).toBe(true);
  state.log.append(id, "turn_started", { turn_id: "desktop" });
  state.log.append(id, "user", { message: userMessage("Вопрос с компьютера") });
  state.log.append(id, "assistant", { message: assistantMessage([textBlock("С компьютера")]) });
  state.log.append(id, "turn_done", { turn_id: "desktop" });
  await send("mixed", "Дальше");
  expect(JSON.stringify(provider.requests.at(-1)?.messages)).toContain("С компьютера");
  expect(state.log.channels().standalone(binding, id, "mixed")).toBe(false);
  await grant(false);
  expect(state.log.channels().latest(binding, id)).toMatchObject({
    state: "revoked",
    result: "",
    body: "",
  });
  await send("status", "/status");
  expect(sent.at(-1)?.text).not.toContain("Общий ответ");
  await send("last", "Продолжим");
  const req = JSON.stringify(provider.requests.at(-1)?.messages);
  expect(req).not.toMatch(/С компьютера|Общий ответ/);
  expect(req).toContain("На телефоне");
}, 12000);

test("a claimed reminder reserves its chat before the next phone turn starts", async () => {
  const { client, state, pair, sent, provider } = setup([
    FakeProvider.call("schedule_task", {
      kind: "reminder",
      type: "once",
      in_seconds: 60,
      task_title: "Кофе",
      text: "Пора выпить кофе!",
    }),
    FakeProvider.text("Напомню через минуту."),
    FakeProvider.text("Следующий ответ"),
  ]);
  const binding = await pair({ control: "limited" });
  const send = (id: string, text: string) =>
    state.channels.receive({ binding, id, text, at: Date.now() });
  await send("create", "Напомни через минуту");
  await state.channels.settled();
  expect(JSON.stringify(sent)).not.toContain("/confirm ");
  const task = (await client.planner()).tasks[0];
  expect(task?.state).toBe("active");
  if (!task?.nextAt) throw Error("No scheduled task");
  state.planner.tick(state, task.nextAt);
  expect(state.planner.reserved(task.sessionId)).toBe(true);
  const queued = send("during-claim", "Продолжим");
  expect(state.log.channels().latest(binding, task.sessionId)?.state).toBe("queued");
  await queued;
  await state.planner.settled();
  await state.channels.settled();
  expect(sent.some((m) => m.text.includes("Пора выпить кофе!") && !m.reply_markup)).toBe(true);
  expect(sent.some((m) => m.text === "Следующий ответ")).toBe(true);
  expect(provider.requests).toHaveLength(3);
  expect(state.planner.reserved(task.sessionId)).toBe(false);
}, 10000);

test("Telegram • formatted history, cached cover and real project document on demand", async () => {
  const { path, client, pair, desktopChat, telegram, click, documents, provider } = setup([
    FakeProvider.call("read_file", { file_path: "Продажи.csv" }),
    FakeProvider.text("В Орле отставание **18 единиц**. Источник — `Продажи.csv`."),
    FakeProvider.call("read_file", { file_path: "Продажи.csv" }),
    FakeProvider.text("Снова `Продажи.csv`."),
  ]);
  const data = "город,план,факт\nОрёл,100,82";
  const file = join(path, "Продажи.csv");
  writeFileSync(file, data);
  await client.addProject(path);
  await desktopChat("Декабрь", "Сегодня **−5 °C**.", path);
  await pair({ control: "limited" });
  const home = await telegram("/menu");
  expect(home.photo).toBeInstanceOf(File);
  expect((await telegram("/menu")).photo).toBe("cover-1");
  await click(await click(home, "Проекты"), "Orders");
  const opened = await click(await telegram("/chats"), "Декабрь");
  const history = await click(opened, "История");
  expect(history.text).not.toContain("**");
  expect(
    history.entities
      ?.filter((e) => e.type === "bold")
      .map((e) => history.text.slice(e.offset, e.offset + e.length)),
  ).toContain("Луна");
  const temp = history.entities?.find(
    (e) => history.text.slice(e.offset, e.offset + e.length) === "−5 °C",
  );
  expect(temp?.type).toBe("bold");
  const msg = await telegram("Где отстаём?");
  expect(msg.entities?.map((e) => e.type)).toEqual(["bold", "code"]);
  expect(documents).toHaveLength(0);
  await click(msg, "Получить");
  expect(documents[0]?.name).toBe("Продажи.csv");
  expect(await documents[0]?.text()).toBe(data);
  expect((await click(msg, "Получить")).text).toContain("устарела");
  const next = await telegram("Чем подтверждается?");
  writeFileSync(file, "Вторая версия");
  expect((await click(next, "Получить")).text).toContain("изменился");
  expect(documents).toHaveLength(1);
  expect(provider.requests).toHaveLength(4);
}, 15000);

const greetingRequest = "создай тестовый текстовый файл, напиши привет я луна и отправь мне";
const greeting = { filename: "Привет.txt", content: "Привет, я Луна" };

function expectPersonalTools(provider: FakeProvider) {
  const tools = provider.requests[0]?.tools.map((t) => t.name);
  expect(tools).toContain("send_text_file");
  for (const name of [
    "send_file",
    "read_file",
    "check_file",
    "list_files",
    "edit_file",
    "write_file",
    "execute",
  ])
    expect(tools).not.toContain(name);
}

async function sendGreeting(
  { telegram, click, state, sent, documents, calls }: ReturnType<typeof setup>,
  workdir: string,
  threadId?: number,
) {
  const before = readdirSync(workdir);
  const prompt = await telegram(greetingRequest, undefined, threadId);
  expect(prompt.message_thread_id).toBe(threadId);
  expect(prompt.text).toContain(greeting.filename);
  expect(calls).not.toContain("sendDocument");
  expect(readdirSync(workdir)).toEqual(before);

  const start = sent.length;
  await click(prompt, "Отправить файл");
  await state.channels.settled();
  expect(calls.filter((method) => method === "sendDocument")).toHaveLength(1);
  expect(documents).toHaveLength(1);
  const [file] = documents;
  expect(file).toBeInstanceOf(File);
  expect(file?.name).toBe(greeting.filename);
  expect(file?.size).toBe(Buffer.byteLength(greeting.content));
  expect(await file?.text()).toBe(greeting.content);
  expect(sent.slice(start).every((m) => m.message_thread_id === threadId)).toBe(true);
  expect(sent.at(-1)?.text).toBe("Документ отправлен.");
  expect(readdirSync(workdir)).toEqual(before);
}

test("Telegram • send_text_file без проектов требует кнопку, отказ не разрешает следующий запрос", async () => {
  const bot = setup([
    FakeProvider.call("send_text_file", greeting, "decline"),
    FakeProvider.text("Отправка отменена."),
    FakeProvider.call("send_text_file", greeting, "approve"),
    FakeProvider.text("Документ отправлен."),
  ]);
  const { pair, env, telegram, provider, click, calls, sent, state } = bot;
  await pair({ projectMode: "selected", control: "limited" });
  const dir = personalDir(env);
  const before = readdirSync(dir);
  const prompt = await telegram(greetingRequest);
  expectPersonalTools(provider);
  expect(prompt.text).toContain(greeting.filename);
  const approve = prompt.reply_markup?.inline_keyboard
    .flat()
    .find((b) => b.text.includes("Отправить файл"));
  if (!approve) throw Error("Нет кнопки отправки файла");
  // Текст команды, набранный вручную, не заменяет нажатие кнопки Telegram.
  await telegram(approve.callback_data);
  expect(calls).not.toContain("sendDocument");
  await click(prompt, "Отклонить");
  await state.channels.settled();
  expect(sent.at(-1)?.text).toBe("Отправка отменена.");
  expect(calls).not.toContain("sendDocument");
  expect(readdirSync(dir)).toEqual(before);

  await sendGreeting(bot, dir);
  expect(provider.requests).toHaveLength(4);
}, 12000);

test("Telegram • send_text_file в чате компьютера из Личного без доступа к файлам", async () => {
  const bot = setup([
    FakeProvider.call("send_text_file", greeting),
    FakeProvider.text("Документ отправлен."),
  ]);
  const chat = await bot.desktopChat("Заметки", "Личный разговор");
  const binding = await bot.pair({ control: "limited" });
  await bot.click(await bot.telegram("/projects"), "Личное");
  await bot.click(await bot.telegram("/chats"), "Заметки");
  await sendGreeting(bot, chat.workdir);
  expectPersonalTools(bot.provider);
  expect(bot.state.log.channels().latest(binding, chat.id)?.body).toBe(greetingRequest);
}, 10000);

test("Telegram • send_text_file в теме проекта с доступом на чтение не создаёт файл в проекте", async () => {
  const bot = setup([
    FakeProvider.call("send_text_file", greeting),
    FakeProvider.text("Документ отправлен."),
  ]);
  const { path, client, network, desktopChat, pair, click, telegram, state, provider } = bot;
  network.topics = true;
  await client.addProject(path);
  const chat = await desktopChat("Заказы", "История проекта", path);
  const binding = await pair({ projectMode: "selected", control: "limited" });
  await client.channel({
    action: "projects",
    binding,
    projectMode: "selected",
    projects: [{ path, access: "read", chats: true }],
  });
  await click(await telegram("/projects"), "Orders");
  await click(await telegram("/chats"), "Заказы");
  const topic = await telegram("/topic");
  await state.channels.settled();
  expect(topic.message_thread_id).toBe(101);
  expect(state.log.channels().topic(binding, 101)?.session).toBe(chat.id);
  await sendGreeting(bot, path, 101);
  const tools = provider.requests[0]?.tools.map((t) => t.name);
  expect(tools).toContain("send_text_file");
  expect(tools).toContain("send_file");
  expect(tools).not.toContain("edit_file");
}, 12000);

test("Telegram • /stop прерывает sendDocument в fetch, повторное нажатие не дублирует отправку", async () => {
  const { client, path, pair, telegram, click, holdUpload, state, calls, documents, provider } =
    setup([FakeProvider.call("send_file", { file_path: "orders.log" })]);
  await client.addProject(path);
  const binding = await pair({ control: "limited" });
  await click(await telegram("/projects"), "Orders");
  const prompt = await telegram("Пришли файл orders.log");
  const session = state.log.list().find((chat) => chat.workdir === path)?.id;
  if (!session) throw Error("Missing session");
  const upload = holdUpload();
  try {
    await click(prompt, "Отправить файл");
    await waitFor(upload.pending);
    await telegram("/stop");
    await waitFor(upload.aborted);
  } finally {
    upload.release();
  }
  await state.channels.settled();
  expect(state.log.channels().latest(binding, session)?.state).toBe("cancelled");
  expect((await click(prompt, "Отправить файл")).text).toContain("закрыт");
  await state.channels.settled();
  expect(provider.requests).toHaveLength(1);
  expect(calls.filter((method) => method === "sendDocument")).toHaveLength(1);
  expect(documents).toHaveLength(0);
}, 15000);

test("Telegram • пока sendDocument ждёт ответа, в другой теме доступны меню и подтверждение", async () => {
  const bot = setup([
    FakeProvider.call("send_text_file", greeting),
    FakeProvider.call("send_file", { file_path: "orders.log" }),
    FakeProvider.text("Отправка отменена."),
    FakeProvider.text("Документ отправлен."),
  ]);
  const { path, telegram, click, state, sent, calls, documents } = bot;
  bot.network.topics = true;
  await bot.client.addProject(path);
  const letter = await bot.desktopChat("Письмо", "Текст письма", path);
  const orders = await bot.desktopChat("Заказы", "История заказов", path);
  const binding = await bot.pair({ control: "limited" });
  // Начинаем с двух готовых тем. Открытие через /topic проверяется отдельно.
  const grant = new ChannelRoutes(state).grants(binding).find((g) => g.path === path);
  if (!grant?.chatVersion) throw Error("Нет доступа к чатам проекта");
  const store = state.log.channels();
  expect(store.bindTopic(binding, 101, letter.id, grant.chatVersion)).toBe(true);
  expect(store.bindTopic(binding, 102, orders.id, grant.chatVersion)).toBe(true);
  const prompt = await telegram(greetingRequest, undefined, 101);
  const upload = bot.holdUpload();
  try {
    await click(prompt, "Отправить файл");
    await waitFor(upload.pending);
    const menu = await telegram("/menu", undefined, 102);
    expect(menu.message_thread_id).toBe(102);
    const actions = menu.reply_markup?.inline_keyboard.flat().map((b) => b.callback_data);
    expect(actions).toContain("/tasks");
    const other = await telegram("Пришли файл orders.log", undefined, 102);
    expect(other.message_thread_id).toBe(102);
    expect(other.text).toContain("orders.log");
    expect(
      other.reply_markup?.inline_keyboard.flat().some((b) => b.text.includes("Отправить файл")),
    ).toBe(true);
    await click(other, "Отклонить");
    await waitFor(() =>
      sent.some((m) => m.message_thread_id === 102 && m.text === "Отправка отменена."),
    );
    expect(upload.pending()).toBe(true);
    expect(documents).toHaveLength(0);
  } finally {
    upload.release();
  }
  await state.channels.settled();
  expect(calls.filter((method) => method === "sendDocument")).toHaveLength(1);
  expect(documents.map((file) => file.name)).toEqual([greeting.filename]);
  expect(sent).toContainEqual({ message_thread_id: 101, text: greeting.filename });
  expect(sent.at(-1)).toMatchObject({ message_thread_id: 101, text: "Документ отправлен." });
}, 20000);

test("Telegram • topic stays pinned after changing desktop chat and restarting, files require Telegram consent", async () => {
  const {
    network,
    state,
    client,
    path,
    pair,
    desktopChat,
    telegram,
    click,
    sent,
    restart,
    calls,
    provider,
    documents,
  } = setup([
    FakeProvider.call("send_file", { file_path: "orders.log" }),
    FakeProvider.text("Документ отправлен."),
    FakeProvider.text("Другой ответ"),
  ]);
  await client.addProject(path);
  const first = await desktopChat("Декабрь", "Итог декабря", path);
  await desktopChat("Январь", "Итог января", path);
  const binding = await pair({ control: "limited" });
  await click(await telegram("/projects"), "Orders");
  const opened = await click(await telegram("/chats"), "Декабрь");
  expect((await click(opened, "Открыть в теме")).text).toContain("BotFather");
  expect(calls).not.toContain("createForumTopic");
  network.topics = true;
  const welcome = await telegram("/topic");
  expect(welcome.message_thread_id).toBe(101);
  await state.channels.settled();
  expect(JSON.stringify(sent.at(-1)?.reply_markup)).toContain("https://t.me/test_bot/101");
  await click(await telegram("/chats"), "Январь");
  const fresh = await restart();
  expect(fresh.log.channels().topic(binding, 101)?.session).toBe(first.id);
  expect((await telegram("/history", undefined, 101)).text).toContain("Итог декабря");
  expect((await telegram("/history")).text).toContain("Итог января");
  expect((await telegram("Привет", undefined, 200)).text).toContain("не связана");
  expect(provider.requests).toHaveLength(0);
  const prompt = await telegram("Пришли файл orders.log", undefined, 101);
  expect(prompt.message_thread_id).toBe(101);
  expect(prompt.text).toContain("orders.log");
  expect(documents).toHaveLength(0);
  const yes = prompt.reply_markup?.inline_keyboard
    .flat()
    .find((b) => b.callback_data.startsWith("/yes"));
  if (!yes) throw Error("Missing approval");
  await telegram(yes.callback_data, undefined, 101);
  expect(documents).toHaveLength(0);
  const at = sent.length;
  await click(prompt, "Отправить файл");
  await waitFor(() => sent.some((m) => m.text === "Документ отправлен."));
  expect(sent.slice(at).every((m) => m.message_thread_id === 101)).toBe(true);
  expect(await documents[0]?.text()).toBe("142 PAY-408");
  expect(documents).toHaveLength(1);
  expect(JSON.stringify(provider.requests[0]?.messages)).toContain("Итог декабря");
  const root = await telegram("А здесь?");
  expect(root.message_thread_id).toBeUndefined();
  expect(JSON.stringify(provider.requests.at(-1)?.messages)).toContain("Итог января");
}, 20000);

test("Telegram • reminder follows the original topic without a desktop notification or model request at delivery", async () => {
  const { state, client, pair, network, click, telegram, sent, provider, path, desktopChat } =
    setup([
      FakeProvider.call("schedule_task", {
        kind: "reminder",
        type: "once",
        in_seconds: 60,
        task_title: "Продажи",
        text: "Проверить итог продаж",
      }),
      FakeProvider.text("Напомню проверить итог продаж."),
    ]);
  network.topics = true;
  await client.addProject(path);
  await desktopChat("Отчёт", "Итоги", path);
  await pair({ control: "limited" });
  await click(await telegram("/projects"), "Orders");
  await click(await telegram("/chats"), "Отчёт");
  await telegram("/topic");
  await state.channels.settled();
  const answer = await telegram("Напомни проверить итог продаж через минуту", undefined, 101);
  expect(JSON.stringify(answer)).not.toContain("/confirm ");
  await state.channels.settled();
  const approved = (await client.planner()).tasks[0];
  expect(approved).toMatchObject({
    state: "active",
    delivery: "telegram",
    binding: { threadId: 101 },
  });
  const overview = await telegram("/planner", undefined, 101);
  const paused = await click(overview, "Пауза");
  expect(paused.text).toContain("на паузе");
  const active = await click(paused, "Возобновить");
  expect(active.text).toContain("включено");
  const delivery = await click(active, "Доставка");
  expect(delivery.text).toContain("Написали в Telegram");
  expect((await telegram("/planner")).text).not.toContain("Продажи");
  await telegram("/new");
  state.planner.tick(state, approved?.nextAt ?? 0);
  await state.planner.settled();
  expect(sent.at(-1)?.message_thread_id).toBe(101);
  expect(sent.at(-1)?.text).toContain("Проверить итог продаж");
  expect(provider.requests).toHaveLength(2);
}, 12000);

test("Telegram • expired menu and unknown topic cannot create a chat or offer unusable controls", async () => {
  const { pair, state, send, telegram, sent } = setup();
  await pair({ control: "limited" });
  await telegram("/menu");
  const start = state.log.list().length;
  setSystemTime(Date.now() + 1500);
  await send("/new", 3);
  await waitFor(() => sent.length === 2);
  expect(sent.at(-1)?.text).toContain("устарело");
  expect(state.log.list()).toHaveLength(start);
  const unknown = await telegram("/menu", undefined, 800);
  expect(unknown.reply_markup).toBeUndefined();
  expect(unknown.photo).toBeUndefined();
});

test("Telegram • replace a long photo caption with a readable history and return to the cover", async () => {
  const { client, desktopChat, pair, telegram, click, path, calls } = setup();
  await client.addProject(path);
  await desktopChat("Большая история", "Сумма **42**. ".repeat(132), path);
  await pair({ control: "limited" });
  const menu = await telegram("/menu");
  const orders = await click(await click(menu, "Проекты"), "Orders");
  const chat = await click(await click(orders, "Чаты"), "Большая история");
  const history = await click(chat, "История");
  expect(history.text.length).toBeGreaterThan(1024);
  expect(history.text).not.toContain("**");
  expect(history.photo).toBeUndefined();
  const back = await click(history, "Меню");
  expect(back.photo).toBe("cover-1");
  expect(calls.filter((c) => c === "editMessageReplyMarkup")).toHaveLength(2);
}, 10000);

async function trustedProject(script: ScriptItem[], control: "ask" | "full" | "session" = "ask") {
  const local = new FakeProvider(script);
  const bot = setup([], false, local);
  const { pair, client, path, telegram, desktopChat, click } = bot;
  const binding = await pair({ projectMode: "selected", control });
  const chat = await desktopChat("Заказы с компьютера", "Статус был 142", path);
  await client.channel({
    action: "projects",
    binding,
    projects: [{ path, access: "edit", chats: true }],
  });
  await telegram("/project 1");
  await click(await telegram("/chats"), "Заказы с компьютера");
  return { ...bot, local, chat, binding };
}

test("D9.2 · доверенный Telegram продолжает чат компьютера тем же агентом", async () => {
  const { chat, telegram, provider, local, network, client, binding, state } = await trustedProject(
    [FakeProvider.text("Вижу заказы")],
  );
  expect(network.commands).toContain("steer");
  expect((await telegram("Помнишь статус?")).text).toContain("Вижу заказы");
  await state.channels.settled();
  expect(local.requests).toHaveLength(1);
  expect(provider.requests).toHaveLength(0);
  expect(JSON.stringify(local.requests[0]?.messages)).toContain("Статус был 142");
  const tools = local.requests[0]?.tools.map((t) => t.name);
  for (const name of ["read_file", "write_file", "send_file", "send_text_file"])
    expect(tools).toContain(name);
  expect(state.manager.get(chat.id)?.status).toBe("done");
  await client.channel({ action: "control", binding, control: "limited" });
  await waitFor(() => !network.commands.includes("steer"));
}, 15000);

test("D9.2 · для нового файла с текстом владельца достаточно одного вложения", async () => {
  const { pair, telegram, documents, state, sent } = setup(
    [],
    false,
    new FakeProvider([
      FakeProvider.call("send_text_file", greeting),
      FakeProvider.text("Готово, я отправила файл. Привет, я Луна"),
    ]),
  );
  await pair({ control: "full" });
  const start = sent.length;
  await telegram(greetingRequest);
  await state.channels.settled();
  expect(documents).toHaveLength(1);
  expect(await documents[0]?.text()).toBe(greeting.content);
  expect(sent.slice(start).map((m) => m.text)).toEqual([greeting.filename]);
}, 10000);

test("D9.2 · полный режим не разрешает отправлять подменённое содержимое без проверки", async () => {
  const { pair, telegram, click, documents } = setup(
    [],
    false,
    new FakeProvider([
      FakeProvider.call("send_text_file", { ...greeting, content: "Другой текст" }),
      FakeProvider.text("Отменено."),
    ]),
  );
  await pair({ control: "full" });
  const prompt = await telegram(greetingRequest);
  expect(prompt.text).toContain("Другой текст");
  await click(prompt, "Отклонить");
  expect(documents).toHaveLength(0);
}, 10000);

test("D9.2 · длинный ответ разбивается на страницы и устаревшая кнопка не раскрывает текст", async () => {
  const { pair, telegram, click, client, state } = setup([
    FakeProvider.text(`${"Содержимое ".repeat(360)}Финальная строка`),
  ]);
  const binding = await pair({ control: "limited" });
  const first = await telegram("Расскажи подробнее");
  await state.channels.settled();
  expect(first.text).not.toContain("Финальная строка");
  const end = await click(first, "Дальше");
  expect(end.text).toContain("Финальная строка");
  await client.channel({ action: "control", binding, control: "ask" });
  const expired = await click(end, "Назад");
  expect(expired.text).toContain("Срок ссылки");
}, 12000);

for (const caption of [true, false]) {
  test(`D9.2 · CSV в общей сессии ${caption ? "с подписью" : "и вопрос следующим сообщением"}`, async () => {
    const { state, binding, local, calls, sent, network, path } = await trustedProject([
      FakeProvider.text("В Орле 82"),
    ]);
    const event = {
      binding,
      id: "doc-1",
      at: Date.now(),
      text: caption ? "Сколько в Орле?" : "",
      attachment: {
        kind: "document" as const,
        fileId: "sales-id",
        name: "sales.csv",
        size: network.bytes.length,
      },
    };
    await state.channels.receive(event);
    await state.channels.settled();
    if (!caption) {
      expect(calls).not.toContain("getFile");
      expect(local.requests.length).toBe(0);
      await state.channels.receive({
        binding,
        id: "question",
        at: Date.now(),
        text: "Сколько в Орле?",
      });
      await state.channels.settled();
    }
    await state.channels.receive(event);
    await state.channels.settled();
    expect(sent.at(-1)?.text).toContain("В Орле 82");
    expect(calls.filter((c) => c === "getFile")).toHaveLength(1);
    expect(local.requests).toHaveLength(1);
    expect(JSON.stringify(local.requests[0]?.messages)).toContain("Orel");
    expect(readdirSync(path)).not.toContain("sales.csv");
  }, 15000);
}

for (const mode of ["session", "limited"] as const) {
  const limited = mode === "limited";
  test(`D9.2 · ${mode} · PDF без подписи и вопрос в чате компьютера`, async () => {
    const script = [FakeProvider.text("Вижу обе страницы")];
    const local = new FakeProvider(limited ? [] : script);
    const {
      state,
      pair,
      path,
      desktopChat,
      click,
      telegram,
      client,
      provider,
      network,
      sent,
      calls,
    } = setup(limited ? script : [], false, local);
    await client.addProject(path);
    const chat = await desktopChat("Мои заказы", "Без изменений", path);
    const binding = await pair({ control: mode });
    await telegram("/project 1");
    await click(await telegram("/chats"), "Мои заказы");
    network.bytes = readFileSync(join(import.meta.dir, "fixtures/materials/multi-page.pdf"));
    await state.channels.receive({
      binding,
      id: "pdf",
      at: Date.now(),
      text: "",
      attachment: {
        kind: "document",
        name: "file.pdf",
        fileId: "file-id",
        size: network.bytes.length,
      },
    });
    await state.channels.settled();
    expect(sent.at(-1)?.text).toContain("Вложения получены");
    expect(calls).not.toContain("getFile");
    const reply = await telegram("Сколько страниц в документе?");
    await state.channels.settled();
    expect(reply.text).toContain("Вижу обе страницы");
    expect((await client.channels()).control).toBe(mode);
    expect(calls.filter((c) => c === "getFile")).toHaveLength(1);
    expect((limited ? local : provider).requests).toHaveLength(0);
    const request = (limited ? provider : local).requests[0];
    expect(JSON.stringify(request?.messages)).toContain("LUNA_D2_OFFLINE");
    const tools = request?.tools.map((t) => t.name);
    expect(tools).toContain("read_attachment");
    if (limited) {
      for (const name of ["execute", "write_file", "save_attachment"])
        expect(tools).not.toContain(name);
    } else {
      expect(tools).toContain("write_file");
      expect(tools).toContain("save_attachment");
      expect(JSON.stringify(request?.messages)).toContain("Без изменений");
    }
    expect(await client.listMaterials(chat.id)).toMatchObject({
      draft: [],
      inputs: [{ displayName: "file.pdf" }],
    });
    expect(readdirSync(path)).not.toContain("file.pdf");
  }, 15000);

  test(`D9.2 · ${mode} · фотография с подписью в личном чате`, async () => {
    const script = [FakeProvider.text("Вижу фото")];
    const local = new FakeProvider(limited ? [] : script);
    const { state, pair, network, provider, sent } = setup(
      limited ? script : [],
      false,
      local,
      "claude-sonnet-4",
    );
    const binding = await pair({ control: mode });
    network.bytes = readFileSync(join(import.meta.dir, "fixtures/materials/pixel.jpeg"));
    await state.channels.receive({
      binding,
      id: "photo",
      at: Date.now(),
      text: "Что на фото?",
      attachment: { kind: "photo", fileId: "photo-id", size: network.bytes.length },
    });
    await state.channels.settled();
    expect(sent.at(-1)?.text).toContain("Вижу фото");
    expect((limited ? local : provider).requests).toHaveLength(0);
    const request = (limited ? provider : local).requests[0];
    expect(JSON.stringify(request?.messages)).toContain("Что на фото?");
    expect(request?.messages.at(-1)?.content).toContainEqual({
      type: "image",
      media_type: "image/jpeg",
      data: network.bytes.toString("base64"),
    });
    expect(request?.tools.map((t) => t.name)).not.toContain("read_file");
  }, 10000);
}

test("D9.2 · входящий CSV читается без доступа к истории и файлам других чатов", async () => {
  const previous = { id: "" };
  const { state, pair, client, desktopChat, path, telegram, provider, sent, network } = setup([
    FakeProvider.text("Получено"),
    FakeProvider.call("read_attachment", previous),
    FakeProvider.text("Прочитала"),
  ]);
  const binding = await pair({ projectMode: "selected", control: "limited" });
  await desktopChat("Закрытый чат", "DESKTOP_ONLY", path);
  await client.channel({
    action: "projects",
    binding,
    projects: [{ path, access: "read", chats: false }],
  });
  await telegram("/project 1");
  const id = new ChannelRoutes(state).current(binding);
  if (!id) throw Error("Missing session");
  network.bytes = Buffer.from("PREVIOUS_ONLY");
  await state.channels.receive({
    binding,
    id: "previous",
    at: Date.now(),
    text: "Прочитай",
    attachment: { kind: "document", fileId: "previous-id", name: "before.txt" },
  });
  await state.channels.settled();
  previous.id = state.materials.list(id).inputs[0]?.id ?? "";
  expect(state.materials.isAcceptedInput(id, previous.id)).toBe(true);
  network.bytes = Buffer.from("city,units\nOrel,82\n");
  await state.channels.receive({
    binding,
    id: "csv",
    at: Date.now(),
    text: "Сравни данные",
    attachment: { kind: "document", fileId: "csv-id", name: "table.csv" },
  });
  await state.channels.settled();
  expect(sent.at(-1)?.text).toContain("Прочитала");
  const messages = JSON.stringify(provider.requests[2]?.messages);
  expect(messages).not.toContain("PREVIOUS_ONLY");
  expect(messages).toContain("Orel");
  expect(messages).not.toContain("DESKTOP_ONLY");
  expect(messages).toContain("attachment not found");
  expect(provider.requests[0]?.tools.map((t) => t.name)).not.toContain("edit_file");
}, 10000);

test("D9.2 · неподдерживаемое фото не оставляет черновик и не уходит в текстовую модель", async () => {
  const { state, pair, network, provider, sent } = setup();
  const binding = await pair({ control: "limited" });
  network.bytes = readFileSync(join(import.meta.dir, "fixtures/materials/pixel.jpeg"));
  await state.channels.receive({
    binding,
    id: "no-vision",
    at: Date.now(),
    text: "Опиши",
    attachment: { kind: "photo", fileId: "photo-id" },
  });
  await state.channels.settled();
  expect(sent.at(-1)?.text).toContain("поддержкой фото");
  expect(provider.requests).toHaveLength(0);
  const id = new ChannelRoutes(state).current(binding);
  if (!id) throw Error("Missing session");
  expect(state.materials.list(id).draft).toHaveLength(0);
}, 10000);

test("D9.2 · /stop снимает вложение без подписи до скачивания", async () => {
  const { state, pair, calls, telegram, provider } = setup([FakeProvider.text("Хорошо")]);
  const binding = await pair({ control: "limited" });
  await state.channels.receive({
    binding,
    id: "waiting",
    at: Date.now(),
    text: "",
    attachment: { kind: "document", fileId: "wait", name: "wait.txt" },
  });
  await state.channels.settled();
  expect((await telegram("/stop")).text).toContain("Обработка вложений");
  await telegram("Другой вопрос");
  expect(calls).not.toContain("getFile");
  expect(provider.requests).toHaveLength(1);
}, 10000);

test("D9.2 · неподключённый канал не скачивает файл и не передаёт подпись агенту", async () => {
  const { state, pair, calls, provider } = setup();
  await pair();
  await state.channels.receive({
    binding: "other-account",
    id: "refused",
    text: "/stop",
    at: Date.now(),
    attachment: { kind: "photo", fileId: "picture-id" },
  });
  await state.channels.settled();
  expect(calls).not.toContain("getFile");
  expect(provider.requests).toHaveLength(0);
});

test("D9.2 · поиск русских названий не раскрывает чаты после отзыва", async () => {
  const { telegram, click, client, path, binding } = await trustedProject([]);
  const search = await telegram("/find ЗАКАЗЫ");
  expect((await click(search, "Заказы с компьютера")).text).toContain("Заказы с компьютера");
  await client.channel({
    action: "projects",
    binding,
    projects: [{ path, access: "edit", chats: false }],
  });
  const hidden = await telegram("/find заказы");
  expect(JSON.stringify(hidden)).not.toContain("Заказы с компьютера");
  expect(hidden.text).toContain("Совпадений нет");
}, 10000);

test("D9.2 · сохранение оригинала CSV в проект требует явного решения", async () => {
  const { state, binding, sent, network, path, click, local } = await trustedProject([
    FakeProvider.call("save_attachment", { index: 1, file_path: "итог.csv" }, "save-1"),
    FakeProvider.text("Сохранено"),
  ]);
  await state.channels.receive({
    binding,
    id: "csv-save",
    at: Date.now(),
    text: "Сохрани оригинал как итог.csv",
    attachment: {
      kind: "document",
      fileId: "sales-id",
      name: "sales.csv",
      size: network.bytes.length,
    },
  });
  await waitFor(
    () => sent.at(-1)?.text.includes("Сохранить оригинал") === true || local.requests.length > 1,
  );
  expect(readdirSync(path)).not.toContain("итог.csv");
  const prompt = sent.at(-1);
  if (!prompt) throw Error("missing prompt");
  await click(prompt, "Разрешить");
  await state.channels.settled();
  expect(readFileSync(join(path, "итог.csv"))).toEqual(network.bytes);
}, 15000);

for (const level of ["ask", "edits", "auto", "full"] as const) {
  test(`D9.2 · session наследует ${level} из чата Desktop для обычной правки`, async () => {
    const { state, client, chat, telegram, path, click, provider, local } = await trustedProject(
      [
        FakeProvider.call("write_file", { file_path: "example.txt", content: "hello" }),
        FakeProvider.text("Готово"),
      ],
      "session",
    );
    // В том числе уже сохранённый уровень edits, недоступный для нового выбора.
    const runtime = await state.runtimes.get(chat.id, path);
    runtime.setAccess(level);
    const answer = await telegram("Создай example.txt");
    if (level === "ask") {
      expect(answer.text).toContain("Записать файл");
      expect(readdirSync(path)).not.toContain("example.txt");
      await click(answer, "Разрешить один раз");
    } else {
      expect(answer.text).toBe("Готово");
    }
    await state.channels.settled();
    expect(readFileSync(join(path, "example.txt"), "utf8")).toBe("hello");
    expect((await client.state(chat.id, path)).access).toBe(level);
    expect((await client.channels()).control).toBe("session");
    expect(local.requests).toHaveLength(2);
    expect(provider.requests).toHaveLength(0);
  }, 10000);
}

test("D9.2 · /access отображает старый edits и меняет доступ только выбранного чата", async () => {
  const { state, client, chat, telegram, click, path, local, provider, network } =
    await trustedProject([], "session");
  const other = await client.createSession(path, { access: "ask" });
  const runtime = await state.runtimes.get(chat.id, path);
  runtime.setAccess("edits");
  const access = async () => (await client.state(chat.id, path)).access;
  expect(network.commands).toContain("access");
  const menu = await telegram("/access");
  expect(await access()).toBe("edits");
  expect(menu.text).toContain("Автоправки (старый режим)");
  const options =
    menu.reply_markup?.inline_keyboard
      .flat()
      .filter((b) => b.callback_data.startsWith("/access ")) ?? [];
  expect(options).toHaveLength(3);
  for (const label of ["Запрашивать разрешение", "Подтверждать за меня", "Полный доступ"])
    expect(options.some((b) => b.text.includes(label))).toBe(true);
  for (const option of options) expect(option.callback_data).toMatch(/^\/access [0-9a-f]{32}$/);
  expect(new Set(options.map((b) => b.callback_data)).size).toBe(3);
  const auto = await click(menu, "Подтверждать за меня");
  expect(await access()).toBe("edits");
  await click(auto, "Включить");
  expect(await access()).toBe("auto");
  await client.runCommand(chat.id, "/access ask", path);
  expect(await access()).toBe("ask");
  const warning = await telegram("/access full");
  expect(await access()).toBe("ask");
  expect(warning.text).toMatch(/вне проекта|любые файлы|за пределами проекта/i);
  await click(warning, "Включить");
  expect(await access()).toBe("full");
  expect((await client.state(other, path)).access).toBe("ask");
  expect((await client.channels()).control).toBe("session");
  expect(local.requests).toHaveLength(0);
  expect(provider.requests).toHaveLength(0);
}, 10000);

test("D9.2 · кнопку /access нельзя использовать повторно даже до смены уровня", async () => {
  const { binding, state, client, chat, path, sent, telegram, click } = await trustedProject(
    [],
    "session",
  );
  const menu = await telegram("/access");
  const index = sent.indexOf(menu);
  const token = menu.reply_markup?.inline_keyboard
    .flat()
    .find((b) => b.text.includes("Полный доступ"))?.callback_data;
  if (!token) throw Error("Missing full access button");
  const warning = await click(menu, "Полный доступ");
  expect(warning.text).toContain("без запроса");
  // Повтор уже доставленного callback с другим update_id, пока уровень чата ещё прежний.
  await state.channels.receive({
    binding,
    id: "replay-access",
    at: Date.now(),
    text: token,
    callback: true,
    menuMessage: index + 3,
  });
  await state.channels.settled();
  expect(sent[index]?.text).toContain("устарела");
  expect((await client.state(chat.id, path)).access).toBe("ask");
}, 10000);

test("D9.2 · явный ask сохраняет подтверждение при полном доступе чата", async () => {
  const { state, local, telegram, path, click, chat } = await trustedProject([
    FakeProvider.call("write_file", { file_path: "example.txt", content: "hello" }, "write"),
    FakeProvider.text("После решения"),
  ]);
  const runtime = await state.runtimes.get(chat.id, chat.workdir);
  runtime.setAccess("full");
  const prompt = await telegram("Создай example.txt");
  expect(prompt.text).toContain("Записать файл");
  expect(prompt.text).toContain("hello");
  expect(readdirSync(path)).not.toContain("example.txt");
  expect(local.requests).toHaveLength(1);
  await click(prompt, "Отклонить");
  await state.channels.settled();
  expect(readdirSync(path)).not.toContain("example.txt");
  expect(runtime.turnAccess()).toBe("full");
}, 12000);

test("D9.2 · напоминание в чате с компьютера привязано к Telegram и управляется из /planner", async () => {
  const { telegram, client, chat, state, binding } = await trustedProject([
    FakeProvider.call("schedule_task", {
      kind: "reminder",
      type: "once",
      in_seconds: 3600,
      task_title: "Кофе",
      text: "Пора пить кофе!",
    }),
    FakeProvider.text("Напоминание"),
  ]);
  const answer = await telegram("Напомни выпить кофе через час");
  await state.channels.settled();
  expect(JSON.stringify(answer)).not.toContain("/confirm ");
  const task = (await client.planner()).tasks[0];
  expect(task?.binding?.id).toBe(binding);
  expect(task?.sessionId).toBe(chat.id);
  expect(task?.delivery).toBe("telegram");
  expect(task?.state).toBe("active");
  expect(JSON.stringify(await telegram("/planner"))).toContain("Кофе");
}, 12000);

for (const [control, project] of [
  ["ask", false],
  ["session", false],
  ["session", true],
] as const) {
  test(`D9.2 · selected · ${control} · своё напоминание без истории ${project ? "проекта" : "Личного"}`, async () => {
    const { telegram, click, client, pair, state, path } = setup([
      FakeProvider.call("schedule_task", {
        kind: "reminder",
        type: "once",
        in_seconds: 600,
        task_title: "Вода",
        text: "Время выпить воды",
      }),
      FakeProvider.text("Напомню через 10 минут."),
    ]);
    const binding = await pair({ projectMode: "selected", control });
    if (project) {
      await client.channel({
        action: "projects",
        binding,
        projects: [{ path, access: "edit", chats: false }],
      });
      await telegram("/project 1");
    }
    const prompt = await telegram("Напомни про воду через 10 минут");
    await state.channels.settled();
    expect(JSON.stringify(prompt)).not.toContain("/confirm ");
    expect((await client.planner()).tasks).toMatchObject([
      { state: "active", delivery: "telegram", binding: { id: binding } },
    ]);
    const overview = await telegram("/planner");
    expect(overview.text).toContain("Вода");
    const paused = await click(overview, "Пауза");
    expect((await client.planner()).tasks[0]?.state).toBe("paused");
    await click(paused, "Возобновить");
    expect((await client.planner()).tasks[0]?.state).toBe("active");
  }, 10000);
}

test("D9.3 · Telegram подтверждает смысловой критерий и получает сводку за одну проверку", async () => {
  const criterion = "Сборка готова к публикации, исключи тестовые";
  const summary = "Готова стабильная сборка.";
  const model = new FakeProvider([
    FakeProvider.text(JSON.stringify([[0, true, "build-ready", summary]])),
  ]);
  const { pair, telegram, click, client, state, provider, sent } = setup(
    [
      FakeProvider.call("schedule_task", {
        kind: "reminder",
        type: "event",
        source: "signal",
        signal_name: "Build",
        task_title: "Сборка",
        text: "Новый выпуск",
        condition: "semantic",
        condition_text: criterion,
      }),
      FakeProvider.text("Подтвердите правило."),
    ],
    false,
    model,
  );
  await pair({ projectMode: "selected", control: "limited" });
  const draft = await telegram("Сообщи здесь о стабильной сборке по сигналу Build. Метка чата X37");
  await state.channels.settled();
  const [task] = (await client.planner()).tasks;
  if (!task) throw Error("Нет черновика");
  expect(task).toMatchObject({
    state: "draft",
    kind: "reminder",
    delivery: "telegram",
    rule: { condition: { type: "semantic", text: criterion } },
  });
  expect(provider.requests[0]?.system).toContain("condition=semantic");
  for (const text of [
    criterion,
    "фрагменты новых данных",
    "без истории и инструментов",
    "Один запрос",
  ])
    expect(draft.text).toContain(text);
  expect(JSON.stringify(draft.reply_markup)).not.toContain(criterion);
  expect(model.requests).toHaveLength(0);
  expect((await telegram("/planner")).text).toContain(criterion);
  await click(draft, "Подтвердить");
  expect((await client.planner()).tasks[0]?.state).toBe("active");
  expect((await telegram("/planner")).text).toContain("без истории и инструментов");
  expect(model.requests).toHaveLength(0);
  const count = sent.length;
  expect(
    await client.emitEvent(task.sessionId, {
      name: "Build",
      id: "a1",
      text: "Релиз готов для всех пользователей",
    }),
  ).toBe(1);
  state.planner.tick(state, Date.now());
  await state.planner.settled();
  expect(model.requests).toHaveLength(1);
  expect(model.requests[0]?.tools).toEqual([]);
  expect(model.requests[0]?.messages).toHaveLength(1);
  const content = JSON.stringify(model.requests[0]?.messages);
  expect(content).toContain(criterion);
  expect(content).not.toMatch(/X37|Новый выпуск/);
  expect(provider.requests).toHaveLength(2);
  expect(sent.slice(count)).toHaveLength(1);
  expect(sent.at(-1)?.text).toContain(summary);
  expect(sent.at(-1)?.text).not.toContain(criterion);
}, 10000);

test("D9.3 · общий чат подтверждает длинный смысловой черновик из ответа Telegram", async () => {
  const text = "Проверь сборку. ".repeat(185).trim();
  const { telegram, click, client, state, local } = await trustedProject([
    FakeProvider.call("schedule_task", {
      kind: "agent",
      type: "event",
      source: "signal",
      signal_name: "Build",
      task_title: "Сборка",
      text,
      condition: "semantic",
      condition_text: "Вышла стабильная версия",
    }),
    FakeProvider.text("Проверьте правило."),
  ]);
  const draft = await telegram("Проверяй стабильные сборки по сигналу Build");
  await state.channels.settled();
  expect(draft.text.length).toBeGreaterThan(3180);
  expect(draft.text.length).toBeLessThanOrEqual(3400);
  expect(draft.text).toContain(text);
  expect(draft.text).toContain("без истории и инструментов");
  expect((await client.planner()).tasks[0]?.state).toBe("draft");
  expect((await click(draft, "Подтвердить")).text).toContain("подтверждено");
  expect((await client.planner()).tasks[0]).toMatchObject({ state: "active", revision: 2, text });
  expect(local.requests).toHaveLength(2);
}, 10000);

test("D9.3 · Telegram меняет смысловой фильтр по просьбе в общем чате с разовым разрешением", async () => {
  let id = "";
  const criterion = "Изменились условия возврата, исключи новости";
  const { chat, telegram, click, state, client } = await trustedProject([
    FakeProvider.call("list_schedules", {}, "list"),
    FakeProvider.call(
      "change_schedule",
      {
        get id() {
          return id;
        },
        revision: 1,
        action: "edit",
        condition: "semantic",
        condition_text: criterion,
      },
      "edit",
    ),
    FakeProvider.text("Условие изменено."),
  ]);
  const task = await client.createSchedule(chat.id, {
    kind: "reminder",
    title: "Возвраты",
    text: "Условия обновились",
    notify: true,
    zone: "UTC",
    miss: "skip",
    delivery: "local",
    rule: {
      type: "event",
      intervalSeconds: 60,
      source: { type: "signal", name: "Policy" },
      condition: { type: "contains", text: "возврат" },
    },
  });
  id = task.id;
  const review = await telegram("Проверь возвраты по смыслу и исключи новости");
  for (const part of [
    "возврат",
    criterion,
    "Модель чата",
    "без истории и инструментов",
    "Чат Luna",
  ])
    expect(review.text).toContain(part);
  expect(state.log.planner().get(id)?.rule).toEqual(task.rule);
  await click(review, "Разрешить один раз");
  await state.channels.settled();
  expect(state.log.planner().get(id)).toMatchObject({
    revision: 2,
    delivery: "local",
    kind: "reminder",
    rule: { ...task.rule, condition: { type: "semantic", text: criterion } },
  });
}, 10000);

test("D9.3 · Telegram не раскрывает чувствительный фильтр и не даёт подтвердить его по id", async () => {
  const { pair, telegram, client, state } = setup([
    FakeProvider.call("schedule_task", {
      kind: "reminder",
      type: "event",
      source: "signal",
      signal_name: "Статус",
      condition: "contains",
      condition_text: "пароль=пример",
      task_title: "Состояние",
      text: "Состояние изменилось",
    }),
    FakeProvider.text("Создан черновик. Фильтр «пароль=пример»."),
  ]);
  await pair({ projectMode: "selected" });
  const prompt = await telegram("Сообщи о событии Статус с фильтром");
  await state.channels.settled();
  const [task] = (await client.planner()).tasks;
  if (!task) throw Error("Нет черновика");
  const overview = await telegram("/planner");
  expect(JSON.stringify([prompt, overview])).not.toMatch(/пароль=пример|\/confirm /);
  expect(prompt.text).toContain("в Luna на компьютере");
  expect((await telegram("/status")).text).not.toContain("пароль=пример");
  await telegram(`/confirm ${task.id}.${task.revision}`);
  expect((await client.planner()).tasks[0]?.state).toBe("draft");
}, 10000);

test("D9.3 · Telegram сохраняет буквальные имена сигналов и маски файлов в подтверждении", async () => {
  const { pair, telegram, client, state, path } = setup([
    ...[
      { source: "signal", signal_name: "_failed_" },
      { source: "file", folder: ".", pattern: "*report*" },
    ].map((source) =>
      FakeProvider.call(
        "schedule_task",
        {
          kind: "reminder",
          type: "event",
          task_title: source.source,
          text: "Проверить",
          ...source,
        },
        source.source,
      ),
    ),
    FakeProvider.text("Подтвердите правила."),
  ]);
  const binding = await pair({ projectMode: "selected" });
  await client.channel({
    action: "projects",
    binding,
    projects: [{ path, access: "edit", chats: false }],
  });
  await telegram("/project 1");
  const prompt = await telegram("Следи за сигналом _failed_ и файлами *report*");
  await state.channels.settled();
  expect(prompt.text).toContain("_failed_");
  expect(prompt.text).toContain("*report*");
  expect(
    prompt.reply_markup?.inline_keyboard
      .flat()
      .filter((b) => b.callback_data.startsWith("/confirm ")),
  ).toHaveLength(2);
}, 10000);

test("D9.3 · длинные URL в ограниченном Telegram сохраняют управление каждым черновиком", async () => {
  const urls = [1, 2].map((i) => `https://example.com/${"b".repeat(1750)}/${i}`);
  const { pair, telegram, click, client, state } = setup([
    ...urls.map((url, i) =>
      FakeProvider.call(
        "schedule_task",
        {
          kind: "reminder",
          type: "event",
          source: "web",
          url,
          task_title: `Лента ${i}`,
          text: "Новости",
        },
        `feed-${i}`,
      ),
    ),
    FakeProvider.text("Подтвердите правила."),
  ]);
  await pair({ projectMode: "selected", control: "limited" });
  await telegram("Следи за двумя лентами");
  await state.channels.settled();
  const tasks = (await client.planner()).tasks;
  expect(tasks).toHaveLength(2);
  const first = await telegram("/planner");
  const second = await click(first, "Далее");
  for (const page of [first, second]) {
    const matches = urls.filter((url) => page.text.includes(url));
    expect(matches).toHaveLength(1);
    const title = `Лента ${urls.indexOf(matches[0] ?? "")}`;
    const task = tasks.find((t) => t.title === title);
    expect(page.text).toContain(title);
    const buttons = page.reply_markup?.inline_keyboard.flat().map((b) => b.callback_data);
    expect(buttons?.filter((b) => b.startsWith("/confirm "))).toEqual([`/confirm ${task?.id}.1`]);
  }
  expect(second.text).not.toBe(first.text);
  const back = await click(second, "Назад");
  expect(back.text).toBe(first.text);
  await click(await click(back, "Далее"), "Подтвердить");
  const active = (await client.planner()).tasks.find((task) => task.state === "active");
  if (!active) throw Error("Задача второй страницы не подтверждена");
  expect(second.text).toContain(active.title);
  const overview = await telegram("/planner");
  const paused = await click(await click(overview, "Далее"), "Пауза");
  expect(paused.text).toContain(active.title);
  expect(paused.text).toContain("на паузе");
  expect((await click(paused, "Возобновить")).text).toContain("включено");
}, 10000);

test("D9.3 · Telegram показывает событие до подтверждения и доставляет только точный сигнал", async () => {
  const { pair, telegram, click, client, state, provider, sent } = setup([
    FakeProvider.call("schedule_task", {
      kind: "reminder",
      type: "event",
      source: "signal",
      signal_name: "Build OK",
      condition: "all",
      condition_text: "РЕЛИЗ, Linux",
      task_title: "Сборка",
      text: "Сборка готова!",
    }),
    FakeProvider.text("Подтвердите расписание."),
  ]);
  const binding = await pair({ projectMode: "selected" });
  const prompt = await telegram("Сообщи о событии Build OK для релиза Linux");
  await state.channels.settled();
  expect(prompt.text).toContain("Build OK");
  expect(prompt.text).toContain("РЕЛИЗ, Linux");
  expect(prompt.text).toContain("Сборка готова!");
  expect(provider.requests[0]?.system).toContain("source=signal");
  const [task] = (await client.planner()).tasks;
  if (!task) throw Error("Нет черновика");
  expect(task).toMatchObject({
    state: "draft",
    nextAt: null,
    delivery: "telegram",
    binding: { id: binding },
    rule: { type: "event", source: { type: "signal", name: "Build OK" }, intervalSeconds: 60 },
  });
  const emit = (name: string, id: string) =>
    client.emitEvent(task.sessionId, { name, id, text: "Релиз linux готов" });
  expect(await emit("Build OK", "draft")).toBe(0);
  await click(prompt, "Подтвердить");
  expect((await client.planner()).tasks[0]?.state).toBe("active");
  expect(await emit("build ok", "other")).toBe(0);
  const overview = await telegram("/planner");
  expect(overview.text).toContain("Build OK");
  const paused = await click(overview, "Пауза");
  expect((await client.planner()).tasks[0]?.state).toBe("paused");
  expect(await emit("Build OK", "paused")).toBe(0);
  await click(paused, "Возобновить");
  expect((await client.planner()).tasks[0]).toMatchObject({
    state: "active",
    binding: { id: binding },
    rule: task.rule,
  });
  expect(await emit("Build OK", "first")).toBe(1);
  state.planner.tick(state, Date.now());
  await state.planner.settled();
  expect(sent.at(-1)?.text).toContain("Сборка готова!");
  expect(sent.at(-1)?.text).toContain("Релиз linux готов");
  expect(provider.requests).toHaveLength(2);
}, 10000);

for (const kind of ["reminder", "agent"] as const) {
  test(`D9.2 · ${kind === "agent" ? "поручение" : "повторное напоминание"} требует подтверждения`, async () => {
    const { pair, telegram, client, state, click, calls, path } = setup([
      FakeProvider.call("schedule_task", {
        kind,
        ...(kind === "agent"
          ? { type: "once", in_seconds: 3600 }
          : { type: "repeat", days: [1], time: "09:00" }),
        task_title: "Итоги",
        text: kind === "agent" ? "Составь сводку по заявкам" : "Проверь сводку",
      }),
      FakeProvider.text("Подтвердите расписание."),
    ]);
    const binding = await pair({ projectMode: "selected" });
    await client.channel({
      action: "projects",
      binding,
      projects: [{ path, access: "edit", chats: false }],
    });
    await telegram("/project 1");
    const prompt = await telegram(
      kind === "agent" ? "Составь сводку через час" : "Напоминай по понедельникам в 9:00",
    );
    await state.channels.settled();
    expect((await client.planner()).tasks).toMatchObject([{ kind, state: "draft" }]);
    expect(JSON.stringify(prompt)).toContain("/confirm ");
    await click(prompt, "Подтвердить");
    await waitFor(() => calls.includes("editMessageReplyMarkup"));
    expect(calls).toContain("answerCallbackQuery");
    expect((await client.planner()).tasks[0]?.state).toBe("active");
  }, 10000);
}

for (const stop of [true, false]) {
  test(`D9.2 · ${stop ? "/stop" : "отзыв истории"} очищает черновик вложения до запуска`, async () => {
    const { binding, client, state, network, telegram, local, path } = await trustedProject([]);
    await telegram("/new");
    const id = new ChannelRoutes(state).current(binding);
    if (!id) throw Error("Missing session");
    state.runtimes.finishing.add(id);
    try {
      await state.channels.receive({
        binding,
        id: "held-doc",
        at: Date.now(),
        text: "Что в файле?",
        attachment: {
          kind: "document",
          fileId: "sales-id",
          name: "sales.csv",
          size: network.bytes.length,
        },
      });
      await state.channels.settled();
      expect(state.materials.list(id).draft).toHaveLength(1);
      expect((await client.listMaterials(id)).draft).toEqual([]);
      const job = state.log.channels().queue(binding)[0];
      if (!job) throw Error("Missing job");
      expect(job.history_version).toBeTruthy();
      if (stop) await telegram(`/stop ${job.seq}`);
      else
        for (const chats of [false, true])
          await client.channel({
            action: "projects",
            binding,
            projects: [{ path, access: "edit", chats }],
          });
      expect(state.log.channels().queue(binding)).toEqual([]);
      expect(state.materials.list(id).draft).toHaveLength(0);
      expect(local.requests).toHaveLength(0);
    } finally {
      state.runtimes.finishing.delete(id);
    }
  }, 15000);
}

test("D9.2 · кнопки Telegram открывают локальный запуск и принимают конкретную правку", async () => {
  const { app, chat, path, state, telegram, click } = await trustedProject([
    FakeProvider.call("write_file", { file_path: "phone.txt", content: "ok" }, "call"),
    FakeProvider.text("Сохранено"),
  ]);
  await turn(app, chat.id, path, "Создай файл");
  expect(state.manager.get(chat.id)?.status).toBe("waiting");
  const list = await telegram("/tasks");
  const status = await click(list, "Заказы");
  expect(status.text).toContain("phone.txt");
  expect(status.text).toContain("ok");
  const permission = await click(status, "Разрешить один раз");
  expect(permission.text).toContain("Разрешено");
  await state.manager.wait(chat.id);
  expect(readFileSync(join(path, "phone.txt"), "utf8")).toBe("ok");
}, 12000);

test("D9.2 · позднее нажатие на компьютере не одобряет новый вызов с тем же id после решения в Telegram", async () => {
  const { app, chat, path, state, telegram, click, client } = await trustedProject([
    ...["one", "two"].map((n) =>
      FakeProvider.call("write_file", { file_path: `${n}.txt`, content: n }, "same"),
    ),
    FakeProvider.text("Финиш"),
  ]);
  await turn(app, chat.id, path, "Запиши два файла");
  const events = client.attach(chat.id);
  const next = async () => {
    for (;;) {
      const row = await events.next();
      if (row.done) throw Error("no decision");
      if (row.value.event === "approval_needed") {
        const key = row.value.value.action_requests[0]?.call_id;
        if (!key) throw Error("missing request");
        return key;
      }
    }
  };
  try {
    const first = await next();
    await click(await telegram("/status"), "Отклонить");
    const second = await next();
    expect(first).not.toBe(second);
    await expect(client.decide(chat.id, first, { type: "approve" })).rejects.toThrow();
    await client.decide(chat.id, second, { type: "reject" });
    await state.manager.wait(chat.id);
    expect(readdirSync(path)).not.toContain("two.txt");
  } finally {
    await events.return(undefined);
  }
}, 10000);

test("Telegram · после смены буфера при отключённом клиенте первым доступен вопрос B", async () => {
  const { app, chat, path, state, client, telegram, click } = await trustedProject([
    FakeProvider.call("ask_user", { question: "Вопрос A?", options: ["Да"] }, "same"),
    FakeProvider.text("Готово A"),
    FakeProvider.call("ask_user", { question: "Вопрос B?" }, "same"),
    FakeProvider.text("Готово B"),
  ]);
  const store = new SessionStore({ client, sessionId: chat.id, workdir: path });
  const current = () => store.getSnapshot().approvals[0];
  try {
    await turn(app, chat.id, path, "Первый");
    const disconnect = new AbortController();
    const first = store.watchOutOfTurn(disconnect.signal);
    await waitFor(() => current()?.args.question === "Вопрос A?");
    const previous = current()?.call_id;
    disconnect.abort();
    await first;
    await click(await telegram("/status"), "Да");
    await state.manager.wait(chat.id);
    await turn(app, chat.id, path, "Следующий");
    const second = store.watchOutOfTurn(new AbortController().signal);
    await waitFor(() => store.getSnapshot().approvals.some((a) => a.args.question === "Вопрос B?"));
    expect(store.getSnapshot().approvals).toHaveLength(1);
    const id = current()?.call_id;
    if (!id) throw Error("Нет второго вопроса");
    expect(id).not.toBe(previous);
    await store.decide(id, { type: "reject" });
    await second;
    expect(store.getSnapshot().approvals).toEqual([]);
  } finally {
    store.dispose();
  }
}, 10000);

test("Telegram · UUID правки общий для подтверждения, старта, финала и replay перед ask_user", async () => {
  const { chat, path, telegram, click, client } = await trustedProject([
    FakeProvider.call("ask_user", { question: "Начать?", options: ["Да"] }, "same"),
    FakeProvider.call("write_file", { file_path: "reply.txt", content: "ok" }, "same"),
    FakeProvider.call("ask_user", { question: "Продолжить?" }, "same"),
    FakeProvider.text("Готово"),
  ]);
  const store = new SessionStore({ client, sessionId: chat.id, workdir: path });
  const approvals = () => store.getSnapshot().approvals;
  const running = store.send("Запиши файл");
  try {
    await waitFor(() => approvals()[0]?.name === "ask_user");
    const first = approvals()[0]?.call_id;
    await click(await telegram("/status"), "Да");
    await waitFor(() => approvals()[0]?.name === "write_file");
    const id = approvals()[0]?.call_id;
    if (!id) throw Error("Нет ID подтверждения записи");
    expect(id).not.toBe("same");
    let after = -1;
    for await (const event of client.attach(chat.id)) {
      if (event.event !== "approval_needed") continue;
      expect(event.value.action_requests[0]?.call_id).toBe(id);
      expect(event.run_id).toBeDefined();
      after = event.index ?? -1;
      break;
    }
    expect(after).toBeGreaterThan(0);
    await click(await telegram("/status"), "Разрешить один раз");
    await waitFor(() => approvals().some((a) => a.args.question === "Продолжить?"));
    expect(approvals().map((a) => a.name)).toEqual(["ask_user"]);
    const next = approvals()[0]?.call_id;
    if (!next) throw Error("Нет второго вопроса");
    expect(next).not.toBe(first);
    expect(store.getSnapshot().items).toContainEqual(
      expect.objectContaining({
        kind: "tool",
        name: "write_file",
        callId: id,
        status: "ok",
      }),
    );
    const ids: string[] = [];
    for await (const event of client.attach(chat.id, { after })) {
      if (event.event === "tool_started" || event.event === "tool_finished") {
        if (event.name === "write_file") ids.push(event.call_id);
      }
      if (event.event === "approval_needed") break;
    }
    expect(ids).toEqual([id, id]);
    await store.decide(next, { type: "reject" });
    await running;
    expect(approvals()).toEqual([]);
  } finally {
    store.dispose();
  }
}, 10000);

test("D9.2 · общий агент предлагает проверенный источник и выдаёт его кнопкой", async () => {
  const { telegram, click, documents } = await trustedProject([
    FakeProvider.call("read_file", { file_path: "orders.log" }),
    FakeProvider.text("Источник — orders.log"),
  ]);
  const answer = await telegram("Найди ошибку заказа 142");
  await click(answer, "Получить orders.log");
  expect(await documents[0]?.text()).toBe("142 PAY-408");
}, 10000);
test("D9.2 · с телефона можно уточнить собственное задание, ожидающее подтверждения", async () => {
  const { telegram, click, state, local } = await trustedProject([
    FakeProvider.call("write_file", { file_path: "orders-copy.txt", content: "test" }),
    FakeProvider.text("Готово"),
  ]);
  const pending = await telegram("Создай копию");
  expect((await telegram("/status")).text).toContain("Ждёт решения");
  const prompt = await telegram("/steer Проверь  двойные пробелы");
  expect((await click(prompt, "Подтвердить")).text).toContain("Уточнение");
  await click(pending, "Отклонить");
  await state.channels.settled();
  expect(JSON.stringify(local.requests.at(-1)?.messages)).toContain("Проверь  двойные пробелы");
}, 15000);

test("D9.2 · в общем чате кнопка выдаёт однократно только упомянутый прочитанный CSV", async () => {
  const { telegram, click, path, documents, state } = await trustedProject([
    assistantMessage([
      {
        type: "tool_call",
        name: "read_file",
        id: "csv",
        args: { file_path: "Продажи.csv" },
        extra: {},
      },
      {
        type: "tool_call",
        name: "read_file",
        id: "log",
        args: { file_path: "orders.log" },
        extra: {},
      },
    ]),
    FakeProvider.text("Итоги в `Продажи.csv` и справка в другом файле."),
    FakeProvider.text("Ещё раз Продажи.csv."),
  ]);
  const data = "город,факт\nОрёл,82";
  writeFileSync(join(path, "Продажи.csv"), data);
  const msg = await telegram("Где итоги?");
  await state.channels.settled();
  const items = msg.reply_markup?.inline_keyboard
    .flat()
    .filter((b) => b.callback_data.startsWith("/download "));
  expect(items?.map((b) => b.text)).toEqual(["📎 Получить Продажи.csv"]);
  expect(documents).toHaveLength(0);
  await click(msg, "Получить");
  expect(await documents[0]?.text()).toBe(data);
  expect((await click(msg, "Получить")).text).toContain("устарела");
  expect(JSON.stringify(await telegram("Повтори"))).not.toContain("/download ");
  expect(documents).toHaveLength(1);
}, 15000);

test("D9.2 · подмена после чтения до обработки tool_finished не даёт получить новую версию", async () => {
  const { telegram, file, state, chat, documents } = await trustedProject([
    FakeProvider.call("read_file", { file_path: "orders.log" }),
    FakeProvider.text("Прочитан orders.log."),
  ]);
  let changed = false;
  const unsubscribe = state.manager.subscribe(chat.id, (e) => {
    if (e.event !== "tool_finished" || e.name !== "read_file" || !e.ok) return;
    const next = file + ".new";
    writeFileSync(next, "999 PAY-000");
    renameSync(next, file);
    changed = true;
  });
  try {
    const msg = await telegram("Какие заказы?");
    await state.channels.settled();
    expect(changed).toBe(true);
    expect(JSON.stringify(msg)).not.toContain("/download ");
    expect(documents).toHaveLength(0);
  } finally {
    unsubscribe();
  }
}, 10000);

test("D9.2 · общий чат сверяет ревизию и права при клике, скрывает запрещённое и ошибки чтения", async () => {
  const read = FakeProvider.call("read_file", { file_path: "orders.log" });
  const answer = FakeProvider.text("Источник — orders.log.");
  const { telegram, click, path, file, documents } = await trustedProject(
    [read, answer, read, answer, read, answer, read, answer],
    "full",
  );
  const first = await telegram("Проверь заказы");
  writeFileSync(file, "999 PAY-000");
  expect((await click(first, "Получить")).text).toContain("изменился");
  const second = await telegram("Сверь повторно");
  mkdirSync(join(path, ".luna"), { recursive: true });
  const permissions = join(path, ".luna", "permissions.toml");
  writeFileSync(permissions, 'deny = ["send_file:orders.log"]\n');
  expect((await click(second, "Получить")).text).toContain("доступ закрыт");
  expect(JSON.stringify(await telegram("Что в журнале?"))).not.toContain("/download ");
  unlinkSync(permissions);
  unlinkSync(file);
  expect(JSON.stringify(await telegram("Есть журнал?"))).not.toContain("/download ");
  expect(documents).toHaveLength(0);
}, 15000);

test("ask_user · Telegram full ждёт выбора, защищает повторный call_id и пропуск", async () => {
  const { chat, telegram, click, state, local, sent } = await trustedProject(
    [
      FakeProvider.call(
        "ask_user",
        { question: "Формат?", options: ["CSV", "JSON"], multiple: true },
        "again",
      ),
      FakeProvider.call("ask_user", { question: "Период?" }, "again"),
      FakeProvider.text("Готово"),
    ],
    "full",
  );
  const card = await telegram("Уточни формат");
  const firstId = state.runtimes.peek(chat.id)?.session.pendingApprovals()[0];
  if (!firstId) throw Error("Нет первого вопроса");
  expect(local.requests[0]?.tools.map((t) => t.name)).toContain("ask_user");
  expect(card.text).toContain("Формат?");
  const items = card.reply_markup?.inline_keyboard.flat() ?? [];
  expect(items.some((b) => b.callback_data.startsWith("/yes"))).toBe(false);
  const old = items.find((b) => b.text.includes("CSV"))?.callback_data ?? "";
  expect(old).toStartWith("/pick ");
  expect((await telegram("не новая задача")).text).toContain("Выберите вариант");
  expect((await telegram(old)).text).toContain("закрыт");
  const one = await click(card, "CSV");
  const two = await click(one, "JSON");
  expect(two.text).toContain("Формат?");
  const confirm = two.reply_markup?.inline_keyboard
    .flat()
    .find((b) => b.text.includes("Отправить выбранные"))?.callback_data;
  if (!confirm) throw Error("Нет отправки");
  await click(two, "Отправить выбранные");
  await waitFor(() => sent.some((m) => m.text.includes("Период?")));
  const other = sent.find((m) => m.text.includes("Период?"));
  if (!other) throw Error("Missing second question");
  expect(local.requests).toHaveLength(2);
  const answer = JSON.stringify(local.requests[1]?.messages.at(-1));
  expect(answer).toContain("answers");
  expect(answer).toContain("CSV");
  expect(answer).toContain("JSON");
  expect((await telegram(confirm, two)).text).toContain("закрыт");
  const pending = state.runtimes.peek(chat.id)?.session.pendingApprovals();
  expect(pending).toHaveLength(1);
  expect(pending).not.toContain(firstId);
  await click(other, "Пропустить");
  await state.manager.wait(chat.id);
  expect(JSON.stringify(local.requests[2]?.messages.at(-1))).toContain("skipped");
  expect(local.requests).toHaveLength(3);
}, 15000);

test("ask_user · отправка по видимой клавиатуре до HTTP-ответа Telegram", async () => {
  const { pair, telegram, click, send, sent, network, provider, state } = setup([
    FakeProvider.call(
      "ask_user",
      { question: "Форматы?", options: ["CSV", "PDF"], multiple: true },
      "formats",
    ),
    FakeProvider.text("Готово"),
  ]);
  await pair({ control: "limited" });
  const card = await telegram("Уточни форматы");
  const edit = Promise.withResolvers<void>();
  network.editResponse = edit.promise;
  try {
    const visible = await click(card, "PDF");
    const submit = visible.reply_markup?.inline_keyboard
      .flat()
      .find((b) => b.text.includes("Отправить выбранные"));
    if (!submit) throw Error("Нет кнопки отправки");
    expect(provider.requests).toHaveLength(1);
    await send(submit.callback_data, sent.indexOf(visible) + 3);
    await waitFor(() => provider.requests.length > 1);
    expect(provider.requests[1]?.messages.at(-1)?.content[0]).toMatchObject({
      call_id: "formats",
      is_error: false,
      content: [{ type: "text", text: JSON.stringify({ answers: ["PDF"] }) }],
    });
  } finally {
    edit.resolve();
  }
  await state.channels.settled();
  expect(sent.some((m) => m.text.includes("Вопрос уже закрыт"))).toBe(false);
  expect(provider.requests).toHaveLength(2);
}, 10000);

for (const [failure, action, expected] of [
  ["reject", "повтор", { answers: ["CSV", "PDF"] }],
  ["reject", "пропуск", { skipped: true }],
  ["reject", "свой ответ", { answers: ["CSV", "JSON"] }],
  ["offline", "отправка", { answers: ["CSV"] }],
  ["lost", "отправка", { answers: ["CSV", "PDF"] }],
] as const) {
  test(`ask_user · сбой клавиатуры ${failure} · ${action} по видимой версии`, async () => {
    const { pair, telegram, click, send, sent, network, provider, state } = setup([
      FakeProvider.call(
        "ask_user",
        { question: "Форматы?", options: ["CSV", "PDF"], multiple: true },
        "formats",
      ),
      FakeProvider.text("Готово"),
    ]);
    await pair({ control: "limited" });
    const first = await click(await telegram("Уточни форматы"), "CSV");
    const index = sent.indexOf(first);
    const pdf = first.reply_markup?.inline_keyboard.flat().find((b) => b.text.includes("PDF"));
    if (!pdf) throw Error("Нет кнопки PDF");
    network.editFailures.push(failure);
    await send(pdf.callback_data, index + 3);
    await waitFor(() => !network.editFailures.length);
    const visible = sent[index];
    if (!visible) throw Error("Нет карточки");
    expect(visible === first).toBe(failure !== "lost");
    expect(provider.requests).toHaveLength(1);
    if (action === "свой ответ") await send("JSON", undefined, undefined, undefined, index + 3);
    else if (action === "пропуск") await click(visible, "Пропустить");
    else {
      const card = action === "повтор" ? await click(visible, "PDF") : visible;
      await click(card, "Отправить выбранные");
    }
    await waitFor(() => provider.requests.length > 1);
    expect(provider.requests[1]?.messages.at(-1)?.content[0]).toMatchObject({
      call_id: "formats",
      is_error: false,
      content: [{ type: "text", text: JSON.stringify(expected) }],
    });
    await state.channels.settled();
  }, 10000);
}

test("ask_user · /status отвечает на локальный вопрос отдельно от /approve", async () => {
  const { app, chat, path, state, telegram, click, local } = await trustedProject([
    FakeProvider.call("ask_user", { question: "Период?", options: ["Март", "Июнь"] }),
    FakeProvider.text("Готово"),
  ]);
  await turn(app, chat.id, path, "Выбери период");
  const card = await telegram("/status");
  expect(card.text).toContain("Период?");
  expect(
    card.reply_markup?.inline_keyboard.flat().some((b) => b.callback_data.startsWith("/approve")),
  ).toBe(false);
  await click(card, "Июнь");
  await state.manager.wait(chat.id);
  expect(JSON.stringify(local.requests[1]?.messages.at(-1))).toContain("Июнь");
}, 10000);

// На Windows эти сценарии затрагивают системное хранилище. Сроки ожидания событий прежние.
const winTimeout = process.platform === "win32" ? 20_000 : 10_000;
const winReplyTimeout = process.platform === "win32" ? 20_000 : 12_000;

test(
  "ask_user · Telegram принимает свой ответ только к исходному вопросу, даже если он похож на команду",
  async () => {
    const { chat, client, telegram, state, send, sent, local } = await trustedProject([
      FakeProvider.call("ask_user", { question: "Какой текст?" }, "ask"),
      FakeProvider.text("Получено"),
    ]);
    const card = await telegram("Уточни текст");
    const message = sent.indexOf(card) + 3;
    const skip = card.reply_markup?.inline_keyboard
      .flat()
      .find((b) => b.text === "Пропустить")?.callback_data;
    if (!skip) throw Error("Нет пропуска");
    const token = skip.split(" ")[1]?.split(".")[0];
    expect((await telegram(`/yes ${token}`)).text).toContain("закрыт");
    expect(state.runtimes.peek(chat.id)?.session.pendingApprovals()).toHaveLength(1);
    await send("/stop", undefined, undefined, undefined, message);
    await waitFor(() => local.requests.length === 2);
    await state.manager.wait(chat.id);
    expect(JSON.stringify(local.requests[1]?.messages.at(-1))).toContain("/stop");
    expect(state.manager.get(chat.id)?.status).toBe("done");
    await send("поздний ответ", undefined, undefined, undefined, message);
    await waitFor(() => sent.some((m) => m.text.includes("Вопрос уже закрыт")));
    expect(local.requests).toHaveLength(2);
    expect((await client.channels()).state).toBe("connected");
  },
  winReplyTimeout,
);

test("ask_user · ответ на компьютере снимает кнопки Telegram при повторном call_id", async () => {
  const { app, chat, path, state, telegram, click, client, local } = await trustedProject([
    FakeProvider.call("ask_user", { question: "Первый?", options: ["Раз"] }, "same"),
    FakeProvider.call("ask_user", { question: "Второй?", options: ["Два"] }, "same"),
    FakeProvider.text("Готово"),
  ]);
  const events = await turn(app, chat.id, path, "Уточни");
  const first = await telegram("/status");
  const waiting = events.find((event) => event.event === "approval_needed");
  const callId = waiting?.value.action_requests[0]?.call_id;
  if (!callId) throw Error("Нет вопроса");
  await client.decide(chat.id, callId, { type: "reject" });
  await waitFor(
    () => state.manager.events(chat.id).filter((e) => e.event === "approval_needed").length === 2,
  );
  expect((await click(first, "Раз")).text).toContain("закрыт");
  expect(local.requests).toHaveLength(2);
  const second = await telegram("/status");
  await click(second, "Два");
  await state.manager.wait(chat.id);
  expect(JSON.stringify(local.requests[2]?.messages.at(-1))).toContain("Два");
}, 10000);

test("ask_user · после ответа в Telegram Desktop привязывает ответ ко второму вопросу", async () => {
  const { chat, path, telegram, click, client, local } = await trustedProject([
    FakeProvider.call("ask_user", { question: "Имя?", options: ["Анна"] }, "call_0"),
    FakeProvider.call("ask_user", { question: "Город?" }, "call_0"),
    FakeProvider.text("Готово"),
  ]);
  const store = new SessionStore({ client, sessionId: chat.id, workdir: path });
  const current = () => store.getSnapshot().approvals[0];
  const running = store.send("Уточни");
  try {
    await waitFor(() => current()?.args.question === "Имя?");
    const first = current()?.call_id;
    if (!first) throw Error("Нет первого вопроса");
    await click(await telegram("/status"), "Анна");
    await waitFor(() => current()?.args.question === "Город?");
    const second = current()?.call_id;
    if (!second) throw Error("Нет второго вопроса");
    expect(second).not.toBe(first);
    const tools = () => store.getSnapshot().items.filter((item) => item.kind === "tool");
    expect(tools()).toMatchObject([
      { callId: first, status: "ok" },
      { callId: second, status: "running" },
    ]);
    for await (const event of client.attach(chat.id)) {
      if (event.event !== "approval_needed") continue;
      expect(event.value.action_requests).toMatchObject([{ call_id: second }]);
      break;
    }
    await expect(client.decide(chat.id, first, { type: "reject" })).rejects.toThrow();
    await store.decide(second, { type: "edit", args: { answers: ["Омск"] } });
    await running;
    expect(tools()[1]).toMatchObject({ status: "ok", answers: ["Омск"] });
    expect(store.getSnapshot().approvals).toEqual([]);
    expect(JSON.stringify(local.requests[2]?.messages.at(-1))).toContain("Омск");
  } finally {
    store.dispose();
  }
}, 10000);

test("ask_user · только текущая версия, владелец, чат, тема и действующий запрос", () => {
  const questions = new ChannelQuestions();
  const answers: QuestionAnswer[] = [];
  let live = true;
  const origin = {
    binding: "owner",
    threadId: 1,
    sessionId: "chat",
    title: "Тест",
    live: () => live,
    finish: (answer: QuestionAnswer) => answers.push(answer),
  };
  const args = { question: "Выберите", options: ["CSV", "PDF"], multiple: true };
  expect(questions.open(origin, { ...args, options: ["/Users/private/file"] })).toBeUndefined();
  const card = questions.open(origin, args);
  const data = card?.buttons?.[0]?.data;
  if (!data) throw Error("Нет клавиатуры");
  const event = {
    binding: "owner",
    id: "1",
    threadId: 1,
    at: Date.now(),
    callback: true,
    menuMessage: 123,
    text: data,
  };
  const submit = (changes = {}, session = "chat") =>
    questions.respond({ ...event, ...changes }, session);
  for (const wrong of [
    { binding: "new" },
    { threadId: 2 },
    { callback: false },
    { menuMessage: undefined },
  ])
    expect(submit(wrong).buttons).toBeUndefined();
  expect(submit({}, "other").buttons).toBeUndefined();
  const changed = submit();
  expect(changed.buttons?.[0]?.label).toContain("☑");
  expect(submit().buttons).toBeUndefined();
  const text = changed.buttons?.find((b) => b.data.endsWith(".send"))?.data;
  if (!text) throw Error("Нет отправки");
  expect(submit({ text, callback: false }).answered).toBeUndefined();
  expect(submit({ text, menuMessage: undefined }).answered).toBeUndefined();
  expect(card?.permitted?.()).toBe(true);
  changed.onDelivery?.("sent");
  expect(card?.permitted?.()).toBe(false);
  expect(submit().buttons).toBeUndefined();
  live = false;
  expect(submit({ text }).answered).toBeUndefined();
  live = true;
  setSystemTime(Date.now() + 121000);
  expect(submit({ text }).answered).toBeUndefined();
  expect(answers).toEqual([]);
});

test("ask_user · живой Telegram после ожидания общей очереди сохраняет интерактивность без Desktop", async () => {
  const { state, chat, local, binding, sent, click } = await trustedProject(
    [
      FakeProvider.call("ask_user", { question: "Какой год?", options: ["2025", "2026"] }),
      FakeProvider.text("Готово"),
    ],
    "session",
  );
  state.runtimes.finishing.add(chat.id);
  try {
    await state.channels.receive({
      binding,
      id: "queued-ask",
      text: "Подготовь отчёт",
      at: Date.now(),
    });
    expect(
      state.log
        .channels()
        .queue(binding)
        .some((item) => item.event === "queued-ask"),
    ).toBe(true);
    expect(local.requests).toHaveLength(0);
  } finally {
    state.runtimes.finishing.delete(chat.id);
  }
  state.messageQueue.wake(chat.id);
  await waitFor(
    () => sent.some((item) => item.text.includes("Какой год?")) || local.requests.length > 1,
  );
  expect(local.requests[0]?.tools.map((t) => t.name)).toContain("ask_user");
  const card = sent.find((item) => item.text.includes("Какой год?"));
  if (!card) throw Error("Вопрос из очереди не дошёл");
  expect(state.manager.get(chat.id)?.status).toBe("waiting");
  await click(card, "2026");
  await state.manager.wait(chat.id);
  expect(JSON.stringify(local.requests[1]?.messages.at(-1))).toContain("2026");
}, 10000);

for (const [control, chat] of [
  ["session", "personal"],
  ["full", "read"],
  ["ask", "analyst"],
  ["ask", "isolated"],
  ["limited", "personal"],
  ["limited", "read"],
] as const) {
  test(`ask_user · Telegram ${control} / ${chat} ждёт конкретного ответа без выдачи прав`, async () => {
    const isolated = control === "limited" || chat === "isolated";
    const script = [
      FakeProvider.call("ask_user", { question: "Какой месяц?", options: ["Март", "Май"] }, "q"),
      FakeProvider.call("write_file", { file_path: "orders.log", content: "изменено" }, "w"),
      FakeProvider.text("Выбран май"),
    ];
    const local = new FakeProvider(isolated ? [] : script);
    const { pair, telegram, click, state, provider, client, path, file } = setup(
      isolated ? script : [],
      false,
      local,
    );
    const binding = await pair({ control, projectMode: chat === "personal" ? "all" : "selected" });
    if (chat !== "personal") {
      await client.channel({
        action: "projects",
        binding,
        projects: [{ path, access: "read", chats: !isolated }],
      });
      await telegram("/project 1");
    }
    if (chat === "analyst") {
      const id = await client.createSession(path);
      const analyst = (await client.profiles(id)).cards.find((c) => c.record.ref.id === "analyst");
      if (!analyst) throw Error("Нет профиля аналитика");
      const { ref, revision } = analyst.record;
      await client.applyProfile(id, { ref, revision, reviewId: analyst.reviewId }, null);
      state.log.setTitle(id, "Заказы");
      state.log.append(id, "user", { message: userMessage("Заказы") });
      await click(await telegram("/chats"), "Заказы");
    }
    const model = isolated ? provider : local;
    const card = await telegram("Уточни месяц");
    const names = model.requests[0]?.tools.map((t) => t.name);
    expect(names).toContain("ask_user");
    expect(model.requests[0]?.system).toContain("Wait for the answer");
    expect(card.text).toContain("Какой месяц?");
    const [id] = state.manager.liveSessions();
    if (!id) throw Error("Нет активного хода");
    expect(state.manager.hasListeners(id)).toBe(true);
    expect((await telegram("Март")).text).toContain("Выберите вариант");
    expect(state.manager.get(id)?.status).toBe("waiting");
    expect(model.requests).toHaveLength(1);
    await click(card, "Май");
    await state.channels.settled();
    expect(state.manager.hasListeners(id)).toBe(false);
    expect(state.manager.get(id)?.status).toBe("done");
    expect((isolated ? local : provider).requests).toHaveLength(0);
    expect(model.requests[1]?.messages.at(-1)?.content[0]).toMatchObject({
      type: "tool_result",
      call_id: "q",
      is_error: false,
      content: [{ type: "text", text: JSON.stringify({ answers: ["Май"] }) }],
    });
    expect(model.requests[2]?.messages.at(-1)?.content[0]).toMatchObject({
      call_id: "w",
      is_error: true,
    });
    for (const name of ["execute", "write_file", "edit_file", "delete", "save_attachment"])
      expect(names).not.toContain(name);
    if (chat === "personal") expectPersonalTools(model);
    else expect(names).toContain("read_file");
    expect(readFileSync(file, "utf8")).toBe("142 PAY-408");
  }, 10000);
}

test(
  "ask_user · ответ в limited не подтверждает следующую правку с тем же call_id",
  async () => {
    const { pair, client, telegram, click, path, file, provider, send, sent, state } = setup([
      FakeProvider.call("read_file", { file_path: "orders.log" }),
      FakeProvider.call("ask_user", { question: "Какой статус?" }, "same"),
      FakeProvider.call(
        "edit_file",
        { file_path: "orders.log", old_string: "PAY-408", new_string: "Готово" },
        "same",
      ),
      FakeProvider.text("Без изменений"),
    ]);
    const binding = await pair({ control: "limited", projectMode: "selected" });
    await client.channel({ action: "projects", binding, projects: [{ path, access: "edit" }] });
    await telegram("/project 1");
    const card = await telegram("Обнови статус");
    expect(card.text).toContain("Какой статус?");
    await send("Готово", undefined, undefined, undefined, sent.indexOf(card) + 3);
    const approval = () => sent.find((m) => m.text.includes("Изменить orders.log?"));
    await waitFor(() => !!approval() || provider.requests.length > 3);
    const prompt = approval();
    if (!prompt) throw Error("Нет отдельного подтверждения правки");
    expect(provider.requests[2]?.messages.at(-1)?.content[0]).toMatchObject({
      call_id: "same",
      content: [{ type: "text", text: JSON.stringify({ answers: ["Готово"] }) }],
    });
    expect(provider.requests).toHaveLength(3);
    expect(readFileSync(file, "utf8")).toBe("142 PAY-408");
    await click(prompt, "Отклонить");
    await state.channels.settled();
    expect(provider.requests).toHaveLength(4);
    expect(readFileSync(file, "utf8")).toBe("142 PAY-408");
  },
  winTimeout,
);

test("ask_user · в limited шлюз слушает живой ход до первого запроса и отписывается при завершении", async () => {
  const { state, provider, pair, telegram } = setup([FakeProvider.text("Готово")]);
  await pair({ control: "limited" });
  const stream = provider.stream.bind(provider);
  let observed: string | undefined;
  provider.stream = (request) => {
    observed = state.manager.liveSessions().find((id) => state.manager.hasListeners(id));
    return stream(request);
  };
  await telegram("Привет");
  await state.channels.settled();
  if (!observed) throw Error("Нет слушателя Telegram");
  expect(state.manager.hasListeners(observed)).toBe(false);
});
