import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog, type PlannerStore, toAbsPath } from "@luna/core";
import type { EventRule, ScheduledTask } from "@luna/protocol";

let dir: string;
let path: string;
const logs = new Set<EventLog>();
const file = {
  type: "file",
  folder: ".",
  pattern: "*",
  event: "written",
  recursive: false,
} as const;
const signal = { type: "signal", name: "Готово" } as const;
const binding = { id: "paired", version: 3, projectKey: "project" };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "luna-planner-events-"));
  path = join(dir, "luna.db");
});

afterEach(() => {
  for (const log of logs) log.close();
  logs.clear();
  rmSync(dir, { recursive: true, force: true });
});

function open() {
  const log = new EventLog(path);
  logs.add(log);
  return log;
}

function close(log: EventLog) {
  log.close();
  logs.delete(log);
}

function task(log: EventLog, source: EventRule["source"] = file, id = "check"): ScheduledTask {
  return {
    id,
    sessionId: log.create(toAbsPath(dir)),
    kind: "reminder",
    title: "Отчёт",
    text: "Проверь отчёт",
    rule: { type: "event", source, condition: { type: "always" }, intervalSeconds: 60 },
    zone: "UTC",
    miss: "once",
    notify: false,
    delivery: "local",
    project: "demo",
    profile: "default",
    access: "read",
    state: "active",
    nextAt: source.type === "signal" ? null : 10,
    revision: 1,
    running: false,
  };
}

function current(store: PlannerStore, id = "check") {
  const item = store.get(id);
  if (!item) throw Error("missing task");
  return item;
}

function claim(store: PlannerStore, nextAt: number | null = null, id = "check") {
  const item = current(store, id);
  const run = store.claim(item, nextAt, item.nextAt ?? 0);
  if (!run) throw Error("missing run");
  return run.id;
}

test("тихие проверки сохраняют курсор, перенос и ревизию открытой формы без роста истории", () => {
  const log = open();
  const store = log.planner();
  const original = task(log, { type: "web", url: "https://news.invalid/", mode: "posts" });
  store.create(original);
  expect(store.eventCursor(original.id)).toBeUndefined();
  for (let i = 1; i <= 30; i++) {
    const run = claim(store, i + 10);
    expect(store.update(original)).toBe(false);
    expect(store.checkpoint(original.id, run, String(i))).toBe(true);
    store.postposeEvent(original.id, run, i + 100);
    store.quiet(run);
    store.postposeEvent(original.id, run, 999);
    expect(store.get(original.id)).toEqual({ ...original, nextAt: i + 100 });
  }
  close(log);
  const restarted = open().planner();
  expect(restarted.eventCursor(original.id)).toBe("30");
  expect(restarted.nextDue()).toBe(130);
  expect(restarted.list().history).toEqual([]);
  expect(restarted.update({ ...original, title: "Новое название" })).toBe(true);
  expect(restarted.eventCursor(original.id)).toBe("30");
  const db = new Database(path, { readonly: true });
  try {
    expect(db.query("SELECT count(*) AS n FROM planner_runs").get()).toEqual({ n: 0 });
    expect(db.query("SELECT count(*) AS n FROM planner_event_cursors").get()).toEqual({ n: 1 });
  } finally {
    db.close();
  }
});

test("переименование сохраняет отложенное совпадение, смена действия его сбрасывает", () => {
  const log = open();
  const store = log.planner();
  const original = task(log);
  store.create(original);
  const run = claim(store, 20);
  expect(store.checkpoint(original.id, run, "source")).toBe(true);
  expect(store.stageEvent(original.id, run, "match")).toBe(true);
  expect(store.stageEvent(original.id, run, "other")).toBe(false);
  store.quiet(run);
  expect(store.update({ ...current(store), title: "Новое название" })).toBe(true);
  expect(store.eventRecord(original.id)).toMatchObject({ cursor: "source", pending: "match" });
  expect(store.update({ ...current(store), text: "Новое действие" })).toBe(true);
  expect(store.eventRecord(original.id)).toMatchObject({ cursor: "source", pending: null });
});

