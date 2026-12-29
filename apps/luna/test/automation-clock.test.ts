import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { join } from "node:path";
import { AutomationRunner, AutomationRuns, AutomationWaits } from "@luna/core";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import { AutomationClock, type Wake } from "../src/server/automation/clock.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

const start = Date.parse("2026-11-01T04:00Z");
const hour = 3_600_000;
const zone = "America/New_York";
let root: ReturnType<typeof makeEnv>;
let db: Database;
let waits: AutomationWaits;
let clock: AutomationClock;
let app: LunaApp;
let built: string[];
let received: Wake[];

function open() {
  db = new Database(join(root.tmp, "wakes.db"), { create: true });
  waits = new AutomationWaits(db);
  clock = new AutomationClock(waits);
}

beforeEach(() => {
  root = makeEnv("automation-clock-");
  built = [];
  received = [];
  app = makeApp(root.env, { built });
  jest.useFakeTimers({ now: start });
  open();
});

afterEach(async () => {
  app.state.planner.stop();
  jest.useRealTimers();
  await shutdown(app);
  db.close();
  cleanup(root.tmp);
});

function attach(active = () => 0) {
  const { state } = app;
  state.planner.setAutomationClock(state, {
    clock,
    active,
    accept: (batch) => {
      received.push(...batch);
    },
  });
  state.planner.start(state);
  return state.planner;
}

test("100 спящих схем, сон на трёх сроках и повтор местного часа", () => {
  for (let i = 0; i < 97; i++) {
    clock.schedule({ id: String(i), rule: { type: "delay", seconds: 86400 } }, start);
  }
  for (const miss of ["skip", "once", "queue"] as const) {
    clock.schedule({ id: miss, rule: { type: "cron", cron: "30 * * * *" }, zone, miss }, start);
  }
  const planner = attach();
  const timers = jest.getTimerCount();
  jest.advanceTimersByTime(20 * 60_000);
  expect(received).toEqual([]);
  jest.setSystemTime(Date.parse("2026-11-01T06:45Z"));
  planner.checkClock(app.state);
  jest.advanceTimersByTime(1);
  const skipped = received.filter((w) => w.id === "skip");
  const once = received.filter((w) => w.id === "once");
  const catchUp = received.filter((w) => w.id === "queue");
  expect([timers, skipped.length, once.length, catchUp.length]).toEqual([1, 0, 1, 3]);
  expect(catchUp.map((w) => w.at)).toEqual([
    Date.parse("2026-11-01T04:30Z"),
    Date.parse("2026-11-01T05:30Z"),
    Date.parse("2026-11-01T06:30Z"),
  ]);
  expect(once[0]?.at).toBe(Date.parse("2026-11-01T04:30Z"));
  expect(clock.nextWake(Date.now())).toBe(Date.parse("2026-11-01T07:30Z"));
  expect(jest.getTimerCount()).toBe(1);
  expect(built).toEqual([]);
});

test("секунды от подтверждения, точное срабатывание, без дрейфа и дубля при откате", () => {
  const planner = attach();
  const confirmed = start + 21_345;
  jest.setSystemTime(confirmed);
  clock.schedule({ id: "one", rule: { type: "delay", seconds: 7 } }, confirmed);
  clock.schedule({ id: "many", rule: { type: "interval", seconds: 10 } }, confirmed);
  planner.arm(app.state);
  jest.advanceTimersByTime(6999);
  expect(received).toEqual([]);
  jest.advanceTimersByTime(1);
  expect(received).toEqual([{ id: "one", kind: "schedule", at: confirmed + 7000 }]);
  jest.setSystemTime(confirmed + 37_999);
  planner.wake(app.state);
  expect(received[1]?.at).toBe(confirmed + 10_000);
  expect(clock.nextWake(Date.now())).toBe(confirmed + 40_000);
  jest.setSystemTime(start);
  planner.checkClock(app.state);
  jest.advanceTimersByTime(61_344);
  expect(received).toHaveLength(2);
  jest.advanceTimersByTime(1);
  expect(received[2]?.at).toBe(confirmed + 40_000);
  planner.stop();
  planner.wake(app.state);
  expect(jest.getTimerCount()).toBe(0);
});

