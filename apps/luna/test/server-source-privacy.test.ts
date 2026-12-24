import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LunaClient } from "@luna/client";
import { FakeProvider, ProviderError, Session, toAbsPath } from "@luna/core";
import { userMessage } from "@luna/protocol";
import { ocrCacheKey } from "../src/materials/ocr/provider.ts";
import { createApp, type LunaApp, shutdown } from "../src/server/app.ts";
import { makeSessionBuild } from "../src/server/runtime.ts";
import { cleanup, makeEnv } from "./support/server.ts";

const image = { media_type: "image/png", data: "UFJJVkFURS1JTUFHRQ==" };
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
// Используем кэш страницы, чтобы проверить отправку без запуска движка на любой ОС.
const pack = `${JSON.stringify({
  format: 1,
  version: "5.5.1",
  target: `${process.platform}-${process.arch}`,
  files: [
    [process.platform === "win32" ? "tesseract.exe" : "tesseract", 1],
    ["rus.traineddata", 1],
    ["eng.traineddata", 1],
  ],
})}\nxre`;
let tmp: string,
  workdir: string,
  id: string,
  app: LunaApp,
  client: LunaClient,
  provider: FakeProvider;

beforeEach(() => {
  const fixture = makeEnv();
  tmp = fixture.tmp;
  workdir = join(toAbsPath(tmp), "project");
  mkdirSync(workdir);
  const env = fixture.env;
  provider = new FakeProvider([FakeProvider.text("Первый ответ"), FakeProvider.text("Готово")]);
  app = createApp({
    env,
    token: "t",
    trustCheck: () => true,
    build: makeSessionBuild({ env, providerFactory: () => provider }),
    ocr: { trustedSha256: [hash(pack)] },
  });
  client = new LunaClient({
    baseUrl: "http://local.test",
    token: "t",
    fetch: async (url, init) => app.request(url, init),
  });
  id = app.state.log.create(toAbsPath(workdir));
});
afterEach(async () => {
  await client.close();
  await shutdown(app);
  cleanup(tmp);
});

async function switchReviewer() {
  const { cards } = await client.profiles(id);
  const reviewer = cards.find((card) => card.record.ref.id === "reviewer");
  if (!reviewer) throw Error("Нет тестового ревьюера");
  const { record, reviewId } = reviewer;
  await client.applyProfile(id, { ref: record.ref, revision: record.revision, reviewId }, null);
  return reviewId;
}

async function sendOcr() {
  const settings = { enabled: true, languages: ["rus" as const], save: true };
  await client.installOcrPack(new Blob([pack]));
  await client.configureOcr(settings);
  writeFileSync(join(workdir, "scan.png"), "scan");
  const revision = hash("scan");
  const result = { id: crypto.randomUUID(), page: 1, text: "PRIVATE-OCR", lowConfidence: false };
  app.state.log.ocrStore().put(
    id,
    {
      origin: { kind: "project", path: "scan.png" },
      revision,
      result,
      key: ocrCacheKey(revision, 1, settings.languages, hash(pack)),
    },
    true,
  );
  await Array.fromAsync(
    client.send(id, "Проверь скан", {
      workdir,
      clientMessageId: crypto.randomUUID(),
      ocrIds: [result.id],
    }),
  );
  await client.configureOcr({ ...settings, enabled: false });
}

test("/btw после отключения OCR и смены профиля получает только видимый диалог", async () => {
  await sendOcr();
  expect(JSON.stringify(provider.requests[0]?.messages)).toContain("PRIVATE-OCR");
  const reviewer = await switchReviewer();
  await client.runCommand(id, "/btw Продолжить?", workdir, reviewer);
  expect(provider.requests).toHaveLength(2);
  const body = JSON.stringify(provider.requests[1]?.messages);
  expect(body).toContain("Проверь скан");
  expect(body).toContain("Первый ответ");
  expect(body).not.toContain("PRIVATE-OCR");
});

for (const side of [true, false]) {
  test(`images без client_message_id не повторяются после смены профиля — ${side ? "/btw" : "ход"}`, async () => {
    await Array.fromAsync(client.send(id, "Подпись", { workdir, images: [image] }));
    expect(JSON.stringify(provider.requests[0]?.messages)).toContain(image.data);
    const expectedProfile = await switchReviewer();
    if (side) await client.runCommand(id, "/btw Дальше?", workdir, expectedProfile);
    else await Array.fromAsync(client.send(id, "Дальше?", { workdir, expectedProfile }));
    expect(provider.requests).toHaveLength(2);
    const body = JSON.stringify(provider.requests[1]?.messages);
    expect(body).toContain("Подпись");
    expect(body).not.toContain(image.data);
  });
}

test("/compact после перезагрузки не передаёт суммаризатору последнюю страницу OCR", async () => {
  await sendOcr();
  expect(JSON.stringify(provider.requests[0]?.messages)).toContain("PRIVATE-OCR");
  await app.state.runtimes.drop(id);
  const runtime = await app.state.runtimes.get(id, workdir);
  const { agent } = await runtime.bundle();
  if (!agent.compactor) throw Error("Нет компактора");
  agent.compactor.keepTurns = 0;
  await client.runCommand(id, "/compact", workdir);
  expect(provider.requests).toHaveLength(2);
  const body = JSON.stringify(provider.requests[1]?.messages);
  expect(body).toContain("USER: Проверь скан");
  expect(body).not.toContain("PRIVATE-OCR");
});

