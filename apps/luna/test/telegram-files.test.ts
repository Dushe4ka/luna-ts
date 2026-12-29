import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  appendFileSync,
  linkSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  FakeProvider,
  Policy,
  RateGate,
  Rules,
  type ScriptItem,
  Session,
  toAbsPath,
  userConfigDir,
  Workspace,
} from "@luna/core";
import { strToU8, unzipSync, zipSync } from "fflate";
import { type ChatScope, remoteAgent } from "../src/channels/agent.ts";
import { streamScanner } from "../src/channels/attachment.ts";
import {
  approveTelegramFile,
  canOfferFile,
  filterTelegramText,
  offeredFile,
  projectTools,
  SEND_LIMIT,
  type SendFile,
  safeReply,
  type TelegramFile,
  TelegramPolicy,
} from "../src/channels/files.ts";
import { TELEGRAM_DOCUMENT_LIMIT } from "../src/channels/telegram-limits.ts";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

const path = "Отчёты/Продажи.csv";
const MiB = 1024 * 1024;
const data = "Дата,Сумма\r\n2026-12-26,840\r\n";
const sample = (name: string) => readFileSync(join(import.meta.dir, "fixtures/materials", name));
const call = (file_path = path, id = "send") => FakeProvider.call("send_file", { file_path }, id);
const read = () => FakeProvider.call("read_file", { file_path: path });
let app: LunaApp;
let session: Session;
let tmp: string;
let root: string;
let trusted: boolean;
let allowed: boolean;
let sent: TelegramFile[];
let offers: [string, string][];

beforeEach(() => {
  const fixture = makeEnv("telegram-files-");
  tmp = fixture.tmp;
  trusted = allowed = true;
  sent = [];
  offers = [];
  mkdirSync(join(tmp, "project", "Отчёты"), { recursive: true });
  root = toAbsPath(join(tmp, "project"));
  mkdirSync(join(root, ".luna"));
  writeFileSync(join(root, path), data);
  app = makeApp(fixture.env, { trustCheck: (dir) => trusted && dir === root });
  session = Session.create(app.state.log, toAbsPath(root));
});

afterEach(async () => {
  await shutdown(app);
  cleanup(tmp);
});

const send: SendFile = async (file, canSend, signal) => {
  if (signal.aborted || !canSend()) return false;
  sent.push(file);
  return true;
};
const rules = (text: string) => writeFileSync(join(root, ".luna", "permissions.toml"), text);

function writeCsv(mebibytes: number) {
  const block = Buffer.alloc(MiB).fill("2026-12-26,Товар,1830,850\r\n");
  const target = join(root, path);
  writeFileSync(target, block);
  for (let i = 1; i < mebibytes; i++) appendFileSync(target, block);
  return block;
}

function reviewFile(budget: { requests: number }, owner = session, file_path = path) {
  const workspace = new Workspace(root);
  const policy = new TelegramPolicy(workspace, app.state, true);
  const tools = projectTools(workspace, false, () => allowed, policy, send, undefined, budget);
  const tool = tools.find((t) => t.name === "send_file");
  if (!tool?.reviewOperation) throw Error("Нет проверки send_file");
  const review = tool.reviewOperation;
  return async (signal?: AbortSignal) => review(owner, { file_path }, signal);
}

async function run(
  script: ScriptItem[],
  options: {
    scope?: Partial<ChatScope>;
    scheduled?: boolean;
    decide?: (id: string) => void | Promise<void>;
    transport?: SendFile;
    signal?: AbortSignal;
  } = {},
) {
  const provider = new FakeProvider([
    ...script,
    FakeProvider.text("В ответе упомянут Продажи.csv"),
  ]);
  const agent = remoteAgent(
    app.state,
    session,
    root,
    { binding: "phone", version: "1", project: root, access: "read", ...options.scope },
    () => allowed,
    !!options.scheduled,
    new RateGate(null),
    { provider, model: "fake" },
    options.transport ?? send,
    (file, revision) => offers.push([file, revision]),
  );
  const prompts: string[] = [];
  for await (const event of agent.run(session, { text: "Продажи.csv" }, options.signal)) {
    if (event.event === "approval_needed") {
      for (const request of event.value.action_requests) {
        expect(request.name).toBe("send_file");
        expect(request.suggested_rule).toBe("");
        prompts.push(request.description);
        if (options.decide) await options.decide(request.call_id);
        else approveTelegramFile(session, request.call_id);
      }
    }
  }
  // При отключении канала обёртка останавливает следующий шаг до обращения к модели.
  expect(provider.requests).toHaveLength(
    script.length + Number(allowed && !options.signal?.aborted),
  );
  return { prompts, provider, tools: provider.requests[0]?.tools.map((t) => t.name) };
}

