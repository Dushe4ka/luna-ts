import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Agent, FakeProvider, Session, toAbsPath, Workspace } from "@luna/core";
import { TelegramPolicy } from "../src/channels/files.ts";
import { Inbox, type InboxTarget, saveAttachmentTool } from "../src/channels/inbox.ts";
import { Telegram, type TelegramEvent } from "../src/channels/telegram.ts";
import { privateMessage, TelegramApi, TelegramError } from "../src/channels/telegram-api.ts";
import { TelegramStore } from "../src/channels/telegram-store.ts";
import { MaterialParserError } from "../src/materials/process.ts";
import { createApp, type LunaApp, shutdown } from "../src/server/app.ts";
import { makeSessionBuild } from "../src/server/runtime.ts";
import { cleanup, makeEnv, until } from "./support/server.ts";

const token = "123:fake_only_for_inbox_tests";
const binding = "e".repeat(48);
const bot = {
  id: 123,
  bot: "luna_test_bot",
  token,
  enabled: true,
  owner: { binding, id: 42, account: "42", startMessage: 3 },
};
const ok = (result: unknown) => Response.json({ ok: true, result });
const message = {
  from: { id: 42, is_bot: false },
  chat: { id: 42, type: "private" },
  message_id: 11,
  date: Math.floor(Date.now() / 1000),
};
const doc = { file_id: "doc", file_name: "Данные.txt", file_size: 3 };
const data = Buffer.from("abc");

test("личные документы с подписью и наибольший размер фото, без пересылок и чужих сообщений", () => {
  const parse = (patch: Record<string, unknown>) =>
    privateMessage({ message: { ...message, ...patch } }, bot);
  expect(parse({ document: doc, caption: "Прочитай", message_thread_id: 7 })).toMatchObject({
    text: "Прочитай",
    threadId: 7,
    attachment: { kind: "document", fileId: "doc", name: "Данные.txt", size: 3 },
  });
  expect(
    parse({
      photo: [
        { file_id: "big", width: 400, height: 300 },
        { file_id: "small", width: 10, height: 10 },
      ],
      media_group_id: "group",
    }),
  ).toMatchObject({
    text: "",
    attachment: { kind: "photo", fileId: "big", albumId: "group" },
  });
  for (const patch of [
    { from: { id: 99 }, chat: { id: 99, type: "private" } },
    { forward_origin: {} },
    { chat: { type: "group", id: 42 } },
    { message_id: 2 },
    { edit_date: 1 },
    { animation: {} },
    { document: { file_id: "https://example.invalid/a" } },
  ])
    expect(parse({ document: doc, ...patch })).toBeNull();
});

test("getFile требует доступа до и после ответа, токен не попадает в исключения", async () => {
  let allowed = false;
  let calls = 0;
  const api = new TelegramApi(
    async () => {
      calls++;
      allowed = false;
      return ok({ file_path: "documents/file_1.txt" });
    },
    () => true,
  );
  const signal = new AbortController().signal;
  const load = () => api.download(token, "doc", 10, signal, () => allowed);
  await expect(load()).rejects.toBeInstanceOf(TelegramError);
  expect(calls).toBe(0);
  allowed = true;
  await expect(load()).rejects.toBeInstanceOf(TelegramError);
  expect(calls).toBe(1);
  const broken = new TelegramApi(
    async (url, init) => {
      if (init.method === "GET") throw Error(url);
      return ok({ file_path: "documents/file_1.txt" });
    },
    () => true,
  );
  await expect(broken.download(token, "doc", 10, signal, () => true)).rejects.toThrow(
    "Не удалось получить файл",
  );
});

test("размер ограничен до getFile, по метаданным, заголовку и потоку без Content-Length", async () => {
  let calls = 0;
  let result: unknown = { file_path: "documents/a.txt", file_size: 4 };
  let response = () => new Response("abcd");
  const api = new TelegramApi(
    async (_, init) => {
      calls++;
      return init.method === "GET" ? response() : ok(result);
    },
    () => true,
  );
  const load = (expected?: number) =>
    api.download(token, "doc", 3, new AbortController().signal, () => true, expected);
  await expect(load(4)).rejects.toThrow("размер");
  expect(calls).toBe(0);
  await expect(load()).rejects.toThrow("размер");
  expect(calls).toBe(1);
  for (const path of ["../../x", "/tmp/test", "https://fake.net/x", "file/a%2fb", "f?x=1"]) {
    result = { file_path: path };
    await expect(load()).rejects.toBeInstanceOf(TelegramError);
  }
  expect(calls).toBe(6);
  result = { file_path: "documents/a.txt" };
  response = () => new Response(data, { headers: { "Content-Length": "4" } });
  await expect(load()).rejects.toThrow("размер");
  let cancelled = false;
  response = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(data);
          controller.enqueue(data);
        },
        cancel() {
          cancelled = true;
        },
      }),
    );
  await expect(load()).rejects.toThrow("размер");
  expect(cancelled).toBe(true);
  response = () => new Response("ab");
  await expect(load(3)).rejects.toBeInstanceOf(TelegramError);
  response = () =>
    new Response(null, { status: 302, headers: { Location: "https://example.invalid" } });
  await expect(load()).rejects.toBeInstanceOf(TelegramError);
});

