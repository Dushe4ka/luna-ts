import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog, initPlannerSchema, type PlannerStore, toAbsPath } from "@luna/core";
import { ScheduledTask, ScheduleRun } from "@luna/protocol";
import { AutomationCutover } from "../src/store/automation-cutover.ts";

const wd = toAbsPath(tmpdir());
const at = 1_800_000_000_123;
const logs = new Set<EventLog>();
let dir: string | undefined;

function open(path = ":memory:") {
  const log = new EventLog(path);
  logs.add(log);
  return log;
}

function file() {
  dir = mkdtempSync(join(tmpdir(), "luna-planner-"));
  return join(dir, "luna.db");
}

afterEach(() => {
  for (const log of logs) log.close();
  logs.clear();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function task(sessionId: string, id = "check"): ScheduledTask {
  return {
    id,
    sessionId,
    title: "Проверка",
    text: "Проверь сборку",
    rule: { type: "repeat", days: [0, 2], time: "09:15" },
    zone: "Europe/Moscow",
    miss: "once",
    notify: false,
    project: "demo",
    profile: "default",
    access: "read",
    state: "active",
    nextAt: at,
    revision: 1,
    running: false,
  };
}

function read(store: PlannerStore, id: string) {
  const value = store.get(id);
  if (!value) throw new Error("missing task");
  return value;
}

test("only due active tasks are returned in stable, limited batches", () => {
  const log = open();
  const store = log.planner();
  const sid = log.create(wd);
  expect(store.nextDue()).toBeNull();
  for (const state of ["draft", "paused", "done"] as const) {
    const inactive = { ...task(sid, state), state, nextAt: at - 1 };
    store.create(inactive);
    expect(store.claim({ ...inactive, state: "active" }, null, at)).toBeNull();
  }
  const a = task(sid, "a");
  const b = task(sid, "b");
  const later = { ...task(log.create(wd), "later"), nextAt: at + 1 };
  for (const item of [later, b, a]) store.create(item);
  expect(store.nextDue()).toBe(at);
  expect(store.due(at - 1, 10)).toEqual([]);
  expect(store.due(at, 1)).toEqual([a]);
  expect(store.due(at, 10)).toEqual([a]);
  expect(store.due(at + 1, 2)).toEqual([a, later]);
});

test("manual and automatic claims exclude each other across connections for a whole session", () => {
  const path = file();
  const log = open(path);
  const a = log.planner();
  const b = open(path).planner();
  const first = task(log.create(wd), "first");
  const sibling = task(first.sessionId, "second");
  const other = { ...task(log.create(wd), "third"), nextAt: at + 1 };
  for (const item of [first, sibling, other]) a.create(item);
  const manual = a.claimNow(sibling, at - 1);
  if (!manual) throw new Error("missing manual run");
  expect(b.claim(first, null, at)).toBeNull();
  expect(b.claimNow(first, at)).toBeNull();
  expect(b.nextDue()).toBe(at + 1);
  expect(b.due(at + 1, 1)).toEqual([other]);
  const automatic = b.claim(other, null, at + 1);
  if (!automatic) throw new Error("missing automatic run");
  expect(a.nextDue()).toBeNull();
  expect(a.due(at + 1, 5)).toEqual([]);
  a.finish(manual.id, "ok", "");
  expect(b.nextDue()).toBe(at);
  expect(b.due(at + 1, 5)).toEqual([first]);
  const run = b.claim(first, at + 2, at + 1);
  if (!run) throw new Error("missing first run");
  const current = read(a, sibling.id);
  expect(a.claimNow(current, at)).toBeNull();
  expect(a.claim(current, null, at)).toBeNull();
  expect(a.nextDue()).toBeNull();
  b.finish(run.id, "ok", "");
  expect(a.due(at + 2, 5)).toEqual([current]);
  expect(b.list().history).toHaveLength(3);
});

test("manual runs preserve recurring schedules, consume one-shots and record actual time", () => {
  const log = open();
  const store = log.planner();
  const sid = log.create(wd);
  for (const state of ["active", "paused"] as const) {
    for (const rule of [
      task(sid).rule,
      { type: "cron", cron: "0 9 * * *" },
      { type: "once", date: "2027-01-15", time: "11:00" },
    ] as const) {
      const item = {
        ...task(sid, state + rule.type),
        rule,
        state,
        nextAt: state === "paused" ? null : at,
      };
      store.create(item);
      const run = store.claimNow(item, at - 100);
      if (!run) throw new Error("missing manual run");
      expect(run).toMatchObject({ at: at - 100, status: "running" });
      expect(store.get(item.id)).toMatchObject({ state, running: true });
      store.finish(run.id, "ok", "");
      expect(store.get(item.id)).toMatchObject({
        running: false,
        state: rule.type === "once" ? "done" : state,
        nextAt: rule.type === "once" ? null : item.nextAt,
      });
      expect(store.claimNow(item, at)).toBeNull();
    }
  }
  expect(store.count()).toBe(4);
  for (const state of ["draft", "done"] as const) {
    const item = { ...task(sid, state), state };
    store.create(item);
    expect(store.claimNow(item, at)).toBeNull();
    expect(store.claimNow({ ...item, state: "active" }, at)).toBeNull();
  }
});

test("recovery checks the recorded owner even when the wall clock moves backwards", () => {
  const path = file();
  const log = open(path);
  const live = task(log.create(wd), "live");
  const paused: ScheduledTask = {
    ...task(log.create(wd), "paused"),
    state: "paused",
    nextAt: null,
  };
  const store = log.planner();
  store.create(live);
  store.create(paused);
  const auto = store.claim(live, at + 1, at);
  const manual = store.claimNow(paused, Number.MAX_SAFE_INTEGER);
  if (!auto || !manual) throw new Error("missing runs");
  const peer = open(path).planner();
  const checked = new Set<number>();
  peer.recoverAbandoned((pid) => {
    checked.add(pid);
    return true;
  });
  expect([...checked]).toEqual([process.pid]);
  expect(store.get(live.id)?.running).toBe(true);
  expect(store.get(paused.id)?.running).toBe(true);
  const raw = new Database(path);
  try {
    raw.query("UPDATE planner_runs SET pid = ? WHERE id = ?").run(process.pid + 1, manual.id);
  } finally {
    raw.close();
  }
  peer.recoverAbandoned((pid) => pid === process.pid);
  expect(store.get(live.id)?.running).toBe(true);
  expect(store.get(paused.id)).toMatchObject({ running: false, state: "paused", nextAt: null });
  store.finish(manual.id, "ok", "late");
  expect(store.list().history[0]).toMatchObject({ id: manual.id, status: "error" });
  peer.recoverAbandoned(() => false);
  expect(store.nextDue()).toBe(at + 1);
  expect(store.due(at, 1)).toEqual([]);
});

test("новая БД сразу получает все поля доставки без ALTER и миграции задач", () => {
  const db = new Database(":memory:");
  try {
    db.run("CREATE TABLE sessions(id TEXT PRIMARY KEY)");
    const run = spyOn(db, "run");
    try {
      db.transaction(() => initPlannerSchema(db)).immediate();
      const migrations = run.mock.calls.filter(([sql]) =>
        /^\s*(ALTER TABLE planner_runs|UPDATE planner_tasks SET spec)/i.test(sql),
      );
      expect(migrations).toEqual([]);
    } finally {
      run.mockRestore();
    }
    db.run(`INSERT INTO planner_runs(id,taskId,sessionId,title,project,profile,at,startedAt,status,detail)
      VALUES ('r','t','chat','Итог','demo','default',1,1,'ok','')`);
    expect(
      db.query("SELECT delivery,recipient,telegram,attempt,body FROM planner_runs").get(),
    ).toEqual({
      delivery: "local",
      recipient: null,
      telegram: null,
      attempt: 0,
      body: null,
    });
  } finally {
    db.close();
  }
});

test("старая БД только с задачами получает локальную доставку без перезаписи адресата", () => {
  const path = file();
  const db = new Database(path, { create: true });
  try {
    db.run(`CREATE TABLE planner_tasks(
      id TEXT PRIMARY KEY, sessionId TEXT NOT NULL, spec TEXT NOT NULL,
      state TEXT NOT NULL, nextAt INTEGER, revision INTEGER NOT NULL, runId TEXT)`);
    const add = db.query("INSERT INTO planner_tasks VALUES (?, 'chat', ?, 'active', 10, 5, NULL)");
    const { title, text, rule, zone, miss, notify, project, profile, access } = task("chat");
    const spec = { title, text, rule, zone, miss, notify, project, profile, access };
    add.run("old", JSON.stringify(spec));
    add.run("other", JSON.stringify({ ...spec, delivery: "telegram", origin: "telegram" }));
    add.run("broken", "{");
  } finally {
    db.close();
  }
  for (const store of [open(path).planner(), open(path).planner()]) {
    expect(store.get("old")).toMatchObject({
      delivery: "local",
      origin: "local",
      nextAt: 10,
      revision: 5,
      notify: false,
    });
    expect(store.get("other")).toMatchObject({ delivery: "telegram", origin: "telegram" });
  }
});

test.each(["body", "delivery", "planner_runs"])(
  "восстановление %s сохраняет pending, адреса и работу триггеров",
  (missing) => {
    const path = file();
    const log = open(path);
    const store = log.planner();
    const sid = log.create(wd);
    const binding = { id: "paired", version: 3, projectKey: "project", threadId: 42 };
    const event: ScheduledTask = {
      ...task(sid, "event"),
      rule: {
        type: "event",
        source: { type: "signal", name: "сборка" },
        condition: { type: "always" },
        intervalSeconds: 60,
      },
    };
    const addressed: ScheduledTask = { ...event, id: "addressed", delivery: "both", binding };
    for (const item of [addressed, event]) {
      store.create(item);
      const run = store.claim(item, at, at);
      if (!run) throw Error("missing run");
      expect(store.checkpoint(item.id, run.id, "cursor")).toBeTrue();
      expect(store.stageEvent(item.id, run.id, "match")).toBeTrue();
      store.quiet(run.id);
    }
    const calendar = task(sid, "calendar");
    const telegram: ScheduledTask = { ...task(sid, "telegram"), delivery: "telegram", binding };
    store.create(calendar);
    store.create(telegram);
    log.close();
    logs.delete(log);

    const db = new Database(path);
    try {
      if (missing === "planner_runs") db.run("DROP TABLE planner_runs");
      else {
        db.run(`ALTER TABLE planner_runs DROP COLUMN ${missing}`);
        db.run(`DROP TRIGGER finish_planner_run;
          CREATE TRIGGER finish_planner_run AFTER UPDATE OF status ON planner_runs
          BEGIN SELECT RAISE(ABORT, 'legacy trigger'); END`);
      }
    } finally {
      db.close();
    }

    const restored = open(path).planner();
    const saved = { cursor: "cursor", pending: "match" };
    for (const item of [addressed, event]) {
      expect(restored.eventRecord(item.id)).toEqual(saved);
      expect(restored.get(item.id)).toEqual(item);
    }
    expect(restored.get(telegram.id)).toEqual(telegram);
    expect(restored.get(calendar.id)).toEqual(
      missing === "body" ? calendar : { ...calendar, delivery: "local", origin: "local" },
    );
    expect(restored.update({ ...addressed, title: "Новое имя" })).toBeTrue();
    expect(restored.eventRecord(addressed.id)).toEqual(saved);
    expect(restored.update({ ...read(restored, addressed.id), text: "Новое действие" })).toBeTrue();
    expect(restored.eventRecord(addressed.id)).toEqual({ cursor: "cursor", pending: null });
    const run = restored.claim(read(restored, event.id), null, at);
    if (!run) throw Error("missing restored run");
    restored.finish(run.id, "ok", "");
    expect(restored.get(event.id)).toMatchObject({ running: false, state: "active" });
    expect(open(path).planner().eventRecord(event.id)).toEqual(saved);
  },
);

test("утрата delivery не превращает запись в журнале в квитанцию чата", () => {
  const path = file();
  const log = open(path);
  const store = log.planner();
  const item: ScheduledTask = { ...task(log.create(wd)), kind: "agent", delivery: "journal" };
  store.create(item);
  const run = store.claimNow(item, at);
  if (!run) throw Error("missing run");
  store.finish(run.id, "ok", "готово");
  expect(store.list().history[0]?.deliveries).toEqual({ journal: "sent" });
  // Текущий маршрут задачи не подтверждает доставку прошлого запуска.
  expect(store.update({ ...read(store, item.id), delivery: "local" })).toBeTrue();
  log.close();
  logs.delete(log);

  using db = new Database(path);
  db.run("ALTER TABLE planner_runs DROP COLUMN delivery");
  const restored = open(path).planner();
  const past = restored.list().history[0];
  expect(past).toMatchObject({ id: run.id, status: "ok", detail: "готово" });
  expect(past?.deliveries).toStrictEqual({});
  const route = db.query("SELECT delivery FROM planner_runs WHERE id = ?");
  expect(route.get(run.id)).toEqual({ delivery: "unknown" });

  const next = restored.claimNow(read(restored, item.id), at + 1);
  if (!next) throw Error("missing new run");
  restored.finish(next.id, "ok", "новый итог");
  const history = open(path).planner().list().history;
  expect(history[0]?.deliveries).toEqual({ local: "sent" });
  expect(history[1]).toEqual(past);
  expect(ScheduleRun.parse(history[1]).deliveries).toStrictEqual({});
  expect(route.get(run.id)).toEqual({ delivery: "unknown" });
});

test.each([
  "telegram",
  "delivery",
  "telegram и delivery",
  "telegram и body",
  "telegram и attempt",
  "telegram и attempt и body",
])("утрата %s не подменяет исход Telegram локальным успехом", (missing) => {
  const path = file();
  const log = open(path);
  const store = log.planner();
  const sid = log.create(wd);
  const binding = { id: "paired", version: 3, projectKey: "project" };
  const item: ScheduledTask = { ...task(sid), delivery: "telegram", binding };
  store.create(item);
  const run = store.claimNow(item, at);
  if (!run) throw Error("missing run");
  store.finish(run.id, "ok", "готово", { body: "итог" });
  store.delivered(run.id, 1, "failed");
  expect(store.retry(run.id, 1)).toBeTrue();
  const telegram = missing === "delivery" ? "failed" : "unknown";
  store.delivered(run.id, 2, telegram);
  log.close();
  logs.delete(log);

  using db = new Database(path);
  if (missing.includes("telegram")) {
    db.run("DROP INDEX planner_sending; DROP INDEX planner_revocable_runs");
    db.run("ALTER TABLE planner_runs DROP COLUMN telegram");
  }
  if (missing.includes("delivery")) db.run("ALTER TABLE planner_runs DROP COLUMN delivery");

  if (missing.includes("body")) db.run("ALTER TABLE planner_runs DROP COLUMN body");
  if (missing.includes("attempt")) db.run("ALTER TABLE planner_runs DROP COLUMN attempt");
  const attempt = missing.includes("attempt") ? 0 : 2;
  const reopened = open(path);
  const restored = reopened.planner();
  const cutover = reopened.automationStore((db) => new AutomationCutover(db));
  if (telegram === "unknown") {
    expect(() => cutover.assertIdle(item.id)).toThrow("legacy_busy");
    expect(cutover.deliveries(item.id, 0)).toEqual([{ runId: run.id, telegram, attempt }]);
  }
  expect(restored.finish(run.id, "ok", "", { body: "повтор" })).toBeFalse();
  restored.recoverAbandoned(() => false);
  expect(restored.list().history[0]?.deliveries).toEqual({ telegram, attempt });
  if (missing.includes("body") || attempt === 0) {
    expect(restored.retryable(run.id, attempt)).toBeNull();
    expect(restored.retry(run.id, attempt)).toBeFalse();
  } else {
    expect(restored.retryable(run.id, attempt)).toEqual({ taskId: item.id, binding, text: "итог" });
  }
  if (telegram === "unknown") {
    expect(restored.resolveUnknown(sid, run.id, 1, "verified", item.id)).toBeFalse();
    expect(restored.resolveUnknown(sid, run.id, attempt, "abandon", item.id)).toBeTrue();
    expect(open(path).planner().retry(run.id, attempt)).toBeFalse();
  }
  expect(cutover.deliveries(item.id, 0)).toEqual([]);
  expect(() => cutover.assertIdle(item.id)).not.toThrow();
});

test("утрата planner_runs ставит на паузу только захваченную задачу и освобождает чат", () => {
  const path = file();
  const log = open(path);
  const store = log.planner();
  const sid = log.create(wd);
  const item = task(sid);
  const sibling = { ...task(sid, "sibling"), nextAt: at + 2, delivery: "local" as const };
  store.create(item);
  store.create(sibling);
  const lost = store.claim(item, at + 1, at);
  if (!lost) throw Error("missing run");
  const stale = { ...read(store, item.id), running: false };
  const signal: ScheduledTask = {
    ...task(log.create(wd), "signal"),
    rule: {
      type: "event",
      source: { type: "signal", name: "сборка" },
      condition: { type: "always" },
      intervalSeconds: 60,
    },
  };
  store.create(signal);
  expect(store.emitEvent(signal.id, signal.sessionId, "1", "готово", at, "сборка")).toBeTrue();
  const check = store.claim(signal, null, at);
  if (!check) throw Error("missing signal run");
  log.close();
  logs.delete(log);
  using db = new Database(path);
  db.run("DROP TABLE planner_runs");

  const restored = open(path).planner();
  const paused = read(restored, item.id);
  expect(paused).toMatchObject({
    state: "paused",
    nextAt: null,
    running: false,
    revision: stale.revision + 1,
  });
  expect(restored.claim(stale, null, at + 1)).toBeNull();
  expect(restored.claimNow(stale, at + 1)).toBeNull();
  expect(restored.update(stale)).toBeFalse();
  expect(restored.get(signal.id)).toMatchObject({ state: "paused", running: false, nextAt: null });
  expect(restored.ackSignals(signal.id, check.id, ["1"], at)).toBeFalse();
  expect(restored.eventSignals(signal.id)).toEqual([{ id: "1", text: "готово" }]);
  expect(restored.due(at + 2, 10)).toEqual([sibling]);
  const next = restored.claim(sibling, null, at + 2);
  if (!next) throw Error("missing sibling run");
  const peer = open(path).planner();
  expect(peer.finish(lost.id, "ok", "", { body: "поздний ответ" })).toBeFalse();
  expect(peer.get(sibling.id)?.running).toBeTrue();
  peer.finish(next.id, "ok", "");
  expect(peer.get(item.id)).toEqual(paused);
  expect(peer.nextDue()).toBeNull();
  expect(peer.list().history.map((r) => r.id)).toEqual([next.id]);
});

test.each(["delivery TEXT DEFAULT 'local'", "recipient TEXT"])(
  "незавершённая миграция planner_runs с полем %s сохраняет попытку и историю",
  (field) => {
    const path = file();
    const db = new Database(path, { create: true });
    try {
      db.run(`CREATE TABLE planner_runs(
        id TEXT PRIMARY KEY, taskId TEXT, sessionId TEXT, title TEXT, project TEXT,
        profile TEXT, at INTEGER, startedAt INTEGER, status TEXT, detail TEXT,
        ${field}, telegram TEXT, attempt INTEGER NOT NULL DEFAULT 0)`);
      db.run(`INSERT INTO planner_runs(id,taskId,sessionId,title,project,profile,at,startedAt,
        status,detail,telegram,attempt) VALUES ('old','t','chat','Итог','demo','default',1,1,
        'ok','готово','failed',3)`);
    } finally {
      db.close();
    }
    const log = open(path);
    const store = log.planner();
    const item = task(log.create(wd));
    store.create(item);
    const run = store.claim(item, null, at);
    if (!run) throw Error("missing run");
    store.finish(run.id, "ok", "");
    expect(open(path).planner().list().history).toMatchObject([
      { id: run.id, status: "ok" },
      { id: "old", detail: "готово", deliveries: { telegram: "failed", attempt: 3 } },
    ]);
  },
);

test("legacy runs without an owner survive migration and the old finish trigger is replaced", () => {
  const path = file();
  const db = new Database(path, { create: true });
  try {
    db.run(`CREATE TABLE planner_runs(
      id TEXT PRIMARY KEY, taskId TEXT, sessionId TEXT, title TEXT, project TEXT,
      profile TEXT, at INTEGER, startedAt INTEGER, status TEXT, detail TEXT)`);
    db.run(`INSERT INTO planner_runs VALUES
      ('old', 'task', 'chat', 'task', 'demo', 'default', 1, 1, 'running', ''),
      ('past', 'task', 'chat', 'task', 'demo', 'default', 0, 0, 'ok', 'done')`);
    db.run(`CREATE TRIGGER finish_planner_run AFTER UPDATE OF status ON planner_runs
      BEGIN SELECT RAISE(ABORT, 'legacy trigger'); END`);
  } finally {
    db.close();
  }
  const log = open(path);
  const store = log.planner();
  store.recoverAbandoned(() => true);
  expect(store.list().history).toMatchObject([
    { id: "old", status: "error" },
    { id: "past", status: "ok", detail: "done" },
  ]);
  const item: ScheduledTask = { ...task(log.create(wd)), state: "paused", nextAt: null };
  store.create(item);
  const run = store.claimNow(item, at);
  if (!run) throw new Error("missing manual run");
  open(path).planner().finish(run.id, "ok", "");
  expect(store.get(item.id)).toMatchObject({ state: "paused", running: false, nextAt: null });
});

test("two connections reject stale edits, deletes and claims, including while running", () => {
  const path = file();
  const log = open(path);
  const a = log.planner();
  const b = open(path).planner();
  const original = task(log.create(wd));
  a.create(original);
  const changed = { ...original, title: "Новая задача", reviewId: "review", turnId: "turn" };
  expect(b.update(changed)).toBe(true);
  expect(a.update(original)).toBe(false);
  expect(a.remove(original.id, original.revision)).toBe(false);
  expect(a.claim(original, null, at)).toBeNull();
  const current = read(a, original.id);
  expect(current).toEqual({ ...changed, revision: 2 });
  expect(a.claim({ ...current, nextAt: at - 1 }, null, at)).toBeNull();
  const run = a.claim(current, at + 1, at + 10);
  if (!run) throw new Error("missing run");
  expect(b.claim(current, null, at + 10)).toBeNull();
  const busy = read(b, original.id);
  expect(busy).toMatchObject({ running: true, nextAt: at + 1, reviewId: "review", turnId: "turn" });
  expect(b.update({ ...busy, running: false })).toBe(false);
  expect(b.remove(busy.id, busy.revision)).toBe(false);
  expect(b.claim({ ...busy, running: false }, null, at + 10)).toBeNull();
  expect(b.nextDue()).toBeNull();
  expect(b.due(at + 10, 1)).toEqual([]);
  b.finish(run.id, "skipped", "Пропущено");
  expect(a.nextDue()).toBe(at + 1);
  expect(a.update(current)).toBe(false);
  const updated = read(a, original.id);
  expect(updated).toMatchObject({ state: "active", running: false, turnId: "turn" });
  expect(a.update({ ...updated, title: "Другое название" })).toBe(true);
  expect(b.remove(updated.id, read(b, updated.id).revision)).toBe(true);
  expect(a.list()).toEqual({
    tasks: [],
    history: [{ ...run, title: changed.title, at, status: "skipped", detail: "Пропущено" }],
  });
  expect(log.info(original.sessionId)).not.toBeNull();
});

test("one-shot stays active until finish and cannot be replayed or finished twice", () => {
  const log = open();
  const store = log.planner();
  const once: ScheduledTask = {
    ...task(log.create(wd)),
    rule: { type: "once", date: "2027-01-15", time: "11:00" },
  };
  store.create(once);
  const run = store.claim(once, null, at + 100);
  if (!run) throw new Error("missing run");
  expect(run).toEqual({
    id: expect.any(String),
    taskId: once.id,
    sessionId: once.sessionId,
    title: once.title,
    project: once.project,
    profile: once.profile,
    at,
    status: "running",
    detail: "",
  });
  expect(store.get(once.id)).toMatchObject({ state: "active", running: true, nextAt: null });
  expect(store.list().history).toEqual([run]);
  store.finish(run.id, "ok", "Готово");
  store.finish(run.id, "error", "Поздний ответ");
  expect(store.get(once.id)).toMatchObject({ state: "done", running: false, nextAt: null });
  expect(store.list().history).toEqual([{ ...run, status: "ok", detail: "Готово" }]);
  expect(store.claim(once, null, at + 101)).toBeNull();
  expect(store.nextDue()).toBeNull();
});

test("recovery after reopen uses claim time and a late finish cannot unlock another run", () => {
  const path = file();
  const log = open(path);
  const item = { ...task(log.create(wd)), reviewId: "r1", turnId: "t1" };
  log.planner().create(item);
  const old = log.planner().claim(item, at + 200, at + 100);
  if (!old) throw new Error("missing run");
  log.close();
  logs.delete(log);
  const store = open(path).planner();
  store.recover(at + 100);
  expect(store.forSession(item.sessionId)).toMatchObject([
    { running: true, reviewId: "r1", turnId: "t1" },
  ]);
  store.recover(at + 101);
  expect(store.list().history[0]).toMatchObject({ id: old.id, at, status: "error" });
  expect(store.due(at + 101, 1)).toEqual([]);
  expect(store.nextDue()).toBe(at + 200);
  const next = store.claim(read(store, item.id), null, at + 200);
  if (!next) throw new Error("missing second run");
  store.finish(old.id, "ok", "Поздний ответ");
  expect(store.get(item.id)?.running).toBe(true);
  store.recover(at + 201);
  expect(store.get(item.id)).toMatchObject({ state: "done", running: false, nextAt: null });
  expect(store.list().history.map((run) => [run.at, run.status])).toEqual([
    [at + 200, "error"],
    [at, "error"],
  ]);
});

test("session deletion cleans tasks and history for descendants but keeps a fork", () => {
  const log = open();
  const store = log.planner();
  const parent = log.create(wd);
  const child = log.create(wd, { parentId: parent });
  const fork = log.fork(parent, null);
  const first = task(parent, "first");
  const second = task(parent, "second");
  const other = task(child, "other");
  const keep = task(fork, "keep");
  for (const item of [first, second, other, keep]) store.create(item);
  expect(
    store
      .forSession(parent)
      .map((t) => t.id)
      .sort(),
  ).toEqual(["first", "second"]);
  const run = store.claim(first, null, at);
  if (!run) throw new Error("missing run");
  store.finish(run.id, "error", "Ошибка");
  expect(store.remove(first.id, read(store, first.id).revision)).toBe(true);
  const childRun = store.claim(other, null, at);
  if (!childRun) throw new Error("missing child run");
  expect(log.delete(parent)).toBe(true);
  store.finish(childRun.id, "ok", "Поздний ответ");
  expect(store.forSession(parent)).toEqual([]);
  expect(store.list()).toEqual({ tasks: [keep], history: [] });
  expect(() => store.create(first)).toThrow();
});

test("failed history insert rolls back both the lock and the next scheduled time", () => {
  const path = file();
  const log = open(path);
  const item = task(log.create(wd));
  const store = log.planner();
  store.create(item);
  const raw = new Database(path);
  try {
    raw.run(`CREATE TRIGGER fail_run BEFORE INSERT ON planner_runs BEGIN
      SELECT RAISE(ABORT, 'failed insert');
    END`);
    expect(() => store.claim(item, at + 1, at)).toThrow("failed insert");
    expect(store.list()).toEqual({ tasks: [item], history: [] });
    raw.run("DROP TRIGGER fail_run");
    expect(store.claim(item, at + 1, at)).not.toBeNull();
  } finally {
    raw.close();
  }
});

test("planner writes roll back with the outer EventLog transaction", () => {
  const log = open();
  const store = log.planner();
  const item = task(log.create(wd));
  store.create(item);
  expect(() =>
    log.transaction(() => {
      store.claim(item, null, at);
      throw new Error("rollback");
    }),
  ).toThrow("rollback");
  expect(store.list()).toEqual({ tasks: [item], history: [] });
});

test("history is bounded and sorted by scheduled time, newest first", () => {
  const log = open();
  const store = log.planner();
  const item = task(log.create(wd));
  store.create(item);
  for (let i = 0; i < 30; i++) {
    const run = store.claim(read(store, item.id), at + i + 1, at + i);
    if (!run) throw new Error("missing run");
    store.finish(run.id, "ok", "");
  }
  const history = store.list().history;
  expect(history).toHaveLength(25);
  expect(history[0]?.at).toBe(at + 29);
  expect(history.at(-1)?.at).toBe(at + 5);
});

test("резерв находит ближайшее напоминание за поручениями и не забирает чужую сессию", () => {
  const log = open();
  const store = log.planner();
  const sid = log.create(wd);
  const other = log.create(wd);
  const agent = { ...task(sid, "agent"), kind: "agent" as const };
  store.create(agent);
  store.create({ ...task(sid, "old"), text: "Напомни про обед", nextAt: at + 2 });
  const later = { ...task(other, "later"), kind: "reminder" as const, nextAt: at + 3 };
  store.create(later);
  const any = () => true;
  expect(store.firstReminder(at, null, any)).toBeUndefined();
  expect(store.firstReminder(at + 3, null, any)?.id).toBe("old");
  expect(store.firstReminder(at + 3, null, (t) => t.sessionId !== sid)).toEqual(later);
  expect(store.claim(agent, null, at)).not.toBeNull();
  expect(store.firstReminder(at + 3, null, any)).toEqual(later);
  expect(store.firstReminder(at + 3, sid, any)?.id).toBe("old");
});

test("только резерв исключает события, сохраняя старые напоминания без kind", () => {
  const log = open();
  const store = log.planner();
  const sid = log.create(wd);
  const event: ScheduledTask = {
    ...task(sid, "event"),
    kind: "reminder",
    rule: {
      type: "event",
      source: { type: "signal", name: "сборка" },
      condition: { type: "always" },
      intervalSeconds: 60,
    },
  };
  store.create(event);
  store.create({ ...task(sid, "old-agent"), nextAt: at + 1 });
  store.create({ ...task(sid, "old-reminder"), text: "Напомни про обед", nextAt: at + 2 });
  const any = () => true;
  for (const scope of [null, sid]) {
    expect(store.firstReminder(at + 2, scope, any)).toEqual(event);
    expect(store.firstReminder(at + 1, scope, any, "deliveryOnly")).toBeUndefined();
    expect(store.firstReminder(at + 2, scope, any, "deliveryOnly")).toMatchObject({
      id: "old-reminder",
      kind: "reminder",
      text: "Напоминание: про обед",
    });
  }
  expect(store.claim(event, null, at)).not.toBeNull();
  expect(store.firstReminder(at + 2, null, any, "deliveryOnly")).toBeUndefined();
  expect(store.firstReminder(at + 2, sid, any, "deliveryOnly")?.id).toBe("old-reminder");
});

test("поиск напоминания заканчивается на первом подходящем сроке", () => {
  const log = open();
  const store = log.planner();
  const sid = log.create(wd);
  for (let i = 0; i < 100; i++)
    store.create({ ...task(sid, String(i)), kind: "reminder", nextAt: at + Math.floor(i / 2) });
  for (const scope of [null, sid]) {
    const seen: string[] = [];
    const next = store.firstReminder(at + 100, scope, (item) => seen.push(item.id) === 2);
    expect(next?.id).toBe("1");
    expect(seen).toEqual(["0", "1"]);
  }
});

test("снимки списка изолированы, изменение spec и метаданных другим процессом видно без смены ревизии", () => {
  const path = file();
  const log = open(path);
  const store = log.planner();
  const item = task(log.create(wd));
  store.create(item);
  const first = store.list().tasks[0];
  if (first?.rule.type !== "repeat") throw Error("Нет повтора");
  first.rule.days.push(5);
  first.text = "Локальное изменение";
  expect(store.list().tasks).toEqual([item]);
  using db = new Database(path);
  db.run("UPDATE planner_tasks SET spec = json_set(spec, '$.text', '  Изменено  ')");
  expect(store.list().tasks[0]?.text).toBe("Изменено");
  expect(store.list().tasks[0]?.text).toBe("Изменено");
  db.run("UPDATE planner_tasks SET nextAt = nextAt + 1");
  expect(store.list().tasks[0]?.nextAt).toBe(at + 1);
  db.run("UPDATE planner_tasks SET spec = json_set(spec, '$.rule.days', 'bad')");
  expect(() => store.list()).toThrow();
});

test("откат создания не оставляет задачи в списке, повторное использование ID безопасно", () => {
  const log = open();
  const store = log.planner();
  const item = task(log.create(wd));
  expect(() =>
    log.transaction(() => {
      store.create(item);
      expect(store.list().tasks).toEqual([item]);
      throw Error("Отмена");
    }),
  ).toThrow("Отмена");
  expect(store.list().tasks).toEqual([]);
  const next = { ...item, title: "Другая задача", text: "Напомни мне проверить почту" };
  store.create(next);
  expect(store.list().tasks).toEqual([read(store, next.id)]);
  expect(store.remove(next.id, next.revision)).toBe(true);
  expect(store.list().tasks).toEqual([]);
});

test("повторное чтение проверяет только изменённые строки, текущий запуск всегда читает БД", () => {
  const log = open();
  const store = log.planner();
  const sid = log.create(wd);
  const items = Array.from({ length: 100 }, (_, index) => task(sid, String(index)));
  for (const item of items) store.create(item);
  const parse = spyOn(ScheduledTask, "parse");
  try {
    expect(store.list().tasks).toHaveLength(100);
    expect(parse).not.toHaveBeenCalled();
    const item = read(store, "1");
    expect(parse).toHaveBeenCalledTimes(1);
    expect(store.update({ ...item, title: "Изменено" })).toBe(true);
    parse.mockClear();
    expect(store.list().tasks.find((t) => t.id === "1")?.title).toBe("Изменено");
    expect(store.list().tasks).toHaveLength(100);
    expect(parse).toHaveBeenCalledTimes(1);
  } finally {
    parse.mockRestore();
  }
});

test("снимок не скрывает начатый запуск и отмену", () => {
  const log = open();
  const store = log.planner();
  const item = task(log.create(wd));
  store.create(item);
  expect(store.list().tasks[0]?.running).toBe(false);
  const run = store.claim(item, at + 1, at);
  if (!run) throw Error("Нет запуска");
  expect(store.list().tasks[0]?.running).toBe(true);
  store.finish(run.id, "skipped", "Отменено");
  expect(store.list().tasks).toEqual([read(store, item.id)]);
  expect(store.list().tasks[0]?.running).toBe(false);
});

test("кэш списка ограничен 256 записями без каскадного вытеснения", () => {
  const log = open();
  const store = log.planner();
  const sid = log.create(wd);
  for (let i = 0; i < 257; i++) store.create(task(sid, String(i).padStart(3, "0")));
  const parse = spyOn(ScheduledTask, "parse");
  try {
    expect(store.list().tasks).toHaveLength(257);
    expect(parse).toHaveBeenCalledTimes(1);
    expect(store.list().tasks).toHaveLength(257);
    expect(parse).toHaveBeenCalledTimes(2);
  } finally {
    parse.mockRestore();
  }
});

test("список запоминает 4096 символов, а при 4097 проверяет строку каждый раз", () => {
  const path = file();
  const log = open(path);
  const store = log.planner();
  const sid = log.create(wd);
  const item = task(sid, "a");
  store.create(item);
  using db = new Database(path);
  const spec = db.query<{ spec: string }, []>("SELECT spec FROM planner_tasks").get()?.spec;
  if (!spec) throw Error("Нет записи");
  const pad = 4096 - spec.length - sid.length - 1;
  store.create({ ...item, id: "b", text: item.text + "x".repeat(pad) });
  store.create({ ...item, id: "c", text: item.text + "x".repeat(pad + 1) });
  const parse = spyOn(ScheduledTask, "parse");
  try {
    store.list();
    store.list();
    expect(parse).toHaveBeenCalledTimes(2);
  } finally {
    parse.mockRestore();
  }
});

test("крупные задачи в начале списка не мешают постепенному прогреву после перезапуска", () => {
  const path = file();
  const log = open(path);
  const sid = log.create(wd);
  for (let i = 0; i < 33; i++) {
    const item = task(sid, String(i).padStart(2, "0"));
    if (i < 16) item.text = "я".repeat(4000);
    log.planner().create(item);
  }
  const reader = open(path).planner();
  const parse = spyOn(ScheduledTask, "parse");
  try {
    for (const count of [33, 17, 16]) {
      parse.mockClear();
      expect(reader.list().tasks).toHaveLength(33);
      expect(parse).toHaveBeenCalledTimes(count);
    }
  } finally {
    parse.mockRestore();
  }
});