test("пауза и изменение условия сохраняют курсор, смена источника и удаление сбрасывают", () => {
  const log = open();
  const store = log.planner();
  const item = task(log);
  store.create(item);
  const run = claim(store, 20);
  expect(store.checkpoint(item.id, run, "a")).toBe(true);
  store.quiet(run);
  expect(store.update({ ...item, state: "paused", nextAt: null })).toBe(true);
  expect(store.eventCursor(item.id)).toBe("a");
  const rule: EventRule = {
    type: "event",
    source: file,
    intervalSeconds: 120,
    condition: { type: "contains", text: "Москва" },
  };
  expect(store.update({ ...current(store), state: "active", nextAt: 30, rule })).toBe(true);
  expect(store.eventCursor(item.id)).toBe("a");
  const changed = { ...rule, source: { ...file, pattern: "*.csv" } };
  expect(store.update({ ...item, rule: changed })).toBe(false);
  expect(store.eventCursor(item.id)).toBe("a");
  expect(store.update({ ...current(store), rule: changed })).toBe(true);
  expect(store.eventCursor(item.id)).toBeUndefined();
  const next = claim(store, 40);
  expect(store.checkpoint(item.id, next, "b")).toBe(true);
  store.finish(next, "ok", "готово");
  expect(store.remove(item.id, current(store).revision)).toBe(true);
  expect(store.eventCursor(item.id)).toBeUndefined();
  store.create(item);
  const last = claim(store, 50);
  expect(store.checkpoint(item.id, last, "c")).toBe(true);
  expect(log.delete(item.sessionId)).toBe(true);
  expect(store.eventCursor(item.id)).toBeUndefined();
  expect(store.checkpoint(item.id, last, "late")).toBe(false);
});

test("просроченный запуск не меняет курсор, перенос, блокировку и доставку следующего", () => {
  const log = open();
  const store = log.planner();
  const item = { ...task(log), delivery: "both" as const, binding };
  store.create(item);
  const old = claim(store, 20);
  expect(store.checkpoint(item.id, old, "saved")).toBe(true);
  const peer = open().planner();
  peer.recover(11);
  const run = claim(peer, 30);
  expect(store.checkpoint(item.id, old, "late")).toBe(false);
  expect(store.checkpoint("other", run, "foreign")).toBe(false);
  store.postposeEvent(item.id, old, 80);
  store.quiet(old);
  expect(store.eventCursor(item.id)).toBe("saved");
  expect(current(store)).toMatchObject({ running: true, nextAt: 30 });
  expect(peer.finish(run, "ok", "готово", { body: "итоги" })).toBe(true);
  store.quiet(run);
  peer.delivered(run, 1, "failed");
  expect(store.retryable(run, 1)).toMatchObject({ binding, text: "итоги" });
  const poll = claim(store, 40);
  store.quiet(poll);
  expect(store.retry(run, 1)).toBe(true);
  peer.delivered(run, 2, "sent");
  expect(store.list().history).toMatchObject([
    { id: run, status: "ok", deliveries: { telegram: "sent" } },
    { id: old, status: "error" },
  ]);
});

test("сигнал будит только активное правило своего чата, дубликаты не меняют очередь", () => {
  const log = open();
  const store = log.planner();
  const item = task(log, signal);
  const { id, sessionId } = item;
  store.create(item);
  const other = task(log, file, "other");
  store.create(other);
  expect(store.emitEvent(other.id, other.sessionId, "a", "текст", 1, signal.name)).toBe(false);
  expect(store.emitEvent(id, other.sessionId, "a", "чужой", 1, signal.name)).toBe(false);
  expect(store.emitEvent("missing", sessionId, "a", "нет", 1, signal.name)).toBe(false);
  expect(current(store)).toEqual(item);
  expect(store.emitEvent(id, sessionId, "a", "", 5, signal.name)).toBe(true);
  expect(store.emitEvent(id, sessionId, "a", "подмена", 3, signal.name)).toBe(false);
  expect(store.nextDue()).toBe(5);
  expect(store.update({ ...item, title: "Правка открытой формы" })).toBe(true);
  expect(store.nextDue()).toBe(5);
  expect(store.update({ ...current(store), state: "paused", nextAt: null })).toBe(true);
  expect(store.emitEvent(id, sessionId, "b", "пауза", 7, signal.name)).toBe(false);
  expect(store.eventSignals(id)).toEqual([{ id: "a", text: "" }]);
  expect(store.update({ ...current(store), state: "active", nextAt: 8 })).toBe(true);
  const run = claim(store);
  expect(store.ackSignals(id, run, ["a"], 8)).toBe(true);
  expect(store.ackSignals(id, run, [], 8)).toBe(true);
  store.finish(run, "ok", "готово");
  expect(current(store)).toMatchObject({ state: "active", nextAt: null, running: false });
  expect(store.emitEvent(id, sessionId, "a", "повтор", 9, signal.name)).toBe(false);
  expect(store.eventSignals(id)).toEqual([]);
  expect(store.nextDue()).toBe(10);
});