let tmp: string;
let root: string;
let app: LunaApp;
let session: Session;
let inbox: Inbox;
let target: InboxTarget;
let allowed: boolean;
let replies: string[];
let submissions: { event: TelegramEvent; ids: string[] }[];
let downloads: string[];
const update = (id: string, text = "", albumId?: string): TelegramEvent => ({
  binding,
  id,
  text,
  at: Date.now(),
  threadId: 5,
  attachment: { kind: "document", fileId: id, name: `${id}.txt`, ...(albumId && { albumId }) },
});
const prompt = (id: string, text: string): TelegramEvent => ({
  binding,
  id,
  text,
  threadId: 5,
  at: Date.now(),
});

beforeEach(() => {
  const fixture = makeEnv("inbox-");
  tmp = fixture.tmp;
  mkdirSync(join(tmp, "project"));
  root = realpathSync(join(tmp, "project"));
  allowed = true;
  replies = [];
  submissions = [];
  downloads = [];
  app = createApp({
    token: "fake",
    env: fixture.env,
    trustCheck: (dir) => dir === root,
    build: makeSessionBuild({ env: fixture.env, providerFactory: () => new FakeProvider([]) }),
    materialExtractor: async (path) => {
      const text = readFileSync(path, "utf8");
      if (text === "broken") throw new MaterialParserError("corrupt");
      return [{ locator: "line:1", text }];
    },
  });
  session = Session.create(app.state.log, toAbsPath(root));
  target = {
    sessionId: session.id,
    scope: { binding, version: "v1", project: root, access: "edit", history: true },
    allowed: () => allowed,
    reply: (s) => replies.push(s),
    submit: (event, ids) => {
      submissions.push({ event, ids });
      return true;
    },
  };
  inbox = new Inbox(app.state, {
    verifiedBinding: () => binding,
    download: async (_, file) => {
      downloads.push(file);
      return file === "broken" ? Buffer.from("broken") : data;
    },
  });
});
afterEach(async () => {
  inbox.cancel();
  await inbox.settled();
  await shutdown(app);
  cleanup(tmp);
});

test("альбом с подписью поступает в D8 в порядке отправки одним запросом, без дублей", async () => {
  const first = update("first", "Сравни", "album");
  expect(inbox.handle(first, target)).toBe(true);
  inbox.handle(first, target);
  inbox.handle(
    { ...update("second"), attachment: { kind: "photo", fileId: "second", albumId: "album" } },
    target,
  );
  expect(downloads).toEqual([]);
  await inbox.settled();
  expect(downloads).toEqual(["first", "second"]);
  expect(submissions).toHaveLength(1);
  const request = submissions[0];
  if (!request) throw Error("Нет хода");
  expect(request.event).toEqual({
    binding,
    id: first.id,
    text: first.text,
    threadId: 5,
    at: first.at,
  });
  const items = app.state.materials.resolveAttachments(session.id, request.ids);
  expect(items.map((i) => i.mediaType)).toEqual(["text/plain", "image/jpeg"]);
  expect(existsSync(join(root, "first.txt"))).toBe(false);
  inbox.handle(update("late", "Ещё", "album"), target);
  expect(downloads).toHaveLength(2);
});

test("без подписи ждём текст в той же теме, команды и кнопки не забирают файл", async () => {
  inbox.handle(update("file"), target);
  expect(replies[0]).toContain("следующим сообщением");
  expect(inbox.handle(prompt("cmd", "/status"), target)).toBe(false);
  expect(inbox.handle({ ...prompt("cb", "кнопка"), callback: true }, target)).toBe(false);
  expect(inbox.handle({ ...prompt("else", "вопрос"), threadId: 7 }, target)).toBe(false);
  expect(downloads).toEqual([]);
  expect(inbox.handle(prompt("ask", "Сумма?"), target)).toBe(true);
  await inbox.settled();
  expect(submissions[0]?.event).toMatchObject({ id: "ask", text: "Сумма?" });
  expect(inbox.handle(prompt("next", "Ещё"), target)).toBe(false);
});