test("фильтр проверяет весь текст документа, лимит длины применяется только к ответу", () => {
  const long = "Продажи.csv\n".repeat(500);
  expect(filterTelegramText(long)).toBe(long);
  expect(safeReply(long)).toBe(
    `${long.slice(0, 3330)}…\nПолный ответ смотрите в Luna на устройстве.`,
  );
  expect(filterTelegramText(`${long}/home/demo/report.txt`)).toBe(`${long}[локальный путь]`);
  const secret = `${long}password=example`;
  expect(filterTelegramText(secret)).toContain("Ответ может содержать секреты");
  expect(safeReply(secret)).toBe(filterTelegramText(secret));
});

test("только чтение и allow всё равно требуют отдельную кнопку для каждого вложения", async () => {
  rules('allow = ["send_file:*"]');
  const { prompts, provider, tools } = await run([call(), call(path, "again")], {
    decide(id) {
      expect(sent).toHaveLength(id === "send" ? 0 : 1);
      approveTelegramFile(session, id);
      expect(() => approveTelegramFile(session, id)).toThrow();
    },
  });
  expect(tools).toContain("send_file");
  expect(tools).not.toContain("edit_file");
  expect(prompts).toHaveLength(2);
  expect(prompts[0]).toContain(path);
  expect(prompts[0]).toContain(`${Buffer.byteLength(data)} байт`);
  expect(prompts[0]).not.toContain(root);
  expect(sent).toEqual(Array(2).fill({ name: "Продажи.csv", bytes: Buffer.from(data) }));
  expect(JSON.stringify(provider.requests)).not.toContain("2026-12-26,840");
  expect(JSON.stringify(session.records())).not.toContain("2026-12-26,840");
});

test("без транспорта нет send_file, full с allow не отменяет запрос", () => {
  const workspace = new Workspace(root);
  const policy = new Policy({
    workspace,
    access: "full",
    rules: new Rules({ allow: ["send_file:*"] }),
  });
  expect(projectTools(workspace, true, () => true, policy).map((t) => t.name)).not.toContain(
    "send_file",
  );
  const tool = projectTools(workspace, true, () => true, policy, send).find(
    (t) => t.name === "send_file",
  );
  if (!tool) throw Error("Нет send_file");
  expect(policy.check(tool, { file_path: path }).action).toBe("ask");
});

test("решение Desktop, отказ, правка аргумента и отзыв доступа не отправляют файл", async () => {
  for (const decide of [
    (id: string) => session.decide(id, { type: "approve" }),
    (id: string) => session.decide(id, { type: "reject" }),
    (id: string) => session.decide(id, { type: "edit", args: { file_path: path } }),
    (id: string) => {
      approveTelegramFile(session, id);
      trusted = false;
    },
    (id: string) => {
      approveTelegramFile(session, id);
      allowed = false;
    },
  ]) {
    allowed = trusted = true;
    expect((await run([call()], { decide })).prompts).toHaveLength(1);
    expect(sent).toEqual([]);
  }
});

test("после запроса сверяются байты и заново читаются права проекта", async () => {
  for (const change of [
    () => writeFileSync(join(root, path), data.replace("840", "845")),
    () => rules('deny = ["send_file:Отчёты/*"]'),
    () => rules('deny = ["read_file:*"]'),
    () => rules("некорректный TOML"),
  ]) {
    rules("");
    writeFileSync(join(root, path), data);
    const { prompts } = await run([call()], {
      decide(id) {
        change();
        approveTelegramFile(session, id);
      },
    });
    expect(prompts).toHaveLength(1);
    expect(sent).toEqual([]);
  }
});