test("FIFO по 20, ack будит остаток, новое сообщение во время запуска переживает quiet", () => {
  const log = open();
  const store = log.planner();
  const item = task(log, signal);
  const { id, sessionId } = item;
  store.create(item);
  const peer = open().planner();
  const events = Array.from({ length: 21 }, (_, i) => ({ id: String(i), text: `текст ${i}` }));
  for (const event of events) {
    expect(store.emitEvent(id, sessionId, event.id, event.text, 20, signal.name)).toBe(true);
  }
  const run = claim(store);
  expect(store.nextDue()).toBeNull();
  const first = peer.eventSignals(id);
  expect(first).toEqual(events.slice(0, 20));
  store.ackSignals(
    id,
    run,
    first.map((s) => s.id),
    25,
  );
  expect(current(peer)).toMatchObject({ running: true, nextAt: 25 });
  store.finish(run, "ok", "первая партия");
  expect(peer.eventSignals(id)).toEqual(events.slice(20));
  expect(peer.nextDue()).toBe(25);
  const next = claim(peer);
  expect(store.ackSignals(id, run, ["20"], 26)).toBe(false);
  expect(peer.eventSignals(id)).toEqual(events.slice(20));
  expect(current(peer).nextAt).toBeNull();
  expect(store.emitEvent(id, sessionId, "21", "свежее", 27, signal.name)).toBe(true);
  peer.postposeEvent(id, next, 500);
  expect(current(store)).toMatchObject({ running: true, nextAt: 27 });
  peer.ackSignals(id, next, ["20"], 28);
  peer.quiet(next);
  expect(store.nextDue()).toBe(27);
  expect(store.eventSignals(id)).toEqual([{ id: "21", text: "свежее" }]);
  const last = claim(store);
  store.ackSignals(id, last, ["21"], 29);
  expect(peer.emitEvent(id, sessionId, "22", "после ack", 30, signal.name)).toBe(true);
  store.finish(last, "ok", "готово");
  expect(store.nextDue()).toBe(30);
  const drain = claim(peer);
  peer.ackSignals(id, drain, ["22"], 31);
  peer.quiet(drain);
  expect(current(store)).toMatchObject({ state: "active", running: false, nextAt: null });
  expect(store.nextDue()).toBeNull();
  expect(store.list().history.map((r) => r.id)).toEqual([last, run]);
});

test("сбой с nextAt = NULL возвращает в очередь только неподтверждённые сигналы", () => {
  const log = open();
  const store = log.planner();
  const item = task(log, signal);
  const { id, sessionId } = item;
  store.create(item);
  expect(store.emitEvent(id, sessionId, "a", "первое", 11, signal.name)).toBe(true);
  const old = claim(store);
  const db = new Database(path);
  try {
    db.query("UPDATE planner_runs SET pid = ? WHERE id = ?").run(process.pid + 1, old);
  } finally {
    db.close();
  }
  expect(store.checkpoint(id, old, "чужой")).toBe(false);
  expect(store.ackSignals(id, old, ["a"], 12)).toBe(false);
  store.postposeEvent(id, old, 100);
  store.quiet(old);
  expect(current(store).running).toBe(true);
  expect(current(store).nextAt).toBeNull();
  close(log);
  const restarted = open();
  const peer = restarted.planner();
  peer.recoverAbandoned(() => true);
  expect(peer.nextDue()).toBeNull();
  peer.recoverAbandoned(() => false);
  expect(peer.nextDue()).toBe(11);
  const run = claim(peer);
  expect(peer.ackSignals(id, old, ["a"], 12)).toBe(false);
  peer.quiet(old);
  expect(peer.eventSignals(id)).toEqual([{ id: "a", text: "первое" }]);
  expect(peer.ackSignals(id, run, ["a"], 13)).toBe(true);
  close(restarted);
  const afterAck = open().planner();
  afterAck.recover(14);
  expect(afterAck.nextDue()).toBeNull();
  expect(afterAck.eventSignals(id)).toEqual([]);
  expect(afterAck.emitEvent(id, sessionId, "a", "дубликат", 15, signal.name)).toBe(false);
  expect(afterAck.emitEvent(id, sessionId, "b", "новое", 16, signal.name)).toBe(true);
  expect(afterAck.nextDue()).toBe(16);
});

