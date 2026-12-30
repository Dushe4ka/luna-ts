import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import { FakeProvider } from "@luna/core";
import { ScheduledTask, type ScheduleInput, scheduleLocal } from "@luna/protocol";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import { CapacityGate } from "../src/server/automation/capacity.ts";
import { LUNA_NOTICE } from "../src/server/turns.ts";
import { dbPath } from "../src/store.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

const minute = 60_000;
const day = 1440 * minute;
const start = Date.UTC(2030, 0, 1, 8);
const headers = { authorization: "Bearer t" };
const input: ScheduleInput = {
  title: "Сводка",
  text: "Проверь отчёт",
  kind: "agent",
  rule: { type: "cron", cron: "*/5 * * * *" },
  miss: "once",
  zone: "UTC",
  notify: false,
};

let root: ReturnType<typeof makeEnv>;
let app: LunaApp;
let trusted: boolean;
let hold: Promise<void> | undefined;
const providers = new Map<string, FakeProvider>();

function open(now: number) {
  app = makeApp(root.env, {
    providers,
    default: [FakeProvider.text("Готово"), FakeProvider.text("Ещё раз")],
    wrap: (provider) => ({
      name: provider.name,
      async *stream(request) {
        if (hold) await hold;
        yield* provider.stream(request);
      },
    }),
    trustCheck: () => trusted,
  });
  jest.useFakeTimers({ now });
}

beforeEach(() => {
  root = makeEnv("planner-timer-");
  trusted = true;
  hold = undefined;
  providers.clear();
  open(start);
});

async function close() {
  app.state.planner.stop();
  jest.useRealTimers();
  await shutdown(app);
}

afterEach(async () => {
  await close();
  cleanup(root.tmp);
});

async function create(patch: Partial<ScheduleInput> = {}, id = "chat") {
  const runtime = await app.state.runtimes.get(id, root.tmp);
  return app.state.planner.create(app.state, runtime, { ...input, ...patch }, "manual");
}

function once(atMs: number): ScheduleInput["rule"] {
  return { type: "once", ...scheduleLocal(atMs, "UTC"), atMs };
}

async function wake() {
  const response = await app.request("/planner/wake", { method: "POST", headers });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true });
}

async function health() {
  expect((await app.request("/health", { headers })).status).toBe(200);
}

test("один таймер для ближайшего срока, без опроса БД и переполнения на длинной задержке", async () => {
  const { state } = app;
  const tick = spyOn(state.planner, "tick");
  state.planner.start(state);
  expect(jest.getTimerCount()).toBe(0);
  const far = await create({ rule: once(start + 90 * day) });
  expect(jest.getTimerCount()).toBe(1);
  jest.advanceTimersToNextTimer();
  expect(Date.now()).toBe(start + 15 * minute);
  jest.advanceTimersByTime(45 * minute);
  expect(tick).not.toHaveBeenCalled();
  expect(jest.getTimerCount()).toBe(1);
  const near = await create({ rule: once(Date.now() + 120_123) });
  expect(jest.getTimerCount()).toBe(1);
  jest.advanceTimersByTime(120_122);
  expect(tick).not.toHaveBeenCalled();
  jest.advanceTimersByTime(1);
  await state.planner.settled();
  expect(state.log.planner().get(near.id)?.state).toBe("done");
  expect(state.log.planner().nextDue()).toBe(far.nextAt);
  await state.planner.change(state, far.id, { revision: far.revision, action: "pause" });
  expect(jest.getTimerCount()).toBe(0);
});

test("wake требует авторизацию и не запускает выключенный или остановленный планировщик", async () => {
  const { state } = app;
  await create();
  jest.setSystemTime(start + day);
  await wake();
  expect(jest.getTimerCount()).toBe(0);
  state.planner.start(state);
  expect((await app.request("/planner/wake", { method: "POST" })).status).toBe(401);
  expect(state.log.planner().list().history).toHaveLength(0);
  state.planner.stop();
  await wake();
  await health();
  jest.advanceTimersByTime(day);
  expect(state.log.planner().list().history).toHaveLength(0);
  expect(jest.getTimerCount()).toBe(0);
});

