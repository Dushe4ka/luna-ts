import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LunaClient } from "@luna/client";
import { FakeProvider, userConfigDir } from "@luna/core";
import { EventRule, type ScheduleInput } from "@luna/protocol";
import { setApiKey } from "../src/config/credentials.ts";
import { PROVIDERS } from "../src/config/providers.ts";
import { SemanticFilter } from "../src/server/events/semantic-filter.ts";
import * as transport from "../src/server/events/web-http.ts";
import { cleanup, makeApp, makeEnv, type Served, serve } from "./support/server.ts";

let root: ReturnType<typeof makeEnv>;
let app: ReturnType<typeof makeApp>, server: Served, api: LunaClient, provider: FakeProvider;
const sent: string[] = [];
const model = `[model]
provider = "localtest"
name = "local"
[provider.custom.localtest]
base_url = "http://127.0.0.1:1/v1"
default_model = "local"
`;
const rule: EventRule = {
  type: "event",
  source: { type: "web", mode: "posts", url: "https://example.com/news" },
  intervalSeconds: 60,
  condition: { type: "semantic", text: "Сообщи о выпуске новой модели, без слухов." },
};
const signal: EventRule = { ...rule, source: { type: "signal", name: "новости" } };
const sample = { name: "новости", id: "release-1", text: "Новая модель доступна." };
function input(rule: EventRule): ScheduleInput {
  return {
    rule,
    title: "Релизы",
    text: "Есть новость",
    kind: "reminder",
    zone: "UTC",
    miss: "once",
    notify: false,
    delivery: "local",
  };
}
const yes = [0, true, "new-star-release", "Вышла модель Star."];
const no = [0, false];
const decision = (...rows: unknown[]) => FakeProvider.text(JSON.stringify(rows));
function open(...script: ReturnType<typeof decision>[]) {
  provider = new FakeProvider(script);
  app = makeApp(root.env, { trustCheck: () => true, wrap: () => provider });
  app.state.planner.setDelivery({
    resolve: () => ({ id: "owner", version: "grant" }),
    async send({ text }) {
      sent.push(text);
      return "sent";
    },
  });
  server = serve(app);
  api = new LunaClient({ baseUrl: server.base, token: "t" });
}
function configure(extra = "") {
  const dir = userConfigDir(root.env);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.toml"), model + extra);
}
beforeEach(() => {
  root = makeEnv("semantic-");
  configure();
  sent.length = 0;
});
afterEach(async () => {
  await api?.close();
  await server?.close();
  cleanup(root.tmp);
});
async function tick() {
  const { state } = app;
  const due = state.log.planner().nextDue();
  if (due == null) throw Error("Нет срока");
  state.planner.tick(state, due);
  await state.planner.settled();
  return (await api.planner()).history.find((run) => run.at === due);
}
test("смысловое правило требует конкретный непустой критерий", () => {
  expect(EventRule.safeParse(rule).success).toBe(true);
  for (const text of ["  ", "a".repeat(513), "a\0", null])
    expect(EventRule.safeParse({ ...rule, condition: { type: "semantic", text } }).success).toBe(
      false,
    );
});
test("смена аккаунта в общей очереди отменяет готовую к отправке проверку", async () => {
  root.env.LUNA_PROVIDER = "anthropic";
  open(decision(no));
  const id = await api.createSession(root.tmp);
  const runtime = await app.state.runtimes.get(id, root.tmp);
  const options = { env: root.env, registry: PROVIDERS };
  setApiKey("anthropic", "fake-account-1", options);
  const filter = new SemanticFilter();
  const check = () =>
    filter.check({
      rule: signal,
      observation: { cursor: "", items: [{ ...sample, label: sample.name }] },
      runtime,
      signal: new AbortController().signal,
      seen: [],
      verify: () => {},
    });
  const queued = Promise.allSettled([check(), check()]);
  setApiKey("anthropic", "fake-account-2", options);
  for (const result of await queued) {
    expect(result.status).toBe("rejected");
    if (result.status === "rejected")
      expect(result.reason.message).toContain("Настройки чата изменились");
  }
  expect(provider.requests).toHaveLength(0);
});
test("публикации · архив и тишина без модели, слух и релиз в одном запросе, дубли после перезапуска", async () => {
  const article = (id: string, title: string, body: string) =>
    `<article><h2><a href="/${id}">${title}</a></h2><p>${body}</p></article>`;
  let content = article("old", "Архив", "старый материал");
  const read = spyOn(transport, "readWeb").mockImplementation(async () => ({
    cache: {},
    content: { type: "text/html", text: `<html><body>${content}</body></html>` },
  }));
  try {
    open(decision(yes, [1, false]));
    const id = await api.createSession(root.tmp);
    await api.createSchedule(id, {
      ...input(rule),
      text: "Напоминание ".repeat(310),
      delivery: "telegram",
      expectedBinding: "owner",
    });
    await tick();
    await tick();
    expect(provider.requests).toHaveLength(0);
    const body = "Открыт доступ для всех подписчиков.";
    content =
      article("new", "Доступ открыт", body) +
      article("rumour", "Прогноз", "Возможен запуск через месяц") +
      content;
    expect((await tick())?.status).toBe("ok");
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]?.tools).toEqual([]);
    expect(JSON.stringify(provider.requests[0]?.messages)).toContain("всех подписчиков");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Вышла модель Star.");
    expect(sent[0]).toContain("https://example.com/new");
    expect(sent[0]).not.toContain("rumour");
    expect(sent[0]).not.toContain("всех подписчиков");
    await api.close();
    await server.close();
    open(decision(yes));
    content = article("reprint", "Доступ открыт", body) + content;
    expect((await tick())?.status).toBe("skipped");
    expect(provider.requests).toHaveLength(0);
    content = article("more", "Ещё о Star", "Тот же релиз с другой формулировкой.") + content;
    expect((await tick())?.status).toBe("skipped");
    expect(provider.requests).toHaveLength(1);
    await tick();
    expect(provider.requests).toHaveLength(1);
    expect(sent).toHaveLength(1);
  } finally {
    read.mockRestore();
  }
});
test("ошибка модели не подтверждает сигнал, пропуск молчит, агент работает только после совпадения", async () => {
  open(FakeProvider.text("не JSON"), decision(no), decision(yes), FakeProvider.text("Готово"));
  const id = await api.createSession(root.tmp);
  const task = await api.createSchedule(id, {
    ...input(signal),
    kind: "agent",
    text: "Подготовь краткую заметку",
  });
  const store = app.state.log.planner();
  await api.emitEvent(id, sample);
  expect((await tick())?.status).toBe("error");
  expect(store.eventSignals(task.id)).toHaveLength(1);
  expect((await tick())?.status).toBe("skipped");
  expect(store.eventSignals(task.id)).toHaveLength(0);
  expect(await api.history(id, root.tmp)).toHaveLength(0);
  expect(provider.requests).toHaveLength(2);
  await api.emitEvent(id, { ...sample, id: "release-2", text: "Другие данные" });
  expect((await tick())?.status).toBe("ok");
  expect(provider.requests).toHaveLength(4);
  const messages = JSON.stringify(provider.requests[3]?.messages);
  expect(messages).toContain("Вышла модель Star.");
  expect(messages).not.toContain("Другие данные");
  expect((await api.history(id, root.tmp)).at(-1)?.content).toBe("Готово");
});

