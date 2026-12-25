import { afterEach, beforeEach, expect, test } from "bun:test";
import { LunaClient } from "@luna/client";
import { FakeProvider } from "@luna/core";
import { type ScheduleInput, scheduleLocal } from "@luna/protocol";
import { cleanup, makeApp, makeEnv, type Served, send, serve } from "./support/server.ts";

let env: ReturnType<typeof makeEnv>["env"];
let tmp: string;
let app: ReturnType<typeof makeApp>;
let server: Served;
let client: LunaClient;
const rule = { type: "cron", cron: "0 9 * * 1-5" } as const;
const input: ScheduleInput = {
  title: "Проверка",
  text: "Проверь отчёт",
  rule,
  zone: "Europe/Moscow",
  miss: "once",
  notify: false,
};

function open(opts: Parameters<typeof makeApp>[1] = {}) {
  app = makeApp(env, opts);
  server = serve(app);
  client = new LunaClient({ baseUrl: server.base, token: "t" });
}
beforeEach(() => {
  ({ tmp, env } = makeEnv("planner-"));
});
afterEach(async () => {
  await server.close();
  cleanup(tmp);
});
async function tick(now: number) {
  const { state } = app;
  state.planner.tick(state, now);
  state.planner.tick(state, now);
  await state.planner.settled();
  return client.planner();
}

for (const access of ["full", "ask", "auto", "edits"]) {
  test(`Поручение из чата, доступ ${access}`, async () => {
    const call = () =>
      FakeProvider.call(
        "schedule_task",
        { task_title: input.title, text: input.text, ...rule },
        "schedule",
      );
    open({
      default: [call(), FakeProvider.text("Готово"), call(), FakeProvider.text("Повтор запрещён")],
    });
    const id = await client.createSession(tmp, { access, confirmFull: access === "full" });
    const { events } = await send(server, id, tmp, "Каждый будний день в 9 проверь отчёт");
    expect(events.some((e) => e.event === "approval_needed")).toBe(false);
    const [task] = await client.sessionSchedules(id);
    if (!task) throw Error(JSON.stringify(events));
    expect(task.state).toBe(access === "full" ? "active" : "draft");
    expect(task.turnId).toBeTruthy();
    expect((await client.history(id, tmp, true)).some((m) => m.turnId === task.turnId)).toBe(true);
    if (access !== "full") {
      expect((await tick(task.nextAt ?? 0)).history).toHaveLength(0);
      await client.changeSchedule(task.id, task.revision, "approve");
    }
    const result = await tick(task.nextAt ?? 0);
    expect(result.history).toHaveLength(1);
    expect(result.history[0]?.status).toBe("ok");
    expect(result.tasks).toHaveLength(1);
    expect(result.tasks[0]?.nextAt).toBeGreaterThan(task.nextAt ?? 0);
  });
}
test("короткий таймер ждёт подтверждения и доставляет напоминание ровно один раз", async () => {
  open({
    default: [
      FakeProvider.call("schedule_task", {
        kind: "reminder",
        type: "once",
        in_seconds: 3,
        task_title: "Вода",
        text: "Пора выпить воды!",
      }),
      FakeProvider.text("Подтвердите"),
    ],
  });
  const id = await client.createSession(tmp, { access: "ask" });
  await send(server, id, tmp, "Напомни через 3 секунды выпить воды");
  const [draft] = await client.sessionSchedules(id);
  if (!draft) throw new Error("Нет карточки");
  expect(draft).toMatchObject({ draftDelayMs: 3000, nextAt: null, state: "draft" });
  expect((await tick(Date.now() + 10000)).history).toHaveLength(0);
  const before = Date.now();
  await client.changeSchedule(draft.id, draft.revision, "approve");
  const [active] = await client.sessionSchedules(id);
  if (!active?.nextAt) throw new Error("Нет времени");
  expect(active.draftDelayMs).toBeUndefined();
  expect(active.nextAt).toBeGreaterThanOrEqual(before + 3000);
  expect(active.nextAt).toBeLessThanOrEqual(Date.now() + 3000);
  expect((await tick(active.nextAt - 1)).history).toHaveLength(0);
  expect((await tick(active.nextAt)).history).toMatchObject([{ status: "ok" }]);
  expect((await tick(active.nextAt + 2000)).history).toHaveLength(1);
});