test("подпись второго файла отправляет оба вложения одним заданием в исходном порядке", async () => {
  inbox.handle(update("first"), target);
  expect(downloads).toEqual([]);
  const second = update("second", "Сравни оба");
  inbox.handle(second, target);
  inbox.handle(second, target);
  await inbox.settled();
  expect(downloads).toEqual(["first", "second"]);
  expect(submissions).toHaveLength(1);
  const request = submissions[0];
  if (!request) throw Error("Нет хода");
  expect(request.event).toMatchObject({ id: "second", text: "Сравни оба" });
  const files = app.state.materials.resolveAttachments(session.id, request.ids);
  expect(files.map((item) => item.displayName)).toEqual(["first.txt", "second.txt"]);
  expect(inbox.handle(prompt("next", "Ещё"), target)).toBe(false);
});

test("альбом с подписью включает ожидающий файл, но не следующий отдельный запрос", async () => {
  inbox.handle(update("before"), target);
  inbox.handle(update("one", "Сравни", "album"), target);
  inbox.handle(update("two", "", "album"), target);
  inbox.handle(update("after", "Прочитай отдельно"), target);
  await inbox.settled();
  expect(downloads).toEqual(["before", "one", "two", "after"]);
  expect(submissions.map(({ event, ids }) => [event.text, ids.length])).toEqual([
    ["Сравни", 3],
    ["Прочитай отдельно", 1],
  ]);
});

for (const reason of ["отмена", "отзыв прав"]) {
  test(`${reason} до передачи в очередь удаляет готовый черновик первого CSV`, async () => {
    let drafts: string[] = [];
    inbox = new Inbox(app.state, {
      verifiedBinding: () => binding,
      download: async (_, id) => {
        if (id === "second") {
          drafts = app.state.materials.list(session.id).draft.map((item) => item.displayName);
          if (reason === "отмена") inbox.cancel(binding, session.id);
          else allowed = false;
        }
        return data;
      },
    });
    inbox.handle(
      {
        ...update("first"),
        attachment: { kind: "document", fileId: "first", name: "first.csv" },
      },
      target,
    );
    inbox.handle(update("second", "Сравни оба"), target);
    await inbox.settled();
    expect(drafts).toEqual(["first.csv"]);
    expect(submissions).toEqual([]);
    expect(app.state.materials.list(session.id).draft).toEqual([]);
  });
}

test("отказ в доступе, подмена привязки, неверный формат и размер исключают загрузку", async () => {
  allowed = false;
  inbox.handle(update("denied", "Вопрос"), target);
  allowed = true;
  inbox.handle({ ...update("other", "Вопрос"), binding: "other" }, target);
  for (const name of ["../file.txt", "file.exe", "a.pdf", "b.png"]) {
    inbox.handle(
      {
        ...update(name, "Текст"),
        attachment: { kind: "document", name, fileId: "doc", size: 21 * 1024 ** 2 },
      },
      target,
    );
  }
  inbox.handle(update("later", "Прочти", "album"), target);
  inbox.cancel(binding, session.id);
  await inbox.settled();
  expect(downloads).toEqual([]);
  expect(submissions).toEqual([]);
  expect(replies).toHaveLength(4);
});

test("ошибка разбора и отказ очереди не оставляют черновиков или обрезанного альбома", async () => {
  inbox.handle(update("good", "Сравни", "group"), target);
  inbox.handle(update("broken", "", "group"), target);
  await inbox.settled();
  expect(replies.at(-1)).toContain("повреждён");
  expect(submissions).toEqual([]);
  expect(app.state.materials.list(session.id).draft).toEqual([]);
  const originals: ReturnType<typeof Bun.file>[] = [];
  inbox.handle(update("waiting"), target);
  inbox.handle(update("busy", "Вопрос"), {
    ...target,
    submit: (_, ids) => {
      for (const id of ids) originals.push(app.state.materials.content(session.id, id).file);
      return false;
    },
  });
  await inbox.settled();
  expect(originals).toHaveLength(2);
  for (const file of originals) expect(await file.exists()).toBe(false);
  expect(app.state.materials.list(session.id).draft).toEqual([]);
});