test("сон и повторный wake сворачивают пропущенную серию, явный skip сохраняется", async () => {
  const { state } = app;
  const active = await create();
  const skipped = await create({ miss: "skip" }, "skip");
  state.planner.start(state);
  jest.setSystemTime(start + 3 * day + minute);
  await Promise.all([wake(), wake()]);
  await state.planner.settled();
  await wake();
  const { history } = state.log.planner().list();
  expect(history).toHaveLength(2);
  expect(history.find((run) => run.taskId === active.id)?.status).toBe("ok");
  expect(history.find((run) => run.taskId === skipped.id)?.status).toBe("skipped");
  expect(providers.get("chat")?.requests).toHaveLength(1);
  expect(providers.has("skip")).toBe(false);
  expect(state.log.planner().nextDue()).toBe(start + 3 * day + 5 * minute);
});

test("перезапуск догоняет серию один раз, следующий перезапуск её не дублирует", async () => {
  const task = await create();
  app.state.planner.start(app.state);
  await close();
  open(start + 2 * day);
  app.state.planner.start(app.state);
  jest.advanceTimersByTime(1);
  await app.state.planner.settled();
  const snapshot = app.state.log.planner().list();
  expect(snapshot.history).toHaveLength(1);
  expect(snapshot.history[0]).toMatchObject({ at: task.nextAt, status: "ok" });
  expect(snapshot.tasks[0]?.nextAt).toBe(start + 2 * day + 5 * minute);
  await close();
  open(start + 2 * day + minute);
  app.state.planner.start(app.state);
  await wake();
  expect(app.state.log.planner().list()).toEqual(snapshot);
});

test("/health замечает скачок часов вперёд без resume и не дублирует запуск после отката", async () => {
  const { state } = app;
  const tick = spyOn(state.planner, "tick");
  const task = await create({ rule: { type: "cron", cron: "0 9 1 2 *" } });
  state.planner.start(state);
  await health();
  expect(tick).not.toHaveBeenCalled();
  jest.setSystemTime(start + 35 * day);
  await health();
  await state.planner.settled();
  const store = state.log.planner();
  expect(store.list().history).toHaveLength(1);
  expect(store.nextDue()).toBe(Date.UTC(2031, 1, 1, 9));
  jest.setSystemTime(start);
  await health();
  jest.setSystemTime(task.nextAt ?? 0);
  await health();
  expect(store.list().history).toHaveLength(1);
  expect(store.nextDue()).toBe(Date.UTC(2031, 1, 1, 9));
});

test("без клиента скачок вперёд замечается за 15 минут, откат не вызывает раннего запуска", async () => {
  const { state } = app;
  const task = await create({ rule: once(start + 2 * minute) });
  state.planner.start(state);
  jest.setSystemTime(start - minute);
  jest.advanceTimersByTime(2 * minute);
  expect(state.log.planner().list().history).toHaveLength(0);
  jest.advanceTimersByTime(minute);
  await state.planner.settled();
  expect(state.log.planner().get(task.id)?.state).toBe("done");
  const far = await create({ rule: once(start + 60 * day) });
  jest.setSystemTime(start + 90 * day);
  jest.advanceTimersByTime(15 * minute);
  await state.planner.settled();
  expect(state.log.planner().get(far.id)?.state).toBe("done");
  expect(state.log.planner().list().history).toHaveLength(2);
});

test("active=1 учитывает выполняемые задачи один раз и сохраняет фильтр доступа", async () => {
  const store = app.state.log.planner();
  const active = await create();
  const paused = await create({}, "paused");
  expect(store.update({ ...paused, state: "paused", nextAt: null })).toBe(true);
  for (const state of ["draft", "done"] as const) {
    const task = await create({}, state);
    expect(store.update({ ...task, state, nextAt: null })).toBe(true);
  }
  const count = async (query = "") =>
    (await app.request(`/planner/count${query}`, { headers })).json();
  expect((await app.request("/planner/count?active=1")).status).toBe(401);
  expect(await count()).toEqual({ count: 2 });
  expect(await count("?active=0")).toEqual({ count: 2 });
  expect(await count("?active=1")).toEqual({ count: 1 });
  const running = store.claimNow(active, start);
  const manual = store.claimNow({ ...paused, state: "paused", nextAt: null, revision: 2 }, start);
  if (!running || !manual) throw Error("Задача не запустилась");
  expect(await count("?active=1")).toEqual({ count: 2 });
  store.finish(manual.id, "ok", "");
  store.finish(running.id, "ok", "");
  expect(await count("?active=1")).toEqual({ count: 1 });
  trusted = false;
  expect(await count("?active=1")).toEqual({ count: 0 });
});