test("Ручное создание, пауза, правка, устаревшая кнопка, пропуск после сна, удаление", async () => {
  open();
  const id = await client.createSession(tmp);
  const task = await client.createSchedule(id, input);
  expect(task.state).toBe("active");
  await client.changeSchedule(task.id, task.revision, "pause");
  expect((await tick(task.nextAt ?? 0)).history).toHaveLength(0);
  await expect(client.changeSchedule(task.id, task.revision, "delete")).rejects.toThrow();
  await client.changeSchedule(task.id, task.revision + 1, "edit", { ...input, miss: "skip" });
  await client.changeSchedule(task.id, task.revision + 2, "resume");
  const data = await tick((task.nextAt ?? 0) + 86400000 * 14);
  expect(data.history[0]?.status).toBe("skipped");
  const [saved] = data.tasks;
  if (!saved) throw Error("missing");
  await client.changeSchedule(task.id, saved.revision, "delete");
  const after = await client.planner();
  expect(after.tasks).toHaveLength(0);
  expect(after.history).toHaveLength(1);
});
test("После перезапуска разовое поручение выполняется один раз в исходном чате", async () => {
  open();
  const id = await client.createSession(tmp);
  const once = await client.createSchedule(id, {
    ...input,
    rule: { type: "once", ...scheduleLocal(Date.now() + 300000, input.zone) },
  });
  await server.close();
  open({ default: [FakeProvider.text("Отчёт проверен")] });
  const data = await tick((once.nextAt ?? 0) + 86400000);
  expect(data.history[0]?.status).toBe("ok");
  expect(data.tasks[0]?.state).toBe("done");
  expect(JSON.stringify(await client.history(id, tmp))).toContain("Отчёт проверен");
  expect(app.state.status.row(id)?.silent).toBe(true);
  expect((await tick((once.nextAt ?? 0) + 2 * 86400000)).history).toHaveLength(1);
});
test("При отзыве доверия или повышении прав запуск блокируется до обращения к модели", async () => {
  let trusted = true;
  const built: string[] = [];
  open({ trustCheck: () => trusted, built });
  const id = await client.createSession(tmp, { access: "ask" });
  const task = await client.createSchedule(id, input);
  app.state.runtimes.peek(id)?.setAccess("full");
  const data = await tick(task.nextAt ?? 0);
  expect(data.history[0]?.status).toBe("skipped");
  trusted = false;
  expect(await client.scheduleCount()).toBe(0);
  expect(await tick(data.tasks[0]?.nextAt ?? 0)).toEqual({ tasks: [], history: [] });
  await expect(client.sessionSchedules(id)).rejects.toThrow();
  expect(app.state.log.planner().list().history[0]?.status).toBe("error");
  expect(built).toEqual([]);
});

test("Изменённые в другой сессии сервера права нельзя вернуть по расписанию", async () => {
  const built: string[] = [];
  open({ built });
  const id = await client.createSession(tmp, { access: "full", confirmFull: true });
  const task = await client.createSchedule(id, input);
  const other = makeApp(env);
  const remote = serve(other);
  try {
    const runtime = await other.state.runtimes.get(id, tmp);
    runtime.setAccess("ask");
    expect((await tick(task.nextAt ?? 0)).history[0]?.status).toBe("skipped");
    expect(built).toEqual([]);
    expect(other.state.runtimes.store.load(id, tmp).access).toBe("ask");
  } finally {
    await remote.close();
  }
});

test("Принудительный запуск оставляет повтор на паузе и не позволяет повторить старый запрос", async () => {
  open();
  const id = await client.createSession(tmp);
  const task = await client.createSchedule(id, input);
  await client.changeSchedule(task.id, task.revision, "pause");
  await client.changeSchedule(task.id, task.revision + 1, "run");
  await app.state.planner.settled();
  await expect(client.changeSchedule(task.id, task.revision + 1, "run")).rejects.toThrow();
  const data = await client.planner();
  expect(data.history).toHaveLength(1);
  expect(data.history[0]?.status).toBe("ok");
  expect(data.tasks[0]?.state).toBe("paused");
  expect(await client.scheduleCount()).toBe(1);
});