test("путь владельца от getUpdates через getFile до D8 без сети, чужой документ и дубль пропущены", async () => {
  const store = TelegramStore.open(app.state.env, true);
  if (!store) throw Error("Нет тестового хранилища");
  store.save(bot);
  store.close();
  let polls = 0;
  const calls: string[] = [];
  const errors: string[] = [];
  const received: TelegramEvent[] = [];
  const transport = new Telegram({
    env: app.state.env,
    closed: false,
    allowed: () => allowed,
    onRevoke: () => {},
    async onMessage(event) {
      received.push(event);
      inbox.handle(event, target);
    },
    fetch: async (url, init) => {
      const method = url.split("/").at(-1);
      if (method === "getMe") return ok({ id: 123, is_bot: true, username: bot.bot });
      if (method === "getWebhookInfo") return ok({ url: "" });
      if (method === "getUpdates") {
        if (polls++ === 0) {
          const input = { ...message, document: doc, caption: "Проверь", message_thread_id: 5 };
          return ok([
            {
              update_id: 8,
              message: { ...input, from: { id: 24 }, chat: { type: "private", id: 24 } },
            },
            { update_id: 9, message: input },
            { update_id: 9, message: input },
          ]);
        }
        return new Promise((_, reject) =>
          init.signal?.addEventListener("abort", () => reject(Error("stop")), { once: true }),
        );
      }
      if (method === "getFile") {
        calls.push(method);
        if (JSON.parse(String(init.body)).file_id !== "doc") errors.push("file_id");
        return ok({ file_path: "documents/f.txt", file_size: 3 });
      }
      if (method === "f.txt") {
        calls.push("body");
        if (
          url !== `https://api.telegram.org/file/bot${token}/documents/f.txt` ||
          init.redirect !== "manual" ||
          init.method !== "GET"
        )
          errors.push("download");
        return new Response(data);
      }
      return ok(true);
    },
  });
  inbox = new Inbox(app.state, transport);
  const signal = new AbortController().signal;
  await expect(transport.download(binding, "doc", 10, signal, () => true)).rejects.toThrow();
  transport.start();
  try {
    await until(() => polls > 1);
    await inbox.settled();
    await expect(transport.download("wrong", "doc", 10, signal, () => true)).rejects.toThrow();
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      binding,
      threadId: 5,
      text: "Проверь",
      attachment: { fileId: "doc" },
    });
    expect(errors).toEqual([]);
    expect(calls).toEqual(["getFile", "body"]);
    expect(submissions).toHaveLength(1);
    expect(app.state.materials.get(session.id, submissions[0]?.ids[0] ?? "")).toMatchObject({
      displayName: doc.file_name,
      status: "ready",
      byteSize: 3,
    });
  } finally {
    transport.stop();
  }
});

test("сбой и отмена получения не раскрывают адрес, при отзыве не запускают ход", async () => {
  let revoked = false;
  const next = Promise.withResolvers<void>();
  inbox = new Inbox(app.state, {
    verifiedBinding: () => binding,
    download: async (_, id, _limit, signal) => {
      if (id === "failure") throw Error(`https://api.telegram.org/file/bot${token}/file.txt`);
      next.resolve();
      return new Promise((_, reject) =>
        signal.addEventListener(
          "abort",
          () => {
            revoked = true;
            reject(Error(token));
          },
          { once: true },
        ),
      );
    },
  });
  inbox.handle(update("failure", "Прочитай"), target);
  await inbox.settled();
  expect(replies.join()).not.toContain(token);
  expect(replies).toHaveLength(1);
  inbox.handle(update("cancel", "Прочитай"), target);
  await next.promise;
  inbox.cancel(binding, session.id);
  await inbox.settled();
  expect(revoked).toBe(true);
  expect(replies).toHaveLength(1);
  expect(submissions).toEqual([]);
});

test("альбом сверх лимита не отправляется частично", async () => {
  for (let i = 0; i < 12; i++)
    inbox.handle(update(String(i), i === 0 ? "Сравни" : "", "all"), target);
  await inbox.settled();
  expect(replies).toHaveLength(1);
  expect(replies[0]).toContain("10");
  expect(downloads).toEqual([]);
});