test("смена имени, удаление задачи и удаление чата очищают очередь и квитанции по задаче", () => {
  const log = open();
  const store = log.planner();
  const item = task(log, signal);
  const { id, sessionId } = item;
  const other = task(log, signal, "second");
  store.create(item);
  store.create(other);
  expect(store.emitEvent(other.id, other.sessionId, "a", "чужая", 1, signal.name)).toBe(true);
  expect(store.emitEvent(id, sessionId, "a", "старая", 1, signal.name)).toBe(true);
  const run = claim(store);
  store.ackSignals(id, run, ["a"], 2);
  store.quiet(run);
  expect(store.emitEvent(id, sessionId, "b", "в очереди", 3, signal.name)).toBe(true);
  const rule: EventRule = {
    type: "event",
    source: { ...signal, name: "Другое" },
    condition: { type: "always" },
    intervalSeconds: 60,
  };
  // Срок мог быть рассчитан по непрочитанному сигналу прежнего источника.
  expect(
    open()
      .planner()
      .update({ ...current(store), rule }),
  ).toBe(true);
  expect(store.emitEvent(id, sessionId, "a", "запоздалая", 4, signal.name)).toBe(false);
  expect(store.emitEvent(id, sessionId, "a", "другой регистр", 4, "другое")).toBe(false);
  expect(store.eventSignals(id)).toEqual([]);
  expect(current(store).nextAt).toBeNull();
  expect(store.emitEvent(id, sessionId, "a", "новая", 4, "Другое")).toBe(true);
  expect(store.remove(id, current(store).revision)).toBe(true);
  expect(store.eventSignals(id)).toEqual([]);
  store.create(item);
  expect(store.emitEvent(id, sessionId, "a", "новая", 5, signal.name)).toBe(true);
  const last = claim(store);
  expect(log.delete(sessionId)).toBe(true);
  expect(store.ackSignals(id, last, ["a"], 6)).toBe(false);
  store.quiet(last);
  expect(store.eventSignals(id)).toEqual([]);
  expect(store.eventSignals(other.id)).toEqual([{ id: "a", text: "чужая" }]);
  expect(store.list().history).toEqual([]);
});

test("миграция меняет триггер D9 однократно, сохраняя ожидание сигнала и завершение разовой задачи", () => {
  const db = new Database(path, { create: true });
  try {
    db.run(`CREATE TABLE planner_runs(
      id TEXT PRIMARY KEY, taskId TEXT, sessionId TEXT, title TEXT, project TEXT, profile TEXT,
      at INTEGER, startedAt INTEGER, status TEXT, detail TEXT, pid INTEGER, keepSchedule INTEGER,
      delivery TEXT, recipient TEXT, telegram TEXT, attempt INTEGER DEFAULT 0, body TEXT)`);
    db.run(`CREATE TRIGGER finish_planner_run AFTER UPDATE OF status ON planner_runs
      BEGIN SELECT RAISE(ABORT, 'legacy trigger'); END`);
  } finally {
    db.close();
  }
  const log = open();
  const store = log.planner();
  const item = task(log, signal);
  store.create(item);
  expect(store.emitEvent(item.id, item.sessionId, "a", "готово", 10, signal.name)).toBe(true);
  const run = claim(store);
  store.ackSignals(item.id, run, ["a"], 10);
  store.finish(run, "ok", "готово");
  const peer = open().planner();
  expect(current(peer)).toMatchObject({ state: "active", nextAt: null, running: false });
  const once: ScheduledTask = {
    ...task(log, file, "once"),
    rule: { type: "once", date: "2027-01-15", time: "11:00" },
  };
  peer.create(once);
  const other = claim(peer, null, once.id);
  expect(store.checkpoint(once.id, other, "extra")).toBe(false);
  store.postposeEvent(once.id, other, 20);
  store.quiet(other);
  expect(current(store, once.id)).toMatchObject({ running: true, nextAt: null });
  peer.finish(other, "ok", "готово");
  expect(current(store, once.id).state).toBe("done");
  expect(store.list().history).toHaveLength(2);
});

