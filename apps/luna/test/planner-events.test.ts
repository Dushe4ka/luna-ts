import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LunaClient } from "@luna/client";
import { FakeProvider, userConfigDir } from "@luna/core";
import { EventRule, type ScheduleInput } from "@luna/protocol";
import * as transport from "../src/server/events/web-http.ts";
import { cleanup, makeApp, makeEnv, type Served, serve } from "./support/server.ts";

let env: ReturnType<typeof makeEnv>["env"],
  tmp: string,
  app: ReturnType<typeof makeApp>,
  server: Served,
  client: LunaClient;
let built: string[], trusted: boolean;
const inbox = "Выгрузки";
const file: EventRule = {
  type: "event",
  source: { type: "file", folder: inbox, event: "written", recursive: true, pattern: "*.csv" },
  intervalSeconds: 10,
  condition: { type: "csv", threshold: 10 },
};
const signal: EventRule = {
  type: "event",
  source: { type: "signal", name: "сборка" },
  intervalSeconds: 60,
  condition: { type: "all", text: "готово, Mac" },
};
const site: EventRule = {
  type: "event",
  source: { type: "web", url: "https://example.com/blog", mode: "posts" },
  intervalSeconds: 60,
  condition: { type: "any", text: "Луна, космос" },
};
function config(rule: EventRule): ScheduleInput {
  return {
    title: "Проверка событий",
    text: "Обратите внимание",
    kind: "reminder",
    rule,
    zone: "UTC",
    miss: "once",
    notify: true,
    delivery: "local",
  };
}
function open() {
  app = makeApp(env, {
    built,
    trustCheck: () => trusted,
    default: [FakeProvider.text("Готовый отчёт")],
  });
  server = serve(app);
  client = new LunaClient({ baseUrl: server.base, token: "t" });
}
beforeEach(() => {
  ({ tmp, env } = makeEnv("d93-"));
  mkdirSync(join(tmp, inbox));
  trusted = true;
  built = [];
  open();
});
afterEach(async () => {
  await server.close();
  cleanup(tmp);
});
async function tick(now = Date.now() + 500) {
  const { state } = app;
  state.planner.tick(state, now);
  state.planner.tick(state, now);
  await state.planner.settled();
  return client.planner();
}
const table = (actual: number) => `Город;План;Факт\nОрёл;100;${actual}\nТула;100;105`;
function csv(name: string, actual: number) {
  writeFileSync(join(tmp, inbox, name), table(actual));
}

test("D9.3 · первая проверка, проба, стабилизация файла, порог и повтор после перезапуска", async () => {
  const id = await client.createSession(tmp);
  csv("старый.csv", 62);
  const rule = await client.createSchedule(id, config(file));
  const now = Date.now() + 100;
  expect((await tick(now)).history).toMatchObject([{ status: "skipped" }]);
  expect(await client.history(id, tmp)).toHaveLength(0);
  const before = await client.planner();
  csv("продажи.csv", 90);
  expect((await client.previewEvent(id, file)).status).toBe("match");
  expect(await client.planner()).toEqual(before);
  expect(await tick(now + 10_000)).toMatchObject({
    tasks: [{ revision: before.tasks[0]?.revision }],
    history: before.history,
  });
  let res = await tick(now + 20_000);
  expect(res.history[0]?.status).toBe("skipped");
  expect(res.history[0]?.detail).toContain("10%");
  expect(await client.history(id, tmp)).toHaveLength(0);
  csv("продажи.csv", 79);
  await tick(now + 30_000);
  csv("продажи.csv", 82);
  await tick(now + 40_000);
  expect(await client.history(id, tmp)).toHaveLength(0);
  await server.close();
  open();
  res = await tick(now + 50_000);
  expect(res.history[0]?.status).toBe("ok");
  const history = await client.history(id, tmp);
  expect(history).toHaveLength(1);
  expect(history[0]?.role).toBe("assistant");
  expect(history[0]?.content).toContain("Орёл");
  expect(history[0]?.content).toContain("18%");
  expect(history[0]?.content).toContain("продажи.csv");
  expect((await tick(now + 60_000)).history).toEqual(res.history);
  expect((await tick(now + 70_000)).tasks[0]?.id).toBe(rule.id);
  expect(built).toEqual([]);
});

