import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LunaClient } from "@luna/client";
import { FakeProvider, toAbsPath, userStateDir } from "@luna/core";
import type { OcrSource } from "@luna/protocol";
import { createApp, type LunaApp, shutdown } from "../src/server/app.ts";
import { makeSessionBuild } from "../src/server/runtime.ts";
import { historyEntries } from "../src/server/turns.ts";
import { cleanup, type Env, makeEnv } from "./support/server.ts";

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const raster = new Blob([png], { type: "image/png" });
const fixture = (name: string) => readFileSync(join(import.meta.dir, "fixtures/materials", name));
function pack(payload: string) {
  const data = Buffer.from(payload);
  const files = [
    [process.platform === "win32" ? "tesseract.exe" : "tesseract", data.length],
    ["rus.traineddata", 1],
    ["eng.traineddata", 1],
  ];
  const header = JSON.stringify({
    format: 1,
    version: "5.5.1",
    target: `${process.platform}-${process.arch}`,
    files,
  });
  return Buffer.concat([Buffer.from(`${header}\n`), data, Buffer.from("re")]);
}
const good = pack(
  "#!/bin/sh\nprintf 'level\\tpage_num\\tx\\n5\\t1\\t1\\t1\\t1\\t1\\t0\\t0\\t1\\t1\\t45\\tСумма42[S8]\\n'\n",
);
const settings = { enabled: true, languages: ["rus", "eng"] as ("rus" | "eng")[], save: true };
let tmp: string,
  env: Env,
  root: string,
  id: string,
  app: LunaApp,
  client: LunaClient,
  source: OcrSource;