test("сигнал при ошибке ждёт переноса, новый сигнал будит раньше, отзыв адреса сохраняет паузу", () => {
  const log = open();
  const store = log.planner();
  const item = { ...task(log, signal), delivery: "telegram" as const, binding };
  const { id, sessionId } = item;
  store.create(item);
  expect(store.emitEvent(id, sessionId, "a", "первое", 1, signal.name)).toBe(true);
  const run = claim(store);
  store.postposeEvent(id, run, 100);
  store.finish(run, "error", "нет связи");
  expect(store.nextDue()).toBe(100);
  const retry = claim(store);
  store.postposeEvent(id, retry, 300);
  store.quiet(retry);
  expect(store.nextDue()).toBe(300);
  expect(store.emitEvent(id, sessionId, "b", "новое", 150, signal.name)).toBe(true);
  expect(store.nextDue()).toBe(150);
  const check = claim(store);
  const revision = current(store).revision;
  expect(store.revoke(binding)).toBe(1);
  store.postposeEvent(id, check, 400);
  store.quiet(check);
  expect(current(store)).toMatchObject({
    state: "paused",
    deliveryIssue: "revoked",
    revision: revision + 1,
    nextAt: null,
    running: false,
  });
  expect(store.eventSignals(id)).toHaveLength(2);
  expect(store.list().history).toMatchObject([{ id: run, status: "error" }]);
});

test("переполнение не вытесняет непрочитанные, после ack остаются только 256 последних ID", () => {
  const log = open();
  const store = log.planner();
  const item = task(log, signal);
  store.create(item);
  const { id, sessionId } = item;
  const emit = (i: number) => store.emitEvent(id, sessionId, String(i), "текст", i, signal.name);
  log.transaction(() => {
    for (let i = 0; i < 256; i++) expect(emit(i)).toBe(true);
  });
  expect(emit(256)).toBe(false);
  expect(store.eventSignals(id)[0]?.id).toBe("0");
  for (let i = 0; i < 256; i += 20) {
    const run = claim(store);
    const batch = store.eventSignals(id);
    expect(batch).toHaveLength(Math.min(20, 256 - i));
    store.ackSignals(
      id,
      run,
      batch.map((s) => s.id),
      256,
    );
    store.quiet(run);
  }
  expect(emit(0)).toBe(false);
  expect(emit(256)).toBe(true);
  const run = claim(store);
  store.ackSignals(id, run, ["256"], 257);
  store.quiet(run);
  expect(emit(1)).toBe(false);
  expect(emit(256)).toBe(false);
  const db = new Database(path, { readonly: true });
  try {
    expect(
      db.query("SELECT count(*) AS n, count(text) AS bodies FROM planner_signals").get(),
    ).toEqual({ n: 256, bodies: 0 });
  } finally {
    db.close();
  }
  expect(emit(0)).toBe(true);
});

test("ошибка записи откатывает сигнал с пробуждением и quiet с освобождением задачи", () => {
  const log = open();
  const store = log.planner();
  const item = task(log, signal);
  store.create(item);
  const { id, sessionId } = item;
  const db = new Database(path);
  try {
    db.run(`CREATE TRIGGER fail_wake BEFORE UPDATE OF nextAt ON planner_tasks
      BEGIN SELECT RAISE(ABORT, 'failed wake'); END`);
    expect(() => store.emitEvent(id, sessionId, "a", "текст", 1, signal.name)).toThrow(
      "failed wake",
    );
    expect(store.eventSignals(id)).toEqual([]);
    db.run("DROP TRIGGER fail_wake");
    expect(store.emitEvent(id, sessionId, "a", "текст", 2, signal.name)).toBe(true);
    const run = claim(store);
    db.run(`CREATE TRIGGER fail_quiet BEFORE DELETE ON planner_runs
      BEGIN SELECT RAISE(ABORT, 'failed quiet'); END`);
    expect(() => store.quiet(run)).toThrow("failed quiet");
    expect(current(store)).toMatchObject({ running: true, nextAt: null });
    db.run("DROP TRIGGER fail_quiet");
    expect(() =>
      log.transaction(() => {
        store.ackSignals(id, run, ["a"], 3);
        store.quiet(run);
        throw Error("rollback");
      }),
    ).toThrow("rollback");
    expect(store.eventSignals(id)).toEqual([{ id: "a", text: "текст" }]);
    expect(store.list().history).toMatchObject([{ id: run, status: "running" }]);
    store.ackSignals(id, run, ["a"], 4);
    store.quiet(run);
    expect(store.list()).toEqual({ tasks: [item], history: [] });
  } finally {
    db.close();
  }
});