test("после ожидания очереди отзыв разрешений блокирует и send_file, и выдачу по кнопке", async () => {
  await run([read()]);
  const offer = offers[0];
  if (!offer) throw Error("Нет предложения");
  for (const revoke of [
    () => rules('deny = ["send_file:Отчёты/*"]'),
    () => rules('ask = ["read_file:*"]'),
    () => rules('deny = ["fs:Отчёты/*"]'),
    () => rules("некорректный TOML"),
    () => {
      trusted = false;
    },
  ]) {
    trusted = true;
    rules('allow = ["send_file:*"]');
    expect(offeredFile(app.state, root, ...offer)).not.toBeNull();
    const checks: boolean[] = [];
    await run([call()], {
      async transport(file, canSend, signal) {
        checks.push(canSend(), canOfferFile(app.state, root, path));
        await Promise.resolve();
        revoke();
        checks.push(canSend(), canOfferFile(app.state, root, path));
        return send(file, canSend, signal);
      },
    });
    expect(checks).toEqual([true, true, false, false]);
    expect(sent).toEqual([]);
  }
});

test("отмена запроса доходит до транспорта и запрещает отправку снимка", async () => {
  const controller = new AbortController();
  const checks: boolean[] = [];
  await run([call()], {
    signal: controller.signal,
    async transport(file, canSend, signal) {
      checks.push(signal.aborted, canSend());
      controller.abort();
      checks.push(signal.aborted, canSend());
      return send(file, canSend, signal);
    },
  });
  expect(checks).toEqual([false, true, true, false]);
  expect(sent).toEqual([]);
});

test("проверка в очереди учитывает отзыв доступа канала и сохраняет одобренный снимок", async () => {
  const checks: boolean[] = [];
  for (const connected of [false, true]) {
    allowed = true;
    writeFileSync(join(root, path), data);
    await run([call()], {
      async transport(file, canSend, signal) {
        await Promise.resolve();
        allowed = connected;
        writeFileSync(join(root, path), "Другие данные");
        checks.push(canSend());
        return send(file, canSend, signal);
      },
    });
  }
  expect(checks).toEqual([false, true]);
  expect(sent).toEqual([{ name: "Продажи.csv", bytes: Buffer.from(data) }]);
});

test("упоминание само ничего не отправляет, кнопка привязана к прочитанному файлу и текущим правам", async () => {
  await run([]);
  expect(offers).toEqual([]);
  await run([read()]);
  expect(sent).toEqual([]);
  expect(offers).toHaveLength(1);
  const offer = offers[0];
  if (!offer) throw Error("Нет предложения");
  expect(offer[0]).toBe(path);
  const click = () => offeredFile(app.state, root, ...offer);
  expect(click()).toEqual({ name: "Продажи.csv", bytes: Buffer.from(data) });
  writeFileSync(join(root, "копия.csv"), data);
  expect(offeredFile(app.state, root, "копия.csv", offer[1])).toBeNull();
  expect(offeredFile(app.state, root, path, "")).toBeNull();
  trusted = false;
  expect(click()).toBeNull();
  trusted = true;
  rules('deny = ["send_file:*"]');
  expect(click()).toBeNull();
  rules('deny = ["fs:Отчёты/*"]');
  expect(click()).toBeNull();
  rules("");
  const home = userConfigDir(app.state.env);
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "config.toml"), '[permissions]\ndeny=["read_file:*"]');
  expect(click()).toBeNull();
  writeFileSync(join(home, "config.toml"), "");
  expect(click()).not.toBeNull();
  writeFileSync(join(root, path), data.replace("840", "850"));
  expect(click()).toBeNull();
});

test("ask_user · изолированное задание по расписанию не может запросить уточнение", async () => {
  const { provider, tools } = await run([FakeProvider.call("ask_user", { question: "Месяц?" })], {
    scheduled: true,
  });
  expect(tools).not.toContain("ask_user");
  expect(provider.requests[0]?.system).not.toContain("ask_user");
  expect(provider.requests[1]?.messages.at(-1)?.content[0]).toMatchObject({ is_error: true });
});