test("запись другой задачи до /health не скрывает скачок часов от правила skip", async () => {
  const { state } = app;
  const skipped = await create({ miss: "skip" });
  state.planner.start(state);
  jest.setSystemTime(start + day);
  await create({ rule: once(Date.now() + minute) });
  jest.advanceTimersByTime(1);
  await state.planner.settled();
  expect(state.log.planner().list().history).toMatchObject([
    { taskId: skipped.id, status: "skipped" },
  ]);
});

test("долгое отключение Telegram сохраняет явный пропуск разового напоминания", async () => {
  const { state } = app;
  const binding = { id: "bot", version: "project" };
  let disabled = false;
  let sent = 0;
  state.planner.setDelivery({
    resolve: () => (disabled ? null : binding),
    async send() {
      sent++;
      return "sent";
    },
  });
  const task = await create({
    delivery: "telegram",
    kind: "reminder",
    miss: "skip",
    rule: once(start + minute),
  });
  state.planner.start(state);
  disabled = true;
  const status = spyOn(state.channels, "status").mockReturnValue({
    state: "disabled",
    binding: binding.id,
    projects: [],
  });
  jest.advanceTimersByTime(4 * minute);
  status.mockRestore();
  disabled = false;
  const store = state.log.planner();
  expect(store.get(task.id)?.state).toBe("paused");
  expect(store.list().history).toEqual([]);
  await state.planner.change(state, task.id, { action: "resume", revision: task.revision + 1 });
  jest.advanceTimersByTime(1);
  await state.planner.settled();
  expect(sent).toBe(0);
  expect(store.list().history).toMatchObject([{ taskId: task.id, status: "skipped" }]);
  expect(store.get(task.id)?.state).toBe("done");
});

test("занятый чат не зацикливает таймер и оставляет все три слота другим чатам", async () => {
  const { state } = app;
  const store = state.log.planner();
  const blocked = await create({ miss: "skip", rule: once(start + minute) });
  const runtime = await state.runtimes.get(blocked.sessionId, root.tmp);
  const release = Promise.withResolvers<void>();
  const tick = spyOn(state.planner, "tick");
  state.manager.start(
    {
      async *run() {
        await release.promise;
        yield { event: "notice", level: "dim", text: "Desktop" };
      },
    },
    runtime.session,
    "Desktop",
  );
  // Виртуальные минуты не должны превращать нагрузку машины в дефицит слотов.
  using load = spyOn(CapacityGate.prototype, "sampleLoad");
  load.mockReturnValue({ cpu: 0.2, memory: 0.5 });
  try {
    state.planner.start(state);
    jest.advanceTimersByTime(minute);
    expect(store.get(blocked.id)).toEqual(blocked);
    expect(jest.getTimerCount()).toBe(0);
    for (const id of ["a", "b", "c"]) await create({ rule: once(start + 2 * minute) }, id);
    jest.advanceTimersByTime(3 * minute);
    expect(tick).toHaveBeenCalledTimes(2);
    expect(tick.mock.calls.map(([, now]) => now)).toEqual([start + minute, start + 2 * minute]);
    await wake();
    expect(
      store
        .list()
        .history.map((run) => run.sessionId)
        .sort(),
    ).toEqual(["a", "b", "c"]);
  } finally {
    release.resolve();
  }
  await state.manager.wait(blocked.sessionId);
  await state.planner.settled();
  jest.advanceTimersByTime(1);
  await state.planner.settled();
  expect(store.list().history.find((run) => run.taskId === blocked.id)).toMatchObject({
    at: blocked.nextAt,
    status: "ok",
  });
  expect(providers.get(blocked.sessionId)?.requests).toHaveLength(1);
  expect(jest.getTimerCount()).toBe(0);
});

