import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog, toAbsPath } from "@luna/core";
import type { ScheduledTask } from "@luna/protocol";

let dir: string;
let path: string;
const logs = new Set<EventLog>();
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "planner-delivery-"));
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
const base = {
  kind: "agent",
  title: "Итоги",
  text: "Проверь итоги",
  rule: { type: "repeat", days: [1], time: "09:15" },
  zone: "UTC",
  miss: "once",
  notify: false,
  project: "test",
  profile: "default",
  access: "ask",
} satisfies Partial<ScheduledTask>;
const binding = { id: "paired", version: 3, projectKey: "project" };

function running(origin: "local" | "telegram" = "local") {
  const log = open();
  const store = log.planner();
  const task: ScheduledTask = {
    ...base,
    sessionId: log.create(toAbsPath(dir)),
    id: "check",
    state: "active",
    nextAt: 10,
    revision: 1,
    running: false,
    origin,
    delivery: "both",
    binding,
  };
  store.create(task);
  const run = store.claim(task, 20, 10);
  if (!run) throw Error("no run");
  return { log, store, task, run };
}

test("миграция D9 сохраняет адрес чата, notify и историю, повторное открытие не меняет ревизию", () => {
  const db = new Database(path, { create: true });
  try {
    db.run(`CREATE TABLE planner_tasks(
      id TEXT PRIMARY KEY, sessionId TEXT NOT NULL, spec TEXT NOT NULL,
      state TEXT NOT NULL, nextAt INTEGER, revision INTEGER NOT NULL, runId TEXT)`);
    const add = db.query("INSERT INTO planner_tasks VALUES (?, 'chat', ?, 'active', 10, 5, NULL)");
    for (const notify of [false, true])
      add.run(String(notify), JSON.stringify({ ...base, notify }));
    db.run(`CREATE TABLE planner_runs(
      id TEXT PRIMARY KEY, taskId TEXT, sessionId TEXT, title TEXT, project TEXT,
      profile TEXT, at INTEGER, startedAt INTEGER, status TEXT, detail TEXT, pid INTEGER, keepSchedule INTEGER)`);
    db.run(
      "INSERT INTO planner_runs VALUES ('old','true','chat','Итоги','test','default',1,1,'ok','готово',NULL,0)",
    );
  } finally {
    db.close();
  }
  for (const store of [open().planner(), open().planner()]) {
    for (const notify of [false, true]) {
      const item = store.get(String(notify));
      expect(item).toMatchObject({
        notify,
        origin: "local",
        delivery: "local",
        revision: 5,
        nextAt: 10,
      });
      expect(item?.binding).toBeUndefined();
    }
    expect(store.list().history).toMatchObject([
      { id: "old", status: "ok", deliveries: { local: "sent" } },
    ]);
  }
});

test("сбой до фиксации исполнения не даёт права отправки или повторного запуска", () => {
  const { store, log, task, run } = running();
  expect(() =>
    log.transaction(() => {
      expect(store.finish(run.id, "ok", "готово", { body: "итоги" })).toBe(true);
      throw Error("rollback");
    }),
  ).toThrow("rollback");
  const peer = open().planner();
  expect(peer.list().history).toMatchObject([
    { status: "running", deliveries: { telegram: "pending" } },
  ]);
  peer.recoverAbandoned(() => false);
  expect(store.finish(run.id, "ok", "late", { body: "late" })).toBe(false);
  expect(store.retry(run.id, 1)).toBe(false);
  expect(store.list().history).toMatchObject([
    { status: "error", deliveries: { local: "skipped", telegram: "skipped" } },
  ]);
  expect(store.get(task.id)).toMatchObject({ nextAt: 20, running: false });
  expect(store.due(10, 1)).toEqual([]);
});

test("сбой после фиксации: не отправлять автоматически, старая квитанция не завершает новую попытку", () => {
  const { store, run } = running();
  expect(store.finish(run.id, "ok", "готово", { body: "итоги" })).toBe(true);
  expect(store.finish(run.id, "ok", "повтор", { body: "повтор" })).toBe(false);
  const peer = open().planner();
  peer.recoverAbandoned(() => true);
  expect(peer.retry(run.id, 1)).toBe(false);
  expect(peer.list().history).toMatchObject([
    { status: "ok", deliveries: { telegram: "sending", attempt: 1 } },
  ]);
  peer.recoverAbandoned(() => false);
  expect(store.list().history).toMatchObject([
    { status: "ok", deliveries: { local: "sent", telegram: "unknown", attempt: 1 } },
  ]);
  expect(store.retryable(run.id, 1)).toMatchObject({ binding, text: "итоги" });
  expect(peer.retry(run.id, 1)).toBe(true);
  expect(store.retry(run.id, 1)).toBe(false);
  store.delivered(run.id, 1, "sent");
  expect(store.list().history).toMatchObject([{ deliveries: { telegram: "sending", attempt: 2 } }]);
  peer.delivered(run.id, 2, "sent");
  expect(store.retryable(run.id, 2)).toBeNull();
  expect(store.retry(run.id, 2)).toBe(false);
  expect(store.list().history).toMatchObject([{ deliveries: { telegram: "sent", attempt: 2 } }]);
});

test("отзыв во время исполнения останавливает повтор и закрывает выдачу результата", () => {
  const { store, task, run } = running("telegram");
  const peer = open().planner();
  expect(peer.revoke({ ...binding, version: 4 })).toBe(0);
  expect(peer.revoke(binding)).toBe(1);
  expect(store.finish(run.id, "ok", "поздно", { body: "ответ" })).toBe(false);
  expect(store.get(task.id)).toMatchObject({
    state: "paused",
    nextAt: null,
    running: false,
    deliveryIssue: "revoked",
  });
  expect(store.list().history).toMatchObject([
    { status: "ok", deliveries: { telegram: "revoked", attempt: 0 } },
  ]);
});

test("отзыв во время повторной отправки очищает текст до поздней квитанции и восстановления", () => {
  const { store, run } = running();
  store.finish(run.id, "ok", "готово", { body: "итоги" });
  store.delivered(run.id, 1, "unknown");
  expect(store.retry(run.id, 1)).toBe(true);
  const peer = open().planner();
  peer.revoke(binding);
  const db = new Database(path, { readonly: true });
  try {
    expect(db.query("SELECT body FROM planner_runs WHERE id = ?").get(run.id)).toEqual({
      body: null,
    });
  } finally {
    db.close();
  }
  store.delivered(run.id, 2, "unknown");
  const restarted = open().planner();
  restarted.recoverAbandoned(() => false);
  expect(restarted.retryable(run.id, 2)).toBeNull();
  expect(restarted.retry(run.id, 2)).toBe(false);
  expect(restarted.list().history).toMatchObject([
    { status: "ok", deliveries: { local: "sent", telegram: "revoked", attempt: 2 } },
  ]);
});

test("отзыв после ошибки доставки удаляет возможность повтора без изменения результата", () => {
  const { store, run } = running();
  store.finish(run.id, "ok", "готово", { body: "итоги" });
  store.delivered(run.id, 1, "failed");
  expect(store.retryable(run.id, 1)?.text).toBe("итоги");
  store.revoke({ id: binding.id, version: "*" });
  expect(store.retryable(run.id, 1)).toBeNull();
  expect(store.list().history).toMatchObject([
    { status: "ok", deliveries: { local: "sent", telegram: "revoked" } },
  ]);
});