test("сохранённое совпадение сигнала переживает занятый чат, новый сигнал и перезапуск", async () => {
  open(decision(yes));
  const id = await api.createSession(root.tmp);
  const task = await api.createSchedule(id, { ...input(signal), kind: "agent" });
  await api.emitEvent(id, sample);
  const { state } = app;
  const runtime = await state.runtimes.get(id, root.tmp);
  const due = state.log.planner().nextDue();
  if (!due) throw Error("Нет срока");
  state.planner.tick(state, due);
  await runtime.lock.run(async () => {
    await state.planner.settled();
  });
  const pending = state.log.planner().eventRecord(task.id)?.pending;
  expect(pending).toContain("Вышла модель Star.");
  expect(pending).not.toContain(sample.text);
  expect(provider.requests).toHaveLength(1);
  await api.emitEvent(id, { ...sample, id: "other", text: "Слух" });
  await api.close();
  await server.close();
  open(FakeProvider.text("Готово"), decision(no));
  expect((await tick())?.status).toBe("ok");
  expect(provider.requests).toHaveLength(1);
  expect(JSON.stringify(provider.requests[0]?.messages)).toContain("Вышла модель Star.");
  const store = app.state.log.planner();
  expect(store.eventRecord(task.id)?.pending).toBeNull();
  expect(store.eventSignals(task.id).map((s) => s.id)).toEqual(["other"]);
  expect((await tick())?.status).toBe("skipped");
  expect(provider.requests).toHaveLength(2);
  expect(store.eventSignals(task.id)).toHaveLength(0);
});