test("при устойчивой нехватке памяти третья задача ждёт освобождения слота без опроса", async () => {
  const { state } = app;
  const { planner } = state;
  const store = state.log.planner();
  planner.configureCapacity(state, { mode: "balanced" });
  const tick = spyOn(planner, "tick");
  using load = spyOn(CapacityGate.prototype, "sampleLoad");
  load.mockReturnValue({ memory: 0.96 });
  const gate = Promise.withResolvers<void>();
  hold = gate.promise;
  try {
    // Три замера при старте, постановке задач и наступлении срока.
    planner.start(state);
    jest.advanceTimersByTime(minute);
    for (const id of ["a", "b", "c"]) await create({ rule: once(start + 2 * minute) }, id);
    expect(planner.automationSlots(0)).toBe(3);
    jest.advanceTimersByTime(minute);
    expect(store.list().history).toHaveLength(2);
    expect(planner.automationSlots(0)).toBe(0);
    jest.advanceTimersByTime(3 * minute);
    expect(tick).toHaveBeenCalledTimes(1);
  } finally {
    gate.resolve();
    await planner.settled();
  }
  jest.advanceTimersByTime(1);
  await planner.settled();
  expect(tick).toHaveBeenCalledTimes(2);
  expect(store.list().history.map((run) => run.status)).toEqual(["ok", "ok", "ok"]);
  expect(jest.getTimerCount()).toBe(0);
});

test("после освобождения блокировки чата планировщик учитывает паузу и остановку сервера", async () => {
  const { state } = app;
  const task = await create({ rule: once(start + minute) });
  const rt = await state.runtimes.get(task.sessionId, root.tmp);
  state.planner.start(state);
  await rt.lock.run(async () => {
    jest.advanceTimersByTime(minute);
    await state.planner.change(state, task.id, { action: "pause", revision: task.revision });
  });
  await state.planner.settled();
  const store = state.log.planner();
  expect(store.get(task.id)?.state).toBe("paused");
  const second = await create({ rule: once(start + 2 * minute) });
  await rt.lock.run(async () => {
    jest.advanceTimersByTime(minute);
    state.planner.stop();
  });
  await state.planner.settled();
  expect(store.get(second.id)).toEqual(second);
  expect(store.list().history).toHaveLength(0);
  expect(providers.size).toBe(0);
});

test("очередь при занятых слотах не опрашивается и не считается сном", async () => {
  const { state } = app;
  const tick = spyOn(state.planner, "tick");
  for (const id of ["a", "b", "c", "d"]) {
    await create({ miss: "skip", rule: once(start + minute) }, id);
  }
  const gate = Promise.withResolvers<void>();
  hold = gate.promise;
  try {
    state.planner.start(state);
    jest.advanceTimersByTime(minute);
    expect(state.log.planner().list().history).toHaveLength(3);
    jest.advanceTimersByTime(3 * minute);
    expect(tick).toHaveBeenCalledTimes(1);
  } finally {
    gate.resolve();
  }
  await state.planner.settled();
  jest.advanceTimersByTime(1);
  await state.planner.settled();
  expect(
    state.log
      .planner()
      .list()
      .history.map((run) => run.status),
  ).toEqual(["ok", "ok", "ok", "ok"]);
  expect(jest.getTimerCount()).toBe(0);
});

test("eco будит доставку по таймеру, не просыпаясь ради занятого исполнителя", async () => {
  const { state } = app;
  const { planner } = state;
  planner.configureCapacity(state, { mode: "eco" });
  const tick = spyOn(planner, "tick");
  await create({ rule: once(start + minute) }, "first");
  const blocked = await create({ rule: once(start + 2 * minute) }, "second");
  const gate = Promise.withResolvers<void>();
  hold = gate.promise;
  try {
    planner.start(state);
    jest.advanceTimersByTime(minute);
    expect(planner.automationSlots(0)).toBe(0);
    const notice = await create({ kind: "reminder", rule: once(start + 3 * minute) }, "second");
    jest.advanceTimersByTime(minute);
    expect(tick).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(minute);
    expect(tick).toHaveBeenCalledTimes(2);
    expect(
      state.log
        .planner()
        .list()
        .history.map((r) => r.taskId),
    ).toContain(notice.id);
    expect(state.log.planner().get(blocked.id)).toEqual(blocked);
  } finally {
    gate.resolve();
    tick.mockRestore();
    await planner.settled();
  }
  jest.advanceTimersByTime(1);
  await planner.settled();
  expect(
    state.log
      .planner()
      .list()
      .history.map((r) => r.status),
  ).toEqual(["ok", "ok", "ok"]);
  expect(jest.getTimerCount()).toBe(0);
});