test("отсутствие проекта, noFiles и расписание исключают вложения и предложения", async () => {
  for (const options of [
    { scope: { project: null } },
    { scope: { noFiles: true } },
    { scheduled: true },
  ]) {
    const { tools } = await run([read(), call()], options);
    expect(tools).not.toContain("send_file");
  }
  expect(sent).toEqual([]);
  expect(offers).toEqual([]);
});

test("ошибка чтения и запрет передачи не создают предложение", async () => {
  rules('deny = ["send_file:*"]');
  await run([read(), call()]);
  rules("");
  writeFileSync(join(root, path), "user,password\nsomeone,example");
  await run([read(), call()]);
  expect(sent).toEqual([]);
  expect(offers).toEqual([]);
});

test("ссылки, служебные пути, архивы и секреты не доходят до подтверждения", async () => {
  const outside = join(tmp, "outside.txt");
  writeFileSync(outside, "outside");
  linkSync(outside, join(root, "hard.txt"));
  symlinkSync(join(root, "Отчёты"), join(root, "linked"), "junction");
  if (process.platform !== "win32") symlinkSync(outside, join(root, "soft.txt"));
  const blocked = [
    "../outside.txt",
    outside,
    "linked/Продажи.csv",
    "hard.txt",
    "soft.txt",
    "Отчёты\\Продажи.csv",
    `./${path}`,
    ".luna/permissions.toml",
    `Отчёты/../${path}`,
  ];
  for (const [name, content] of Object.entries({
    "api_key.txt": "test",
    "credentials.csv": "test",
    ".hidden.txt": "test",
    "private.pem.txt": "test",
    "bad.json": '{"access_token":"test"}',
    "auth.log": "test",
    "binary.txt": "one\0two",
    "sample.csv": `${"A".repeat(32765)}password=test`,
    "table.csv": "1,-----BEGIN PRIVATE KEY-----",
    "numbers.txt": `00000:AA${"x".repeat(20)}`,
    "links.txt": "https://user:example@example.invalid/",
    "data.txt": "Authorization: Bearer example",
    "key.txt": "-----BEGIN PRIVATE KEY-----",
    "fake.xlsx": zipSync({ "other.txt": strToU8("test") }),
    "packed.zip": sample("known.xlsx"),
    "fake.pdf": sample("known.docx"),
    "fake.png": "plain",
    "unknown.txt": sample("known.pdf"),
    "locked.pdf": sample("password.pdf"),
  })) {
    writeFileSync(join(root, name), content);
    blocked.push(name);
  }
  for (let i = 0; i < blocked.length; i += 8) {
    const result = await run(blocked.slice(i, i + 8).map((p, j) => call(p, `file-${j}`)));
    expect(result.prompts).toEqual([]);
  }
  expect(sent).toEqual([]);
});

test("передаёт оригинальные байты PDF, XLSX, DOCX, PNG и JPEG", async () => {
  for (const name of ["known.xlsx", "known.docx", "known.pdf", "pixel.png", "pixel.jpeg"]) {
    const bytes = sample(name);
    writeFileSync(join(root, name), bytes);
    const result = await run([call(name)]);
    expect(result.prompts).toHaveLength(1);
    expect(sent.at(-1)).toEqual({ name, bytes });
  }
});

test("конец PNG проверяется и на границе повторно используемого буфера", () => {
  const image = sample("pixel.png");
  const block = Buffer.alloc(image.length - 3);
  for (const valid of [true, false]) {
    const scan = streamScanner("picture.png", image.length);
    if (!scan) throw Error("Нет проверки изображения");
    block.set(image.subarray(0, block.length));
    scan(block, false);
    block.fill(0);
    if (valid) block.set(image.subarray(-3));
    const finish = () => scan(block.subarray(0, 3), true);
    if (valid) expect(finish).not.toThrow();
    else expect(finish).toThrow();
  }
});

test("CSV больше лимита read_file проходит блоками, включая границу UTF-8", async () => {
  const bytes = Buffer.from(`${"x".repeat(32767)}я\n${data.repeat(12000)}`);
  writeFileSync(join(root, path), bytes);
  const { prompts } = await run([read(), call()]);
  expect(offers).toEqual([]);
  expect(prompts[0]).toContain(`${bytes.length} байт`);
  expect(sent[0]?.bytes).toEqual(bytes);
});