test("календарь пропускает отсутствующий час, замена зоны и пауза переживают рестарт", () => {
  const before = Date.parse("2027-03-14T05:00Z");
  const calendar = { id: "cal", rule: { type: "repeat" as const, time: "02:30", days: [0] } };
  clock.schedule({ ...calendar, zone }, before);
  expect(clock.nextWake(before)).toBe(Date.parse("2027-03-21T06:30Z"));
  clock.schedule({ ...calendar, zone: "Europe/Moscow" }, before);
  const at = Date.parse("2027-03-20T23:30Z");
  expect(clock.nextWake(before)).toBe(at);
  waits.pause("cal");
  db.close();
  open();
  expect(clock.nextWake(before)).toBeNull();
  expect(clock.dispatchDue(at + hour, 3)).toEqual([]);
  waits.resume("cal", at + hour);
  expect(clock.dispatchDue(at + hour, 3)).toEqual([{ id: "cal", kind: "schedule", at }]);
  expect(clock.nextWake(at + hour)).toBe(Date.parse("2027-03-27T23:30Z"));
});

test("ограниченная очередь сохраняет позицию и остаток лимита, пропускает вперёд новое ожидание", () => {
  const now = start + 10 * hour;
  clock.schedule(
    { id: "q", rule: { type: "interval", seconds: 3600 }, miss: "queue", queueLimit: 3 },
    start,
  );
  expect(clock.dispatchDue(now, 0)).toEqual([]);
  expect(clock.dispatchDue(now, 1).map((w) => w.at)).toEqual([start + hour]);
  db.close();
  open();
  waits.enqueue({ id: "new", kind: "wait", at: now });
  expect(clock.dispatchDue(now, 1).map((w) => w.id)).toEqual(["new"]);
  expect(clock.dispatchDue(now, 5).map((w) => w.at)).toEqual([start + 2 * hour, start + 3 * hour]);
  expect(clock.nextWake(now)).toBe(start + 11 * hour);
  expect(clock.dispatchDue(now, 1)).toEqual([]);
});

test("продлённая аренда зависшего шага будит сервер без свободных слотов и других сроков", () => {
  waits.enqueue({ id: "step", kind: "lease", at: start + 1000 });
  const planner = attach(() => 3);
  waits.enqueue({ id: "step", kind: "lease", at: start + 5000 });
  planner.arm(app.state);
  expect(jest.getTimerCount()).toBe(1);
  jest.advanceTimersByTime(4999);
  expect(received).toEqual([]);
  jest.advanceTimersByTime(1);
  expect(received).toEqual([{ id: "step", kind: "lease", at: start + 5000 }]);
  expect(jest.getTimerCount()).toBe(0);
});

test("истечение единственной аренды runner возвращает зависший шаг в ready без копии срока", () => {
  const log = app.state.log;
  const runs = log.automationStore((connection) => new AutomationRuns(connection));
  const runner = new AutomationRunner(runs, {
    now: () => Date.now(),
    leaseMs: 5000,
    authorize: () => true,
  });
  runner.start(
    {
      runId: "r",
      automationId: "a",
      version: 1,
      grantId: "g",
      grantRevision: 1,
      sessionId: "chat",
      trigger: { type: "manual", nodeId: "start" },
    },
    [{ stepId: "s", nodeId: "read", input: { id: "1", fields: {} } }],
  );
  const lease = runner.claim(start, "lost");
  if (!lease) throw Error("Нет аренды");
  clock = new AutomationClock(
    log.automationStore((connection) => new AutomationWaits(connection)),
    {
      nextExpiry: () => runs.nextExpiry(),
      recover: (now) => runner.recover(now),
    },
  );
  const planner = attach(() => 3);
  expect(jest.getTimerCount()).toBe(1);
  jest.advanceTimersByTime(2000);
  expect(runner.renew(lease)).toBe(start + 7000);
  planner.arm(app.state);
  jest.advanceTimersByTime(4999);
  expect(runs.step("r", "s")?.status).toBe("running");
  jest.advanceTimersByTime(1);
  expect(runs.step("r", "s")?.status).toBe("ready");
  expect(lease.signal.aborted).toBe(true);
  expect(jest.getTimerCount()).toBe(0);
});