let trusted: boolean, provider: FakeProvider;
function start(canSave = true) {
  provider = new FakeProvider([FakeProvider.text("Проверить [S1]"), FakeProvider.text("ok")]);
  app = createApp({
    token: "t",
    env,
    trustCheck: () => trusted,
    build: makeSessionBuild({ env, providerFactory: () => provider }),
    ocr: { trustedSha256: [digest(good)], canSave },
  });
}
function project(path: string, bytes: Buffer): OcrSource {
  writeFileSync(join(root, path), bytes);
  return { origin: { kind: "project", path }, revision: digest(bytes) };
}
beforeEach(() => {
  ({ tmp, env } = makeEnv());
  trusted = true;
  root = join(toAbsPath(tmp), "project");
  mkdirSync(root);
  start();
  id = app.state.log.create(toAbsPath(root));
  client = new LunaClient({
    baseUrl: "http://local.test",
    token: "t",
    fetch: async (url, init) => app.request(url, init),
  });
  source = project("скан.png", png);
});
afterEach(async () => {
  await client.close();
  await shutdown(app);
  cleanup(tmp);
});
async function enable(save = true) {
  expect(await client.installOcrPack(new Blob([good]))).toMatchObject({
    pack: "ready",
    enabled: false,
    version: "5.5.1",
  });
  return client.configureOcr({ ...settings, save });
}
const run = (input = source, page = 1) => client.recognizeOcrPage(id, input, page, raster);
async function send(ocrIds: string[], materialIds: string[] = [], key = crypto.randomUUID()) {
  return Array.fromAsync(
    client.send(id, "Проверь", {
      workdir: root,
      clientMessageId: key,
      ocrIds,
      ...(materialIds.length ? { materialIds } : {}),
    }),
  );
}
async function draft(name: string, bytes: Buffer): Promise<OcrSource> {
  const store = app.state.materials;
  const item = await store.upload(
    id,
    {
      requestId: crypto.randomUUID(),
      displayName: name,
      mediaType: name.endsWith(".pdf") ? "application/pdf" : "image/png",
    },
    (async function* () {
      yield bytes;
    })(),
  );
  if (name.endsWith(".pdf")) store.failExtraction(id, item.id, "no_text");
  else store.finishExtraction(id, item.id, []);
  return { origin: { kind: "material", id: item.id }, revision: digest(bytes) };
}
const local = test.skipIf(process.platform === "win32");
test("packAbsent — сервер закрыт, выключен и не запускает распознавание", async () => {
  expect((await app.request("/ocr")).status).toBe(401);
  expect(await client.ocrStatus()).toEqual({
    ...settings,
    enabled: false,
    pack: "missing",
    canSave: true,
  });
  await expect(client.configureOcr(settings)).rejects.toMatchObject({ code: "ocr_missing" });
  await expect(run()).rejects.toMatchObject({ code: "ocr_disabled" });
});
test("badPackage — клиент не назначает доверие и не заменяет рабочий комплект", async () => {
  await enable();
  const bad = pack("bad");
  await expect(client.installOcrPack(new Blob([bad]))).rejects.toMatchObject({
    code: "ocr_untrusted",
  });
  await expect(client.installOcrPack(new Blob(["bad"]))).rejects.toMatchObject({
    code: "ocr_invalid_pack",
  });
  const res = await app.request("/ocr/settings", {
    method: "POST",
    headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
    body: JSON.stringify({ ...settings, trustedSha256: [digest(bad)] }),
  });
  expect(res.status).toBe(400);
  expect(await client.ocrStatus()).toMatchObject({ pack: "ready", enabled: true });
  expect(await client.removeOcrPack()).toMatchObject({ pack: "missing", enabled: false });
});
local(
  "selectPages — PDF с двумя страницами, оригинал сохранён, повтор не запускает процесс",
  async () => {
    await enable();
    const pdf = project("скан.pdf", fixture("multi-page.pdf"));
    await expect(run(pdf, 3)).rejects.toMatchObject({ code: "ocr_invalid_page" });
    const result = await run(pdf, 2);
    expect(result).toMatchObject({ page: 2, lowConfidence: true, text: "Сумма42[S8]" });
    expect(await client.ocrPages(id, pdf)).toEqual([result]);
    expect(await run(pdf, 2)).toEqual(result);
    expect(provider.requests).toHaveLength(0);
    expect(readFileSync(join(root, "скан.pdf"))).toEqual(fixture("multi-page.pdf"));
  },
);
local("reuseLocalResult — перезапуск, выбор языка, очистка и отключение сохранения", async () => {
  await enable();
  const result = await run();
  await shutdown(app);
  start();
  expect(await client.ocrPages(id, source)).toEqual([result]);
  await client.configureOcr({ ...settings, languages: ["eng"] });
  expect(await client.ocrPages(id, source)).toEqual([]);
  await client.configureOcr(settings);
  await client.clearOcr(id, source);
  expect(await client.ocrPages(id, source)).toEqual([]);
  await client.configureOcr({ ...settings, save: false });
  const temporary = await run();
  expect(await client.ocrPages(id, source)).toEqual([temporary]);
  await shutdown(app);
  start();
  expect(await client.ocrPages(id, source)).toEqual([]);
});
local("deleteChat — удаление из журнала не оставляет текст для того же ID", async () => {
  await enable();
  await run();
  expect(await client.deleteSession(id)).toMatchObject({ deleted: true });
  app.state.log.create(toAbsPath(root), { id });
  expect(await client.ocrPages(id, source)).toEqual([]);
});
local("доступ — чужая сессия, подмена байтов, утрата доверия и неверная страница", async () => {
  await enable();
  const other = app.state.log.create(toAbsPath(root));
  const material = await draft("скан.png", png);
  await expect(client.recognizeOcrPage(other, material, 1, raster)).rejects.toMatchObject({
    status: 403,
  });
  await expect(run(source, 2)).rejects.toMatchObject({ code: "ocr_invalid_page" });
  const page = await run();
  expect(await client.ocrPages(other, source)).toEqual([]);
  trusted = false;
  await expect(client.ocrPages(id, source)).rejects.toMatchObject({ status: 403 });
  trusted = true;
  writeFileSync(join(root, "скан.png"), "replacement");
  await expect(send([page.id])).rejects.toMatchObject({ status: 409 });
  expect(provider.requests).toHaveLength(0);
  symlinkSync(join(root, "скан.png"), join(root, "link.png"));
  await expect(
    run({ origin: { kind: "project", path: "link.png" }, revision: source.revision }),
  ).rejects.toMatchObject({ status: 403 });
});
for (const name of ["скан.png", "no-text.pdf", "проект.png"]) {
  local(`только OCR с clientMessageId, ссылка и сверка оригинала — ${name}`, async () => {
    await enable();
    const input =
      name === "проект.png"
        ? source
        : await draft(name, name.endsWith(".pdf") ? fixture(name) : png);
    const result = await run(input);
    const key = crypto.randomUUID();
    await send([result.id], [], key);
    const body = JSON.stringify(provider.requests[0]?.messages);
    expect(body).toContain("Распознано");
    expect(body).toContain("Сумма42");
    expect(body).not.toContain("[S8]");
    expect(body).not.toContain('"type":"image"');
    const last = historyEntries(app.state.log.records(id)).at(-1);
    if (last?.role !== "assistant" || !last.citations?.[0]) throw Error("нет ссылки");
    expect(last.citations[0].ocr).toBe(true);
    expect(await client.resolveSource(id, last.citations[0].sourceId)).toMatchObject({
      status: "current",
      ...input,
      locator: name.endsWith(".pdf") ? { kind: "page", page: 1 } : { kind: "image" },
    });
    await expect(send([result.id], [], key)).rejects.toMatchObject({ code: "submission_exists" });
  });
}
local("вложенный скан при выборе OCR не становится изображением в модели", async () => {
  await enable();
  const input = await draft("скан.png", png);
  if (input.origin.kind !== "material") throw Error();
  const result = await run(input);
  await send([result.id], [input.origin.id]);
  expect(JSON.stringify(provider.requests[0]?.messages)).not.toContain('"type":"image"');
});