test("Два поручения одного чата в одну минуту ждут очереди", async () => {
  open({ default: [FakeProvider.text("Первое"), FakeProvider.text("Второе")] });
  const id = await client.createSession(tmp);
  const once = {
    ...input,
    rule: { type: "once" as const, ...scheduleLocal(Date.now() + 300000, input.zone) },
  };
  const a = await client.createSchedule(id, once);
  await client.createSchedule(id, { ...once, title: "Другая" });
  const now = a.nextAt ?? 0;
  await tick(now);
  const data = await tick(now);
  expect(data.history.map((run) => run.status)).toEqual(["ok", "ok"]);
});

test("Таймер запустит просроченную задачу после пробуждения без запроса клиента", async () => {
  open();
  const id = await client.createSession(tmp);
  const task = await client.createSchedule(id, input);
  const store = app.state.log.planner();
  store.update({ ...task, nextAt: Date.now() - 86400000 });
  app.state.planner.start(app.state);
  const end = Date.now() + 2000;
  while (!store.list().history.length && Date.now() < end) await Bun.sleep(10);
  await app.state.planner.settled();
  expect(store.list().history.map((run) => run.status)).toEqual(["ok"]);
  expect(store.nextDue()).toBeGreaterThan(Date.now());
});

test("Прямое напоминание приходит от Luna, без модели, повторного запроса или второго уведомления", async () => {
  const built: string[] = [];
  open({ built });
  const id = await client.createSession(tmp);
  const task = await client.createSchedule(id, {
    ...input,
    kind: "reminder",
    title: "Кофе",
    text: "Пора выпить кофе!",
    notify: true,
  });
  const due = task.nextAt ?? 0;
  expect((await tick(due)).history[0]?.status).toBe("ok");
  expect(built).toEqual([]);
  const messages = await client.history(id, tmp, true);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatchObject({
    role: "assistant",
    content: "Пора выпить кофе!",
    author: { name: "Основной" },
    scheduledStart: true,
  });
  expect(app.state.status.row(id)).toMatchObject({ scheduledTitle: "Кофе", reminder: true });
  expect((await client.listAllSessions()).some((row) => row.id === id)).toBe(true);
  expect(app.state.log.records(id).some((r) => r.type === "user")).toBe(false);
  await server.close();
  open({ built });
  expect(await client.history(id, tmp, true)).toEqual(messages);
  expect((await tick(due)).history).toHaveLength(1);
  expect(built).toEqual([]);
});

test("Ранние расписания «Напомни мне …» доставляют напоминание напрямую", async () => {
  const built: string[] = [];
  open({ built });
  const id = await client.createSession(tmp);
  const task = await client.createSchedule(id, { ...input, text: "Напомни мне выпить кофе." });
  await tick(task.nextAt ?? 0);
  expect(await client.history(id, tmp)).toMatchObject([
    { role: "assistant", content: "Напоминание: выпить кофе." },
  ]);
  expect(built).toEqual([]);
});

test("Поручение агента получает сигнал о наступлении срока, служебный ввод не становится репликой человека", async () => {
  const providers = new Map<string, FakeProvider>();
  open({
    providers,
    default: [
      FakeProvider.text("Проверю"),
      FakeProvider.text("Проверил. Ошибок нет."),
      FakeProvider.text("Следующий ответ"),
    ],
  });
  const id = await client.createSession(tmp);
  await send(server, id, tmp, "Проверь позже");
  const task = await client.createSchedule(id, { ...input, kind: "agent", text: "Проверь отчёт." });
  await tick(task.nextAt ?? 0);
  const requests = providers.get(id)?.requests;
  expect(JSON.stringify(requests?.[1]?.messages.at(-1))).toContain("due NOW");
  expect(JSON.stringify(requests?.[1]?.messages.at(-1))).toContain("Проверь отчёт.");
  expect((await client.history(id, tmp, true)).map((m) => [m.role, m.content])).toEqual([
    ["user", "Проверь позже"],
    ["assistant", "Проверю"],
    ["assistant", "Проверил. Ошибок нет."],
  ]);
  await send(server, id, tmp, "Спасибо");
  expect(JSON.stringify(requests?.[2]?.messages)).not.toContain("due NOW");
  expect(app.state.log.records(id).filter((r) => r.type === "user")).toHaveLength(2);
});