test("заблокированные шаги не опрашиваются, доставка и аренда сохраняют таймер", () => {
  let active = 3;
  for (const kind of ["retry", "wait", "delivery", "lease"] as const) {
    waits.enqueue({
      id: kind,
      kind,
      at: start + (kind === "lease" ? 3000 : kind === "delivery" ? 2000 : 1000),
    });
  }
  const planner = attach(() => active);
  jest.advanceTimersToNextTimer();
  expect(Date.now()).toBe(start + 2000);
  expect(received.map((w) => w.kind)).toEqual(["delivery"]);
  jest.advanceTimersToNextTimer();
  expect(received.map((w) => w.kind)).toEqual(["delivery", "lease"]);
  expect(jest.getTimerCount()).toBe(0);
  active = 2;
  planner.arm(app.state);
  jest.advanceTimersToNextTimer();
  expect(received[2]?.kind).toBe("retry");
  jest.advanceTimersToNextTimer();
  expect(received[3]?.kind).toBe("wait");
  planner.wake(app.state);
  expect(received).toHaveLength(4);
  expect(jest.getTimerCount()).toBe(0);
});

test("ошибка фиксации продолжения откатывает выдачу, после рестарта срок принимается один раз", () => {
  db.run("CREATE TABLE resumed(id TEXT PRIMARY KEY)");
  waits.enqueue({ id: "once", kind: "wait", at: start });
  expect(() =>
    clock.dispatchDue(start, 1, (batch) => {
      db.query("INSERT INTO resumed VALUES (?)").run(batch[0]?.id ?? "");
      throw Error("rollback");
    }),
  ).toThrow("rollback");
  expect(db.query("SELECT * FROM resumed").all()).toEqual([]);
  db.close();
  open();
  expect(clock.dispatchDue(start + hour, 1)).toEqual([{ id: "once", kind: "wait", at: start }]);
  expect(clock.dispatchDue(start + hour, 1)).toEqual([]);
});

test("секунды и лимит очереди проверяются до замены действующего срока", () => {
  clock.schedule({ id: "active", rule: { type: "interval", seconds: 3 } }, start);
  for (const invalid of [0, -1, 1.2, Infinity, NaN, Number.MAX_SAFE_INTEGER]) {
    expect(() =>
      clock.schedule({ id: "active", rule: { type: "interval", seconds: invalid } }, start),
    ).toThrow();
  }
  expect(() =>
    clock.schedule({ id: "active", rule: { type: "delay", seconds: 1 }, queueLimit: 0 }, start),
  ).toThrow();
  expect(clock.nextWake(start)).toBe(start + 3000);
  waits.cancel("active", "schedule");
  expect(clock.nextWake(start)).toBeNull();
});

test("общий таймер сохраняет лёгкое напоминание D9.3 за тяжёлым поручением и аренду", async () => {
  const { state } = app;
  const rt = await state.runtimes.get("chat", root.tmp);
  const common = {
    title: "Тест",
    text: "Текст",
    zone: "UTC",
    notify: false,
    miss: "once",
  } as const;
  const heavy = state.planner.create(
    state,
    rt,
    { ...common, kind: "agent", rule: { type: "once", date: "2026-11-01", time: "04:00:01" } },
    "manual",
  );
  const reminder = state.planner.create(
    state,
    rt,
    { ...common, kind: "reminder", rule: { type: "once", date: "2026-11-01", time: "04:00:02" } },
    "manual",
  );
  const shared = state.log.automationStore((connection) => new AutomationWaits(connection));
  shared.enqueue({ id: "expire", kind: "lease", at: start + 3000 });
  clock = new AutomationClock(shared);
  let active = 3;
  const planner = attach(() => active);
  expect(jest.getTimerCount()).toBe(1);
  jest.advanceTimersToNextTimer();
  expect(Date.now()).toBe(start + 2000);
  await planner.settled();
  expect(state.log.planner().get(reminder.id)?.state).toBe("done");
  expect(state.log.planner().get(heavy.id)?.state).toBe("active");
  jest.advanceTimersToNextTimer();
  expect(received.map((w) => w.kind)).toEqual(["lease"]);
  expect(jest.getTimerCount()).toBe(0);
  active = 2;
  planner.arm(state);
  jest.advanceTimersToNextTimer();
  await planner.settled();
  expect(state.log.planner().get(heavy.id)?.state).toBe("done");
});

test("готовый локальный баннер не ждёт освобождения тяжёлого слота", async () => {
  const { state } = app;
  const rt = await state.runtimes.get("notice", root.tmp);
  const task = state.planner.create(
    state,
    rt,
    {
      title: "Уведомление",
      text: "Готово",
      kind: "reminder",
      zone: "UTC",
      notify: true,
      miss: "once",
      rule: { type: "once", date: "2026-11-01", time: "04:00:01" },
    },
    "manual",
  );
  const planner = attach(() => 3);
  jest.advanceTimersByTime(1000);
  await planner.settled();
  expect(state.log.planner().get(task.id)?.state).toBe("done");
  expect(state.log.planner().list().history[0]?.status).toBe("ok");
  expect(jest.getTimerCount()).toBe(0);
});