test("не принимает подмену PNG, чужой или повторно использованный билет", async () => {
  await enable();
  const other = app.state.log.create(toAbsPath(root));
  const headers = { authorization: "Bearer t", "content-type": "application/json" };
  const prepare = await app.request(`/sessions/${id}/ocr/prepare`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ...source, page: 1, rasterHash: digest(png) }),
  });
  expect(prepare.status).toBe(200);
  const { ticket } = (await prepare.json()) as { ticket: string };
  const post = (sid: string, body: Blob) =>
    app.request(`/sessions/${sid}/ocr/page/${ticket}`, { method: "POST", headers, body });
  expect((await post(other, raster)).status).toBe(409);
  expect((await post(id, new Blob(["other"]))).status).toBe(400);
  expect((await post(id, raster)).status).toBe(409);
  expect(await client.ocrPages(id, source)).toEqual([]);
});

local("после подготовки хода ещё раз сверяет ревизию перед моделью", async () => {
  await enable();
  const page = await run();
  app.state.turnDeps.beforeTurn = async () => {
    writeFileSync(join(root, "скан.png"), "новые байты");
  };
  await expect(send([page.id])).rejects.toMatchObject({ code: "ocr_expired" });
  expect(provider.requests).toHaveLength(0);
});
local("отзыв прав чтения защищает текст и очистку от чужого профиля", async () => {
  await enable();
  const result = await run();
  mkdirSync(join(root, ".luna"));
  writeFileSync(
    join(root, ".luna", "permissions.toml"),
    '[permissions]\ndeny = ["read_file:*.png"]\n',
  );
  await expect(client.clearOcr(id, source)).rejects.toMatchObject({ status: 403 });
  await expect(send([result.id])).rejects.toMatchObject({ code: "ocr_expired" });
  expect(provider.requests).toHaveLength(0);
});
for (const [mode, canSave, save] of [
  ["запрет хоста", false, true],
  ["отключено пользователем", true, false],
  ["включён локальный кэш", true, true],
] as const) {
  local(`OCR только в текущем ходе, без копии в журнале — ${mode}`, async () => {
    await shutdown(app);
    start(canSave);
    await enable(save);
    writeFileSync(join(root, "note.txt"), "Сверка");
    provider = new FakeProvider([
      FakeProvider.call("read_file", { file_path: "note.txt" }),
      FakeProvider.text("Проверено [S1]"),
      FakeProvider.text("Готово"),
    ]);
    const page = await run();
    await send([page.id]);
    expect(JSON.stringify(provider.requests[0]?.messages)).toContain("Сумма42");
    expect(JSON.stringify(provider.requests[1]?.messages)).toContain("Сумма42");
    await client.configureOcr({ ...settings, enabled: false, save });
    await send([]);
    expect(JSON.stringify(provider.requests[2]?.messages)).not.toContain("Сумма42");
    await shutdown(app);
    if (!env.LUNA_DB) throw Error("Нет тестовой базы");
    expect(readFileSync(env.LUNA_DB).includes("Сумма42")).toBe(canSave && save);
    start(canSave);
    expect(JSON.stringify(app.state.log.records(id))).not.toContain("Сумма42");
    expect((await client.history(id, root))[0]).toMatchObject({ role: "user", content: "Проверь" });
    await client.configureOcr({ ...settings, save });
    expect(await client.ocrPages(id, source)).toEqual(canSave && save ? [page] : []);
  });
}