test("чувствительные сигналы не расходуют токены и не мешают другим событиям", async () => {
  open(decision([1, true, "star-release", "Вышла модель Star."]));
  const id = await api.createSession(root.tmp);
  const task = await api.createSchedule(id, input(signal));
  const secret = { ...sample, text: "Ключ API: DEMO-VALUE" };
  await api.emitEvent(id, secret);
  const run = await tick();
  expect(run?.status).toBe("skipped");
  expect(run?.detail).toContain("Пропущено без передачи модели");
  expect(provider.requests).toHaveLength(0);
  await api.emitEvent(id, { ...secret, id: "private" });
  await api.emitEvent(id, { ...sample, id: "public" });
  expect((await tick())?.status).toBe("ok");
  expect(provider.requests).toHaveLength(1);
  expect(JSON.stringify(provider.requests[0]?.messages)).not.toContain("DEMO-VALUE");
  expect(app.state.log.planner().eventSignals(task.id)).toHaveLength(0);
  const history = JSON.stringify(await api.history(id, root.tmp));
  expect(history).toContain("Вышла модель Star.");
  expect(history).not.toContain("DEMO-VALUE");
});
test("локальная модель · проба, повтор, сводка без лишних ходов и учёт токенов", async () => {
  configure("[network]\noffline = true\n");
  open(decision(yes), decision(no));
  const id = await api.createSession(root.tmp);
  const file: EventRule = {
    ...rule,
    source: { type: "file", folder: ".", pattern: "*.txt", event: "created", recursive: false },
    intervalSeconds: 10,
  };
  writeFileSync(join(root.tmp, "заметка.txt"), "Новая версия Star доступна.");
  expect((await api.previewEvent(id, rule)).status).toBe("error");
  expect((await api.previewEvent(id, signal)).status).toBe("empty");
  expect(provider.requests).toHaveLength(0);
  for (let i = 0; i < 2; i++) expect((await api.previewEvent(id, file)).status).toBe("match");
  expect(provider.requests).toHaveLength(1);
  expect((await api.planner()).history).toHaveLength(0);
  expect(await api.history(id, root.tmp)).toHaveLength(0);
  await api.createSchedule(id, input(file));
  await tick();
  expect(provider.requests).toHaveLength(1);
  writeFileSync(join(root.tmp, "вторая.txt"), "Слухи.");
  await tick();
  expect(provider.requests).toHaveLength(1);
  expect((await tick())?.status).toBe("skipped");
  await tick();
  expect(provider.requests).toHaveLength(2);
  const runtime = await app.state.runtimes.get(id, root.tmp);
  expect(runtime.session.usage()).toMatchObject({ input: 20, output: 10 });
  expect(await api.history(id, root.tmp)).toHaveLength(0);
});