test("read_file по-прежнему ограничен 256 КиБ, send_file принимает больше 5 МиБ", async () => {
  writeFileSync(join(root, path), Buffer.alloc(256 * 1024, 65));
  await run([read()]);
  expect(offers).toHaveLength(1);
  appendFileSync(join(root, path), "x");
  await run([read()]);
  expect(offers).toHaveLength(1);
  writeCsv(5);
  appendFileSync(join(root, path), "\n");
  const { prompts } = await run([read(), call()]);
  expect(offers).toHaveLength(1);
  expect(prompts[0]).toContain("5242881 байт");
  expect(sent[0]?.bytes.length).toBe(5 * MiB + 1);
});

test("обычный CSV ровно 50 МиБ проходит без обрезки, ещё один байт запрещён до вопроса", async () => {
  expect(TELEGRAM_DOCUMENT_LIMIT).toBe(50 * MiB);
  const block = writeCsv(50);
  const { prompts } = await run([call()]);
  expect(prompts[0]).toContain("52428800 байт");
  const bytes = sent[0]?.bytes;
  if (!bytes) throw Error("Нет вложения");
  expect(bytes.length).toBe(TELEGRAM_DOCUMENT_LIMIT);
  for (let i = 0; i < bytes.length; i += MiB) expect(bytes.subarray(i, i + MiB)).toEqual(block);
  appendFileSync(join(root, path), "\n");
  const reason = "Файл превышает лимит Telegram в 50 МиБ";
  const oversized = await run([call(path, "oversized")]);
  expect(oversized.prompts).toEqual([]);
  expect(JSON.stringify(oversized.provider.requests[1]?.messages.at(-1))).toContain(reason);
  rules('deny = ["read_file:*"]');
  const denied = await run([call(path, "denied")]);
  expect(denied.prompts).toEqual([]);
  expect(JSON.stringify(denied.provider.requests[1]?.messages.at(-1))).not.toContain(reason);
  expect(sent).toHaveLength(1);
});

test("проверка охватывает хвост большого CSV и не пропускает подмену после вопроса", async () => {
  writeCsv(6);
  appendFileSync(join(root, path), "password=example");
  expect((await run([call()])).prompts).toEqual([]);
  writeCsv(6);
  const { prompts } = await run([call()], {
    decide(id) {
      appendFileSync(join(root, path), "password=example");
      approveTelegramFile(session, id);
    },
  });
  expect(prompts).toHaveLength(1);
  expect(sent).toEqual([]);
});

test("проверка большого CSV уступает управление, учитывает отмену и отзыв прав до вопроса", async () => {
  writeCsv(6);
  const budget = { requests: 0 };
  const review = reviewFile(budget);
  const controller = new AbortController();
  const pending = review(controller.signal);
  setImmediate(() => controller.abort());
  await expect(pending).rejects.toThrow();
  const revoked = review();
  setImmediate(() => rules('deny = ["send_file:*"]'));
  await expect(revoked).rejects.toThrow();
  expect(budget.requests).toBe(0);
  expect(sent).toEqual([]);
});

test("запросы вложений одного хода расходуют общую квоту", async () => {
  const budget = { requests: SEND_LIMIT - 1 };
  const review = reviewFile(budget);
  await review();
  expect(budget.requests).toBe(SEND_LIMIT);
  await expect(reviewFile(budget)()).rejects.toThrow("лимит");
  expect(budget.requests).toBe(SEND_LIMIT);
});