test("простой без свободных слотов не равен сну, skip срабатывает при освобождении", () => {
  let active = 3;
  clock.schedule({ id: "due", rule: { type: "delay", seconds: 1 }, miss: "skip" }, start);
  const planner = attach(() => active);
  expect(jest.getTimerCount()).toBe(0);
  jest.advanceTimersByTime(65_000);
  active = 2;
  planner.arm(app.state);
  jest.advanceTimersToNextTimer();
  expect(received).toEqual([{ id: "due", kind: "schedule", at: start + 1000 }]);
});

test("свежий срок имеет приоритет и перед первой порцией накопившихся запусков", () => {
  clock.schedule({ id: "old", rule: { type: "interval", seconds: 1 }, miss: "queue" }, start);
  const now = start + hour;
  waits.enqueue({ id: "live", kind: "wait", at: now });
  expect(clock.dispatchDue(now, 1).map((w) => w.id)).toEqual(["live"]);
  expect(clock.dispatchDue(now, 100).map((w) => w.at)).toEqual(
    Array.from({ length: 50 }, (_, i) => start + (i + 1) * 1000),
  );
  expect(clock.nextWake(now)).toBe(now + 1000);
});

test("после паузы skip пропускает только пропущенные сроки своего расписания", () => {
  clock.schedule({ id: "s", rule: { type: "interval", seconds: 10 }, miss: "skip" }, start);
  const planner = attach();
  waits.pause("s");
  planner.arm(app.state);
  expect(jest.getTimerCount()).toBe(0);
  jest.advanceTimersByTime(35_000);
  waits.resume("s", Date.now());
  planner.arm(app.state);
  jest.advanceTimersByTime(5000);
  expect(received.map((w) => w.at)).toEqual([start + 40_000]);
});

test("неизвестный формат записи останавливает открытие очереди без потери срока", () => {
  waits.enqueue({ id: "future", kind: "group", at: start });
  db.run("UPDATE automation_wakes SET schemaVersion=2");
  expect(() => new AutomationWaits(db)).toThrow(/верси/i);
  expect(db.query("SELECT id,at,schemaVersion FROM automation_wakes").get()).toEqual({
    id: "future",
    at: start,
    schemaVersion: 2,
  });
});
test("skip keeps today's exact interval boundary after sleeping through earlier ticks", () => {
  clock.schedule({ id: "work", rule: { type: "interval", seconds: 10 }, miss: "skip" }, start);
  expect(clock.dispatchDue(start + 30000, 1)).toEqual([
    { id: "work", kind: "schedule", at: start + 30000 },
  ]);
  expect(clock.nextWake(start + 30000)).toBe(start + 40000);
});
test("retry wake persists with only the runner checkpoint, no second wake row", () => {
  const runs = new AutomationRuns(db);
  const runner = new AutomationRunner(runs, { now: Date.now, authorize: () => true });
  runner.start(
    {
      runId: "retry",
      sessionId: "chat",
      automationId: "r",
      version: 1,
      grantId: "g",
      grantRevision: 1,
      trigger: { type: "manual", nodeId: "t" },
    },
    [{ stepId: "a", nodeId: "read", input: { id: "i", fields: {} } }],
  );
  const lease = runner.claim(start, "w");
  if (!lease) throw Error("lease");
  runner.commitStep(lease, {
    status: "waiting",
    reason: "retry",
    wakeAt: start + 1000,
    continuation: { data: null },
  });
  clock = new AutomationClock(waits, {
    nextExpiry: () => runs.nextExpiry(),
    recover: (now) => runner.recover(now),
    steps: runs,
  });
  expect(clock.nextWake(start)).toBe(start + 1000);
  expect(clock.nextWake(start, 0)).toBeNull();
  jest.setSystemTime(start + 1000);
  const batch = clock.dispatchDue(start + 1000, 1, (entries) => {
    for (const w of entries) expect(runner.wake(JSON.parse(w.id))).toBe(true);
  });
  expect(batch[0]?.kind).toBe("retry");
  expect(clock.nextWake(start + 1000)).toBeNull();
});