test("D9.3 · локальный сигнал, изоляция чатов, пауза, повтор и работа без опроса", async () => {
  const id = await client.createSession(tmp);
  const rule = await client.createSchedule(id, config(signal));
  expect(rule.nextAt).toBeNull();
  const event = { id: "build-1", name: "сборка", text: "Mac — ГОТОВО" };
  const other = await client.createSession(tmp);
  expect(await client.emitEvent(other, event)).toBe(0);
  const untrusted = await app.request(`/sessions/${id}/schedules/emit`, {
    method: "POST",
    body: JSON.stringify(event),
  });
  expect(untrusted.status).toBe(401);
  expect(await client.emitEvent(id, { ...event, name: "другое" })).toBe(0);
  expect(await client.emitEvent(id, event)).toBe(1);
  expect(await client.emitEvent(id, event)).toBe(0);
  await server.close();
  open();
  const state = await tick();
  expect(state.history[0]?.status).toBe("ok");
  expect(state.tasks[0]).toMatchObject({ state: "active", nextAt: null });
  expect((await client.history(id, tmp))[0]?.content).toContain("Mac — ГОТОВО");
  expect(await client.emitEvent(id, event)).toBe(0);
  expect(await client.emitEvent(id, { ...event, id: "build-2", text: "Mac" })).toBe(1);
  const next = await tick();
  expect(next.history[0]?.status).toBe("skipped");
  await client.changeSchedule(rule.id, next.tasks[0]?.revision ?? 0, "pause");
  expect(await client.emitEvent(id, { ...event, id: "paused" })).toBe(0);
  expect(await client.history(id, tmp)).toHaveLength(1);
  expect(built).toEqual([]);
});

test("D9.3 · проверка темы публикации без новых запросов к модели и без дублей", async () => {
  let page = '<html><body><article><a href="/old">Луна вчера</a></article></body></html>';
  const mock = spyOn(transport, "readWeb").mockImplementation(async () => ({
    cache: {},
    content: { type: "text/html", text: page },
  }));
  try {
    const id = await client.createSession(tmp);
    const created = await client.createSchedule(id, config(site));
    const now = Date.now() + 20;
    await tick(now);
    expect(await client.history(id, tmp)).toHaveLength(0);
    page = page.replace("<body>", '<body><article><a href="/today">Космос сегодня</a></article>');
    expect((await client.previewEvent(id, site)).status).toBe("match");
    const result = await tick(now + 60_000);
    expect(result.history[0]?.status).toBe("ok");
    expect((await tick(now + 120_000)).history).toEqual(result.history);
    expect(await client.history(id, tmp)).toHaveLength(1);
    expect((await client.history(id, tmp))[0]?.content).toContain("https://example.com/today");
    expect((await client.history(id, tmp))[0]?.content).not.toContain("вчера");
    const calls = mock.mock.calls.length;
    const dir = userConfigDir(env);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config.toml"), "[network]\noffline = true\n");
    expect((await client.previewEvent(id, site)).status).toBe("error");
    await tick(now + 180_000);
    expect((await client.planner()).history[0]?.status).toBe("error");
    expect(mock.mock.calls.length).toBe(calls);
    expect((await client.planner()).tasks[0]?.id).toBe(created.id);
    expect(built).toEqual([]);
  } finally {
    mock.mockRestore();
  }
});