test.each([100, 1_000, 10_000])(
  "резерв eco пропускает %i событий в каждом чате без разбора и доставляет ближайшее напоминание",
  async (count) => {
    const { state } = app;
    const { planner, log } = state;
    const store = log.planner();
    planner.configureCapacity(state, { mode: "eco" });
    await create({ rule: once(start + minute) }, "busy");
    const notice = await create(
      { kind: "reminder", text: "Обед", rule: once(start + 3 * minute) },
      "busy",
    );
    const later = await create(
      { kind: "reminder", text: "Встреча", rule: once(start + 4 * minute) },
      "free",
    );
    const rule: ScheduledTask["rule"] = {
      type: "event",
      source: { type: "file", folder: ".", pattern: "*", recursive: false, event: "written" },
      condition: { type: "always" },
      intervalSeconds: 60,
    };
    const nextAt = start + 2 * minute;
    // Хранилище проверяет и сериализует один образец для каждого чата.
    log.transaction(() => {
      for (const target of [notice, later]) {
        store.create({ ...target, id: `${target.sessionId}-0`, rule, nextAt });
      }
    });
    {
      using db = new Database(dbPath(root.env));
      db.query(
        `WITH RECURSIVE seq(i) AS (
           VALUES(1) UNION ALL SELECT i + 1 FROM seq WHERE i + 1 < ?1
         )
         INSERT INTO planner_tasks(id, sessionId, spec, state, nextAt, revision)
         SELECT sessionId || '-' || i, sessionId, spec, state, nextAt, revision
         FROM planner_tasks CROSS JOIN seq WHERE id IN ('busy-0', 'free-0')`,
      ).run(count);
      const events = db
        .query(
          `SELECT sessionId, count(*) AS n FROM planner_tasks
           WHERE nextAt = ? AND state = 'active' AND runId IS NULL
             AND json_extract(spec, '$.rule.type') = 'event'
           GROUP BY sessionId ORDER BY sessionId`,
        )
        .all(nextAt);
      expect(events).toEqual([
        { sessionId: "busy", n: count },
        { sessionId: "free", n: count },
      ]);
    }

    const gate = Promise.withResolvers<void>();
    hold = gate.promise;
    try {
      planner.tick(state, start + minute);
      expect(planner.automationSlots(0)).toBe(0);
      const parse = spyOn(ScheduledTask, "parse");
      try {
        planner.tick(state, start + 4 * minute);
        // По кандидату из общего поиска и занятого чата, затем проверка при захвате.
        expect(parse).toHaveBeenCalledTimes(3);
        expect(parse).toHaveBeenCalledWith(expect.objectContaining({ id: later.id }));
      } finally {
        parse.mockRestore();
      }
      expect(log.records("busy").filter((r) => r.type === LUNA_NOTICE)).toMatchObject([
        { payload: { text: notice.text } },
      ]);
      expect(log.records("free").filter((r) => r.type === LUNA_NOTICE)).toEqual([]);
      expect(store.get(notice.id)?.state).toBe("done");
      expect(store.get(later.id)).toEqual(later);
    } finally {
      gate.resolve();
      await planner.settled();
    }
  },
);

test("три готовых напоминания публикуют по одному старту и итогу без разбора истории", async () => {
  const { state } = app;
  const due = Date.now() + minute;
  const ids = ["one", "two", "three"];
  for (const id of ids) await create({ kind: "reminder", text: id, rule: once(due) }, id);
  const starts: string[] = [];
  const finishes: string[] = [];
  const off = state.manager.onChange((run) => {
    if (run.status === "running") starts.push(run.sessionId);
    if (run.finished !== null) finishes.push(run.sessionId);
  });
  const history = spyOn(state.log, "hasConversation");
  const published: string[] = [];
  const unsubscribe = state.status.subscribe((event) => {
    if (event.event === "planner_changed" && event.finished) published.push(event.finished);
  });
  state.planner.start(state);
  const rearm = spyOn(state.planner, "arm");
  try {
    jest.advanceTimersByTime(minute);
    await state.planner.settled();
    expect(starts.sort()).toEqual([...ids].sort());
    expect(finishes.sort()).toEqual([...ids].sort());
    expect(published.sort()).toEqual([...ids].sort());
    expect(history).toHaveBeenCalledTimes(3);
    // После захвата и после завершения всей пачки.
    expect(rearm).toHaveBeenCalledTimes(2);
    for (const id of ids) expect(state.status.row(id)?.status).toBe("done");
    expect(state.log.planner().list().history).toHaveLength(3);
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    rearm.mockRestore();
    unsubscribe();
    history.mockRestore();
    off();
  }
});