async function saving(name: string, decision: "approve" | "reject", before?: () => void) {
  const workspace = new Workspace(root);
  const policy = new TelegramPolicy(workspace, app.state, true);
  const tool = saveAttachmentTool(
    app.state,
    session.id,
    submissions[0]?.ids ?? [],
    target.scope,
    policy,
    target.allowed,
  );
  const provider = new FakeProvider([
    FakeProvider.call("save_attachment", { index: 1, file_path: name }),
    FakeProvider.text("Конец"),
  ]);
  const agent = new Agent({
    telegram: true,
    workspace,
    policy,
    provider,
    model: "fake",
    system: "test",
    tools: [tool],
  });
  const prompts: string[] = [];
  for await (const event of agent.run(session, { text: "Сохрани оригинал" })) {
    if (event.event !== "approval_needed") continue;
    for (const request of event.value.action_requests) {
      expect(request.name).toBe("save_attachment");
      expect(request.suggested_rule).toBe("");
      prompts.push(request.description);
      before?.();
      session.decide(request.call_id, { type: decision });
    }
  }
  return prompts;
}

test("save_attachment создаёт новый файл с исходными байтами только после решения владельца", async () => {
  inbox.handle(update("source", "Сохрани в проект"), target);
  await inbox.settled();
  const dest = join(root, "Копия.txt");
  expect(existsSync(dest)).toBe(false);
  const prompts = await saving("Копия.txt", "reject");
  expect(prompts[0]).toContain("source.txt");
  expect(prompts[0]).toContain("Копия.txt");
  expect(existsSync(dest)).toBe(false);
  await saving("Копия.txt", "approve", () => expect(existsSync(dest)).toBe(false));
  expect(readFileSync(dest)).toEqual(data);
  writeFileSync(dest, "не заменять");
  await saving("Копия.txt", "approve");
  expect(readFileSync(dest, "utf8")).toBe("не заменять");
});

test("сохранение повторно проверяет версию доступа, правила и путь после согласия", async () => {
  inbox.handle(update("source", "Сохрани"), target);
  await inbox.settled();
  await saving("a.txt", "approve", () => {
    allowed = false;
  });
  allowed = true;
  expect(existsSync(join(root, "a.txt"))).toBe(false);
  await saving("b.txt", "approve", () => {
    mkdirSync(join(root, ".luna"));
    writeFileSync(join(root, ".luna", "permissions.toml"), 'deny = ["write_file:b.txt"]');
  });
  expect(existsSync(join(root, "b.txt"))).toBe(false);
  const folder = join(root, "folder");
  mkdirSync(folder);
  if (process.platform !== "win32") {
    symlinkSync(tmp, join(root, "link"), "dir");
    await saving("link/c.txt", "approve");
    expect(existsSync(join(tmp, "c.txt"))).toBe(false);
  }
  await saving("../d.txt", "approve");
  expect(existsSync(join(tmp, "d.txt"))).toBe(false);
  target.scope.access = "read";
  await saving("folder/read.txt", "approve");
  expect(existsSync(join(folder, "read.txt"))).toBe(false);
  target.scope.access = "edit";
  target.scope.history = false;
  await saving("folder/history.txt", "approve");
  expect(existsSync(join(folder, "history.txt"))).toBe(false);
});

test("восстановление удаляет только бесхозную загрузку, сохраняя очередь Telegram", async () => {
  inbox.handle(update("held", "В очередь"), target);
  await inbox.settled();
  inbox.handle(update("orphan", "Сбой до постановки"), target);
  await inbox.settled();
  const { materials, log } = app.state;
  const jobs = log.channels();
  const held = submissions[0];
  if (!held) throw Error("Missing job");
  expect(submissions).toHaveLength(2);
  jobs.enqueue(binding, "held", session.id, Date.now(), "В очередь", "v1", 5, held.ids);
  materials.recover(() => jobs.pendingMaterialIds());
  expect(materials.list(session.id).draft.map((item) => item.id)).toEqual(held.ids);
  expect(materials.list(session.id, "composer").draft).toEqual([]);
});

test("активную загрузку можно остановить только в её чате и теме", async () => {
  const started = Promise.withResolvers<void>();
  inbox = new Inbox(app.state, {
    verifiedBinding: () => binding,
    download: async (_binding, _file, _max, signal) => {
      started.resolve();
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      return data;
    },
  });
  inbox.handle(update("blocking", "Вопрос"), target);
  await started.promise;
  expect(inbox.stop(binding, session.id, 6)).toBe(false);
  expect(inbox.handle(prompt("next", "Ещё вопрос"), target)).toBe(true);
  expect(replies.at(-1)).toContain("обрабатываю вложения");
  expect(inbox.stop(binding, session.id, 5)).toBe(true);
  await inbox.settled();
  expect(submissions).toEqual([]);
  expect(app.state.materials.list(session.id).draft).toEqual([]);
});