test("D9.3 · локальная работа в закрытом режиме, неизвестный формат, ветка агента и отзыв доверия", async () => {
  env.LUNA_PLUGIN_MODE = "local";
  const id = await client.createSession(tmp);
  expect((await client.previewEvent(id, site)).status).toBe("error");
  await expect(client.createSchedule(id, config(site))).rejects.toThrow();
  const any: EventRule = {
    ...file,
    source: { type: "file", event: "created", pattern: "*", folder: inbox, recursive: false },
    condition: { type: "always" },
  };
  await client.createSchedule(id, { ...config(any), kind: "agent", text: "Назови файл" });
  const now = Date.now() + 50;
  await tick(now);
  writeFileSync(join(tmp, inbox, "отчёт.abc"), Buffer.from([0, 1, 2]));
  await tick(now + 10_000);
  expect(built).toEqual([]);
  const result = await tick(now + 20_000);
  expect(result.history[0]?.status).toBe("ok");
  expect(built).toEqual([id]);
  expect(JSON.stringify(await client.history(id, tmp))).toContain("Готовый отчёт");
  trusted = false;
  expect((await client.previewEvent(id, any)).status).toBe("error");
  await tick(now + 30_000);
  expect(built).toEqual([id]);
});
test("D9.3 · некорректные правила не достигают источников", () => {
  for (const source of [
    { type: "web", url: "http://example.com", mode: "posts" },
    { type: "web", url: "https://a:b@example.com", mode: "posts" },
    { type: "file", folder: "../", pattern: "*", event: "created", recursive: false },
  ]) {
    expect(EventRule.safeParse({ ...site, source }).success).toBe(false);
  }
  expect(EventRule.safeParse({ ...site, intervalSeconds: 1 }).success).toBe(false);
  expect(EventRule.safeParse({ ...site, condition: file.condition }).success).toBe(false);
  expect(EventRule.safeParse({ ...site, condition: { type: "any", text: "," } }).success).toBe(
    false,
  );
});

test("D9.3 · занятый после проверки чат не теряет сигнал и не получает его дважды", async () => {
  const id = await client.createSession(tmp);
  const task = await client.createSchedule(id, config(signal));
  const example = await client.previewEvent(id, signal);
  expect(example.examples[2]).toContain(`luna emit --session ${id} --name "сборка"`);
  const special = await client.previewEvent(id, {
    ...signal,
    source: { type: "signal", name: 'проект "два"' },
  });
  expect(special.examples).toHaveLength(2);
  expect(example.examples[0]).toContain(`/sessions/${id}/schedules/emit`);
  expect(JSON.parse(example.examples[1] ?? "{}")).toMatchObject({ name: "сборка" });
  const event = { id: "build-42", name: "сборка", text: "Mac готово" };
  expect(await client.emitEvent(id, event)).toBe(1);
  const { state } = app;
  const runtime = state.runtimes.peek(id);
  if (!runtime) throw new Error("missing session");
  const now = Date.now() + 10;
  state.planner.tick(state, now);
  await runtime.lock.run(async () => {
    await state.planner.settled();
  });
  expect((await client.planner()).history[0]?.status).toBe("skipped");
  expect(state.log.planner().eventSignals(task.id)).toHaveLength(1);
  expect(await client.history(id, tmp)).toHaveLength(0);
  expect((await tick(now + 2000)).history[0]?.status).toBe("ok");
  expect(state.log.planner().eventSignals(task.id)).toHaveLength(0);
  expect(await client.emitEvent(id, event)).toBe(0);
  await tick(now + 5000);
  expect(await client.history(id, tmp)).toHaveLength(1);
});

test("D9.3 · CSV сравнивает до округления и изолирует ошибку другой таблицы", async () => {
  const id = await client.createSession(tmp);
  const path = join(tmp, inbox, "январь.csv");
  writeFileSync(path, "Город;План;Факт\nОрёл;0,1;0,09");
  expect((await client.previewEvent(id, file)).status).toBe("skip");
  writeFileSync(path, "Город;План;Факт\nОрёл;1000000000;899999999");
  writeFileSync(join(tmp, inbox, "ошибка.csv"), "Город;План;Факт\nТула;0;1");
  const result = await client.previewEvent(id, file);
  expect(result.status).toBe("match");
  expect(result.examples[0]).toContain("10,0000001%");
  expect(result.detail).toContain("ошибка.csv");
  expect(await client.history(id, tmp)).toHaveLength(0);
});