test("/btw скрывает выдачу поиска, сохраняя пару вызова и результата", async () => {
  writeFileSync(join(workdir, "a.txt"), "needle PRIVATE-SEARCH");
  provider = new FakeProvider([
    FakeProvider.call("search_documents", { path: "a.txt", query: "needle" }, "search"),
    FakeProvider.text("Нашёл [S1]"),
    FakeProvider.text("Готово"),
  ]);
  await Array.fromAsync(client.send(id, "Найди", { workdir }));
  expect(JSON.stringify(provider.requests[1]?.messages)).toContain("PRIVATE-SEARCH");
  await client.runCommand(id, "/btw Дальше?", workdir);
  const body = JSON.stringify(provider.requests[2]?.messages);
  expect(body).toContain('"call_id":"search"');
  expect(body).not.toContain("PRIVATE-SEARCH");
});

test("незавершённый ход в старом журнале не даёт новому запросу доступ к вложениям", async () => {
  const session = Session.open(app.state.log, id);
  session.append("turn_started", { turn_id: "old" });
  session.append("user", {
    message: userMessage("Исходный вопрос"),
    model_message: userMessage("PRIVATE-OLD", [{ type: "image", ...image }]),
  });
  const { agent } = await (await app.state.runtimes.get(id, workdir)).bundle();
  const body = JSON.stringify(agent.request(session).messages);
  expect(body).toContain("Исходный вопрос");
  expect(body).not.toContain("PRIVATE-OLD");
  expect(body).not.toContain(image.data);
});

test("параллельный /btw не наследует изображения и выдержки активного хода", async () => {
  const runtime = await app.state.runtimes.get(id, workdir);
  const { agent } = await runtime.bundle();
  const flow = agent.run(runtime.session, {
    text: "Подпись PRIVATE-LIVE",
    images: [{ type: "image", ...image }],
    submission: {
      originalText: "Подпись",
      turnId: "live",
      materials: [],
      accept: () => {},
    },
  });
  for await (const event of flow) {
    if (event.event !== "text_delta") continue;
    await client.runCommand(id, "/btw Дальше?", workdir);
    break;
  }
  expect(provider.requests).toHaveLength(2);
  expect(JSON.stringify(provider.requests[0]?.messages)).toContain(image.data);
  const body = JSON.stringify(provider.requests[1]?.messages);
  expect(body).toContain("Подпись");
  expect(body).not.toContain("PRIVATE-LIVE");
  expect(body).not.toContain(image.data);
});

test("автокомпакция не отдаёт текущий источник другой модели даже при keepTurns = 0", async () => {
  const runtime = await app.state.runtimes.get(id, workdir);
  const { agent } = await runtime.bundle();
  if (!agent.compactor) throw Error("Нет компактора");
  const summarizer = new FakeProvider([FakeProvider.text("Сводка")]);
  agent.compactor.provider = summarizer;
  agent.compactor.keepTurns = 0;
  await Array.fromAsync(client.send(id, "Предыдущий вопрос", { workdir }));
  agent.compactor.threshold = 0;
  await sendOcr();
  expect(summarizer.requests).toHaveLength(1);
  const body = JSON.stringify(summarizer.requests[0]?.messages);
  expect(body).toContain("Предыдущий вопрос");
  expect(body).not.toContain("PRIVATE-OCR");
  expect(JSON.stringify(provider.requests[1]?.messages)).toContain("PRIVATE-OCR");
});

test("компакция старого журнала без sourceLinks не раскрывает результаты чтения", async () => {
  const runtime = await app.state.runtimes.get(id, workdir);
  const { agent } = await runtime.bundle();
  if (!agent.compactor) throw Error("Нет компактора");
  agent.compactor.keepTurns = 0;
  const { session } = runtime;
  session.append("turn_started", { turn_id: "old" });
  session.append("user", { message: userMessage("История") });
  session.append("assistant", { message: FakeProvider.call("read_file", {}, "old-read") });
  session.append("tool_results", {
    message: {
      role: "tool",
      content: [
        {
          type: "tool_result",
          name: "read_file",
          call_id: "old-read",
          content: [
            { type: "text", text: "PRIVATE-READ" },
            { type: "image", ...image },
          ],
        },
      ],
    },
  });
  session.append("turn_done", { turn_id: "old" });
  await client.runCommand(id, "/compact", workdir);
  const body = JSON.stringify(provider.requests[0]?.messages);
  expect(body).toContain("История");
  expect(body).not.toContain("PRIVATE-READ");
});

test("после переполнения текущий OCR остаётся в повторе, в сводку не попадает ни один источник", async () => {
  provider = new FakeProvider([
    [new ProviderError("context too long", "context_length")],
    FakeProvider.text("Сводка"),
    FakeProvider.text("Проверил"),
  ]);
  const session = Session.open(app.state.log, id);
  session.append("turn_started", { turn_id: "old", sourceLinks: true });
  session.append("user", {
    message: userMessage("Контекст ".repeat(6000)),
    model_message: userMessage("PRIVATE-OLD", [{ type: "image", ...image }]),
  });
  session.append("turn_done", { turn_id: "old" });
  await sendOcr();
  expect(provider.requests).toHaveLength(3);
  const [initial, summary, retry] = provider.requests.map((r) => JSON.stringify(r.messages));
  expect(initial).toContain("PRIVATE-OCR");
  expect(summary).toContain("Контекст");
  expect(summary).not.toContain("PRIVATE-OCR");
  expect(retry).toContain("Сводка");
  expect(retry).toContain("PRIVATE-OCR");
  expect(JSON.stringify(provider.requests)).not.toContain("PRIVATE-OLD");
  expect(JSON.stringify(provider.requests)).not.toContain(image.data);
});