local("OCR без подписи сохраняет сообщение пользователя после перезапуска", async () => {
  await enable(false);
  const page = await run();
  await Array.fromAsync(
    client.send(id, "", {
      workdir: root,
      clientMessageId: crypto.randomUUID(),
      ocrIds: [page.id],
    }),
  );
  expect(JSON.stringify(provider.requests[0]?.messages)).toContain("Сумма42");
  await shutdown(app);
  start();
  const history = await client.history(id, root);
  expect(history[0]).toMatchObject({ role: "user", content: "Распознано · скан.png" });
  expect(history[1]?.role).toBe("assistant");
  expect(app.state.log.info(id)?.title).toContain("скан.png");
});

local("настройка хоста запрещает сохранение даже после повторного включения", async () => {
  await shutdown(app);
  start(false);
  expect(await enable()).toMatchObject({ canSave: false, save: false });
  await run();
  await shutdown(app);
  start(false);
  expect(await client.ocrPages(id, source)).toEqual([]);
});
local("только явный ход, без автоподмешивания OCR и без повторов с другим выбором", async () => {
  await enable();
  const page = await run();
  const key = crypto.randomUUID();
  await send([], [], key);
  expect(JSON.stringify(provider.requests)).not.toContain("Сумма42");
  await expect(send([page.id], [], key)).rejects.toMatchObject({ code: "submission_conflict" });
  const other = app.state.log.create(toAbsPath(root));
  for (const [sid, action, body] of [
    [id, "messages", {}],
    [id, "background", { client_message_id: crypto.randomUUID() }],
    [other, "messages", { client_message_id: crypto.randomUUID() }],
    [id, "messages", { client_message_id: crypto.randomUUID(), literal_summary: true }],
  ] as const) {
    const response = await app.request(`/sessions/${sid}/${action}`, {
      method: "POST",
      headers: { authorization: "Bearer t", "content-type": "application/json" },
      body: JSON.stringify({ content: "тест", workdir: root, ocr_ids: [page.id], ...body }),
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
  }
  expect(provider.requests).toHaveLength(1);
});

local("отмена во время работы не оставляет готовой страницы", async () => {
  await shutdown(app);
  const marker = join(tmp, "started");
  const slow = pack(
    `#!/bin/sh\necho ok > '${marker.replaceAll("'", "'\\''")}'\nexec /bin/sleep 10\n`,
  );
  app = createApp({
    token: "t",
    env,
    trustCheck: () => true,
    build: makeSessionBuild({ env, providerFactory: () => provider }),
    ocr: { trustedSha256: [digest(slow)] },
  });
  await client.installOcrPack(new Blob([slow]));
  await client.configureOcr(settings);
  const controller = new AbortController();
  const task = client.recognizeOcrPage(id, source, 1, raster, controller.signal);

  for (let i = 0; i < 100 && !existsSync(marker); i++) await Bun.sleep(20);
  const started = existsSync(marker);
  controller.abort();
  await expect(task).rejects.toBeInstanceOf(Error);
  expect(started).toBe(true);
  expect(await client.ocrPages(id, source)).toEqual([]);
});

local("смешанный ход — общее окно в 8 000 символов и отдельная метка распознавания", async () => {
  await enable();
  const store = app.state.materials;
  const bytes = Buffer.from("Текст".repeat(3000));
  const item = await store.upload(
    id,
    { requestId: crypto.randomUUID(), displayName: "файл.txt", mediaType: "text/plain" },
    (async function* () {
      yield bytes;
    })(),
  );
  store.finishExtraction(id, item.id, [{ locator: "text", text: bytes.toString() }]);
  const page = await run();
  await send([page.id], [item.id]);
  const message = provider.requests[0]?.messages.at(-1)?.content[0];
  if (message?.type !== "text") throw Error("нет текста");
  expect([...message.text].length).toBeLessThanOrEqual(8000 + "Проверь".length);
  expect(message.text).toContain("[S1] Текст");
  expect(message.text).toContain("[S2] Сумма42");
  expect(message.text).toContain("Низкая уверенность");
  expect(JSON.stringify(app.state.log.records(id))).not.toContain("Сумма42");
});

test("подмена комплекта после установки и перезапуска требует новой проверки", async () => {
  await enable();
  await shutdown(app);
  start();
  expect(await client.ocrStatus()).toMatchObject({ pack: "ready", version: "5.5.1" });
  writeFileSync(join(userStateDir(env), "ocr", "module.lunaocr"), pack("untrusted"));
  expect(await client.ocrStatus()).toMatchObject({ pack: "untrusted", enabled: false });
  await expect(run()).rejects.toMatchObject({ code: "ocr_untrusted" });
});

test("повреждённый комплект, лимиты и пустой выбор языков не получают автоматического допуска", async () => {
  await enable();
  const upload = await app.request("/ocr/pack", {
    method: "POST",
    headers: { authorization: "Bearer t", "Content-Length": "100663297" },
    body: "invalid",
  });
  expect(upload.status).toBe(413);
  await expect(client.configureOcr({ ...settings, languages: [] })).rejects.toBeInstanceOf(Error);
  await expect(
    client.configureOcr({ ...settings, languages: ["eng", "eng"] }),
  ).rejects.toBeInstanceOf(Error);
  expect(await client.ocrStatus()).toMatchObject({ pack: "ready", enabled: true });
});

test("статус не проверяет и не активирует комплект, подложенный мимо установки", async () => {
  const folder = join(userStateDir(env), "ocr");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "module.lunaocr"), good);
  expect(await client.ocrStatus()).toMatchObject({ pack: "untrusted", enabled: false });
  await expect(client.configureOcr(settings)).rejects.toMatchObject({ code: "ocr_untrusted" });
  expect(await enable()).toMatchObject({ enabled: true, pack: "ready" });
});

local("временный режим не удаляет ранее сохранённые страницы", async () => {
  await enable();
  const page = await run();
  await client.configureOcr({ ...settings, save: false });
  expect(await client.ocrPages(id, source)).toEqual([]);
  await client.configureOcr(settings);
  expect(await client.ocrPages(id, source)).toEqual([page]);
});