test("D9.3 · совпадение в шестой статье проверяется до сокращения сводки", async () => {
  let page = "<article><a href='/1'>Старая статья</a></article>";
  const mock = spyOn(transport, "readWeb").mockImplementation(async () => ({
    cache: {},
    content: { type: "text/html", text: page },
  }));
  try {
    const id = await client.createSession(tmp);
    await client.createSchedule(id, config(site));
    const now = Date.now() + 50;
    await tick(now);
    page = Array.from(
      { length: 6 },
      (_, i) => `<article><a href="/post-${i}">${i === 5 ? "Космос" : "Город"} ${i}</a></article>`,
    ).join("");
    await tick(now + 60_000);
    const messages = await client.history(id, tmp);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.content).toContain("Космос 5");
    expect(messages[0]?.content).not.toContain("Город");
    await tick(now + 120_000);
    expect(await client.history(id, tmp)).toHaveLength(1);
  } finally {
    mock.mockRestore();
  }
});

test("D9.3 · обычные проверки не будят интерфейс, сигнал ждёт без таймера", async () => {
  const id = await client.createSession(tmp);
  const initial = await client.createSchedule(id, config(signal));
  expect(app.state.log.planner().nextDue()).toBeNull();
  await client.createSchedule(id, config(file));
  const now = Date.now() + 100;
  const original = await tick(now);
  const published = spyOn(app.state.status, "publish");
  try {
    for (let i = 1; i <= 12; i++) await tick(now + i * 10_000);
    const after = await client.planner();
    expect(after.history).toEqual(original.history);
    expect(after.tasks.find((t) => t.id === initial.id)).toEqual(initial);
    expect(published.mock.calls.some(([status]) => status.event === "planner_changed")).toBe(false);
    expect(built).toHaveLength(0);
  } finally {
    published.mockRestore();
  }
});

test("D9.3 · пропадание сайта замедляет опрос, восстановление сохраняет прошлый снимок", async () => {
  let fail = false;
  const mock = spyOn(transport, "readWeb").mockImplementation(async () => {
    if (fail) throw new Error("внутренняя ошибка с параметрами запроса");
    return { cache: {}, content: { type: "text/html", text: "<article>Космос вчера</article>" } };
  });
  try {
    const id = await client.createSession(tmp);
    await client.createSchedule(id, config(site));
    const now = Date.now() + 100;
    await tick(now);
    fail = true;
    const first = await tick(now + 60_000);
    expect(first.history[0]?.status).toBe("error");
    expect(first.history[0]?.detail).not.toContain("параметрами");
    await tick(now + 120_000);
    expect(mock).toHaveBeenCalledTimes(2);
    const second = await tick(now + 180_000);
    expect(mock).toHaveBeenCalledTimes(3);
    expect(second.history).toEqual(first.history);
    expect(second.tasks[0]?.nextAt).toBe(now + 420_000);
    fail = false;
    const recovered = await tick(now + 420_000);
    expect(recovered.tasks[0]?.nextAt).toBe(now + 480_000);
    expect(await client.history(id, tmp)).toHaveLength(0);
    expect(built).toHaveLength(0);
  } finally {
    mock.mockRestore();
  }
});

test("D9.3 · совпадение переживает перезапуск и удаление выгрузки после отказа занятого чата", async () => {
  const id = await client.createSession(tmp);
  const task = await client.createSchedule(id, config(file));
  const now = Date.now() + 100;
  await tick(now);
  csv("разовая.csv", 82);
  await tick(now + 10_000);
  const { state } = app;
  const runtime = state.runtimes.peek(id);
  if (!runtime) throw new Error("missing session");
  state.planner.tick(state, now + 20_000);
  await runtime.lock.run(async () => {
    await state.planner.settled();
  });
  const pending = state.log.planner().eventRecord(task.id)?.pending;
  expect(pending).toContain("18%");
  expect(pending).not.toContain("Тула");
  expect(await client.history(id, tmp)).toHaveLength(0);
  unlinkSync(join(tmp, inbox, "разовая.csv"));
  await server.close();
  open();
  await tick(now + 30_000);
  await tick(now + 40_000);
  const messages = await client.history(id, tmp);
  expect(messages).toHaveLength(1);
  expect(messages[0]?.content).toContain("разовая.csv");
  expect(messages[0]?.content).toContain("18%");
  expect(app.state.log.planner().eventRecord(task.id)?.pending).toBeNull();
});