test("крупные вложения занимают очередь на время отправки и освобождают до подтверждения", async () => {
  writeCsv(6);
  writeFileSync(join(root, "small.txt"), data);
  const other = Session.create(app.state.log, toAbsPath(root));
  const budget = { requests: 0 };
  const large = reviewFile(budget, other);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const running = run([call()], {
    async decide(id) {
      await large();
      approveTelegramFile(session, id);
    },
    async transport() {
      started.resolve();
      await release.promise;
      throw Error("Сбой доставки");
    },
  });
  await Promise.race([
    started.promise,
    running.then(() => {
      throw Error("Нет отправки");
    }),
  ]);
  const next = large();
  try {
    const abort = new AbortController();
    const cancelled = large(abort.signal);
    abort.abort();
    await expect(cancelled).rejects.toThrow();
    await reviewFile(budget, other, "small.txt")();
    const finished = await Promise.race([
      next.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100)),
    ]);
    expect(finished).toBe(false);
    expect(budget.requests).toBe(2);
  } finally {
    release.resolve();
    await running;
  }
  await next;
  expect(budget.requests).toBe(3);
  expect(sent).toEqual([]);
});

test("DOCX больше 16 МиБ проходит при большом входе, при сильном сжатии действует предел 16 МиБ", async () => {
  const files = unzipSync(sample("known.docx"));
  const original = new TextDecoder().decode(files["word/document.xml"]);
  const paragraph = `<w:p><w:r><w:t>${"Sales 2026, 850. ".repeat(128)}</w:t></w:r></w:p>`;
  const size = paragraph.length * Math.ceil((16 * MiB) / paragraph.length);
  const end = original.indexOf("</w:body>");
  expect(end).toBeGreaterThan(0);
  files["word/document.xml"] = Buffer.concat([
    Buffer.from(original.slice(0, end)),
    Buffer.alloc(size).fill(paragraph),
    Buffer.from(original.slice(end)),
  ]);
  const name = "large.docx";
  const small = zipSync(files);
  expect(small.length).toBeLessThan(8 * MiB);
  writeFileSync(join(root, name), small);
  expect((await run([call(name)])).prompts).toEqual([]);
  const big = zipSync(files, { level: 0 });
  expect(big.length).toBeGreaterThan(16 * MiB);
  writeFileSync(join(root, name), big);
  expect((await run([call(name)])).prompts).toHaveLength(1);
  expect(sent).toHaveLength(1);
  expect(sent[0]?.bytes).toEqual(Buffer.from(big.buffer, big.byteOffset, big.byteLength));
});

test("новая жёсткая ссылка во время ожидания блокирует передачу", async () => {
  const { prompts } = await run([call()], {
    decide(id) {
      linkSync(join(root, path), join(tmp, "copy.csv"));
      approveTelegramFile(session, id);
    },
  });
  expect(prompts).toHaveLength(1);
  expect(sent).toEqual([]);
});

test("два вложения в одном ответе модели требуют независимых решений", async () => {
  writeFileSync(join(root, "other.txt"), "Другой документ");
  const first = call();
  const batch = { ...first, content: [...first.content, ...call("other.txt", "other").content] };
  const { prompts } = await run([batch], {
    decide(id) {
      if (id === "send") approveTelegramFile(session, id);
      else session.decide(id, { type: "approve" });
    },
  });
  expect(prompts).toHaveLength(2);
  expect(sent.map((file) => file.name)).toEqual(["Продажи.csv"]);
});

test("проверяет данные внутри Office и блокирует вложенные архивы", async () => {
  const original = unzipSync(sample("known.xlsx"));
  for (const [part, bytes] of [
    ["xl/sharedStrings.xml", strToU8("<t>password=example</t>")],
    ["xl/embeddings/archive.zip", sample("known.docx")],
    ["xl/media/image1.png", sample("known.docx")],
    ["xl/vbaProject.bin", strToU8("test")],
  ] as const) {
    writeFileSync(join(root, "report.xlsx"), zipSync({ ...original, [part]: bytes }));
    expect((await run([call("report.xlsx")])).prompts).toEqual([]);
  }
  expect(sent).toEqual([]);
});

test("три запроса за ход, ошибка доставки не выдаёт подробности модели", async () => {
  const { prompts } = await run(["a", "b", "c", "d"].map((id) => call(path, id)));
  expect(prompts).toHaveLength(3);
  expect(sent).toHaveLength(3);
  const { provider } = await run([call()], {
    transport: async () => {
      throw Error("internal transport detail");
    },
  });
  const messages = JSON.stringify(provider.requests[1]?.messages);
  expect(messages).not.toContain("internal transport detail");
  expect(messages).toContain("не подтверждена");
});
