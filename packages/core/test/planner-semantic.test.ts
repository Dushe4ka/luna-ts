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
const web = { type: "web", mode: "posts", url: "https://news.invalid/" } as const;
const condition = { type: "semantic", text: "Вышла новая модель, исключи слухи" } as const;
const hash = (i: number) => (4096 - i).toString(16).padStart(64, "0");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "luna-planner-semantic-"));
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

function create(log: EventLog, id: string, source: EventRule["source"] = web) {
  const task = {
    id,
    sessionId: log.create(toAbsPath(dir)),
    kind: "reminder",
    title: "Новости",
    text: "Сообщить о релизе",
    rule: { type: "event", source, condition, intervalSeconds: 60 },
    zone: "UTC",
    miss: "once",
    notify: true,
    project: "demo",
    profile: "default",
    access: "read",
    state: "active",
    nextAt: source.type === "signal" ? null : 10,
    revision: 1,
    running: false,
  } satisfies ScheduledTask;
  log.planner().create(task);
  return task;
}

function current(store: PlannerStore, id: string) {
  const task = store.get(id);
  if (!task) throw Error("Задача не найдена");
  return task;
}

function claim(store: PlannerStore, id: string, nextAt: number | null = 20) {
  const task = current(store, id);
  const run = store.claim(task, nextAt, task.nextAt ?? 0);
  if (!run) throw Error("Не удалось захватить задачу");
  return run.id;
}

test("по 128 уникальных хешей в порядке записи, повторы не продлевают срок хранения", () => {
  const log = open();
  const store = log.planner();
  create(log, "a");
  create(log, "b", { ...web, mode: "change" });
  const a = claim(store, "a");
  const b = claim(store, "b");
  const batch = Array.from({ length: 130 }, (_, i) => hash(i));
  expect(store.semanticSeen("a")).toEqual([]);
  expect(store.rememberSemantic("a", a, [])).toBe(true);
  expect(store.rememberSemantic("a", a, [hash(0), hash(1), hash(0)])).toBe(true);
  expect(store.rememberSemantic("b", b, [hash(0)])).toBe(true);
  expect(store.rememberSemantic("a", a, [hash(0)])).toBe(true);
  expect(store.rememberSemantic("a", a, batch.slice(2, 129))).toBe(true);
  expect(store.semanticSeen("a")).toEqual(batch.slice(1, 129));
  expect(store.rememberSemantic("b", b, batch)).toBe(true);
  expect(store.semanticSeen("b")).toEqual(batch.slice(2));
  store.quiet(a);
  store.finish(b, "ok", "");
  const peer = open().planner();
  expect(peer.rememberSemantic("a", a, [])).toBe(false);
  expect(peer.rememberSemantic("b", b, [hash(130)])).toBe(false);
  expect(peer.semanticSeen("a")).toEqual(batch.slice(1, 129));
  expect(peer.semanticSeen("b")).toEqual(batch.slice(2));
});

test("текст вместо хеша и ошибка при вытеснении не оставляют частичных записей", () => {
  const log = open();
  const store = log.planner();
  const { id } = create(log, "news");
  const run = claim(store, id);
  expect(store.rememberSemantic(id, run, [hash(0), "Текст события"])).toBe(false);
  expect(store.semanticSeen(id)).toEqual([]);
  const batch = Array.from({ length: 128 }, (_, i) => hash(i));
  expect(store.rememberSemantic(id, run, batch)).toBe(true);
  const db = new Database(path);
  try {
    db.run(`CREATE TRIGGER fail_evict BEFORE DELETE ON planner_semantic_seen
      BEGIN SELECT RAISE(ABORT, 'failed eviction'); END`);
    expect(() => store.rememberSemantic(id, run, [hash(128)])).toThrow("failed eviction");
    expect(store.semanticSeen(id)).toEqual(batch);
  } finally {
    db.close();
  }
});

test("БД D9.3 с прежними триггерами получает журнал и сброс по источнику, критерию и удалению", () => {
  const initial = open();
  const task = create(initial, "news");
  const { id, rule } = task;
  const plain: EventRule = { ...rule, condition: { type: "always" } };
  const old = initial.planner();
  expect(old.update({ ...task, rule: plain })).toBe(true);
  const run = claim(old, id);
  expect(old.rememberSemantic(id, run, [hash(0)])).toBe(false);
  expect(old.checkpoint(id, run, "cursor")).toBe(true);
  old.quiet(run);
  initial.close();
  logs.delete(initial);
  // Воспроизводим D9.3 без журнала, с уже установленными reset/delete_planner_events.
  const db = new Database(path);
  try {
    db.run("DROP TRIGGER reset_planner_semantic");
    db.run("DROP TRIGGER delete_planner_semantic");
    db.run("DROP TABLE planner_semantic_seen");
  } finally {
    db.close();
  }
  const store = open().planner();
  const edit = (changes: Partial<ScheduledTask>) =>
    store.update({ ...current(store, id), ...changes });
  const remember = () => {
    const run = claim(store, id);
    expect(store.rememberSemantic(id, run, [hash(1)])).toBe(true);
    store.quiet(run);
  };
  expect(store.semanticSeen(id)).toEqual([]);
  expect(edit({ rule })).toBe(true);
  remember();
  expect(edit({ state: "paused", nextAt: null })).toBe(true);
  expect(edit({ title: "Новый заголовок" })).toBe(true);
  expect(edit({ state: "active", nextAt: 20 })).toBe(true);
  expect(store.update({ ...task, rule: plain })).toBe(false);
  expect(store.semanticSeen(id)).toEqual([hash(1)]);
  expect(edit({ rule: { ...rule, condition: { ...condition, text: "Анонс" } } })).toBe(true);
  expect(store.semanticSeen(id)).toEqual([]);
  expect(store.eventCursor(id)).toBe("cursor");
  remember();
  expect(edit({ rule: plain })).toBe(true);
  expect(store.semanticSeen(id)).toEqual([]);
  expect(edit({ rule })).toBe(true);
  remember();
  expect(edit({ rule: { ...rule, source: { ...web, mode: "change" } } })).toBe(true);
  expect(store.semanticSeen(id)).toEqual([]);
  expect(store.eventCursor(id)).toBeUndefined();
  remember();
  expect(store.remove(id, current(store, id).revision)).toBe(true);
  expect(store.semanticSeen(id)).toEqual([]);
});

test("чужой PID, перехват запуска и удаление чата не позволяют записать поздний результат", () => {
  const log = open();
  const store = log.planner();
  const { id, sessionId } = create(log, "report", {
    type: "file",
    folder: ".",
    pattern: "*.csv",
    event: "written",
    recursive: false,
  });
  create(log, "other");
  const old = claim(store, id);
  const peer = open().planner();
  expect(store.rememberSemantic("other", old, [hash(1)])).toBe(false);
  const db = new Database(path);
  try {
    db.query("UPDATE planner_runs SET pid = ? WHERE id = ?").run(process.pid + 1, old);
  } finally {
    db.close();
  }
  expect(store.rememberSemantic(id, old, [hash(2)])).toBe(false);
  peer.recover(11);
  const run = claim(peer, id);
  expect(peer.rememberSemantic(id, run, [hash(3)])).toBe(true);
  expect(store.rememberSemantic(id, old, [])).toBe(false);
  expect(store.rememberSemantic(id, old, [hash(4)])).toBe(false);
  expect(store.semanticSeen(id)).toEqual([hash(3)]);
  expect(log.delete(sessionId)).toBe(true);
  expect(peer.rememberSemantic(id, run, [hash(5)])).toBe(false);
  expect(peer.semanticSeen(id)).toEqual([]);
});

test("хеши, курсор и подтверждение сигнала видны вместе и откатываются вместе", () => {
  const log = open();
  const store = log.planner();
  const peer = open().planner();
  create(log, "web");
  const { sessionId } = create(log, "signal", { type: "signal", name: "Релиз" });
  expect(store.emitEvent("signal", sessionId, "a", "Текст сигнала", 10, "Релиз")).toBe(true);
  const webRun = claim(store, "web");
  const signalRun = claim(store, "signal", null);
  const commit = () => {
    expect(store.checkpoint("web", webRun, "next")).toBe(true);
    expect(store.rememberSemantic("web", webRun, [hash(1)])).toBe(true);
    expect(store.rememberSemantic("signal", signalRun, [hash(2)])).toBe(true);
    expect(store.ackSignals("signal", signalRun, ["a"], 11)).toBe(true);
  };
  const unchanged = () => {
    expect(peer.eventCursor("web")).toBeUndefined();
    expect(peer.semanticSeen("web")).toEqual([]);
    expect(peer.semanticSeen("signal")).toEqual([]);
    expect(peer.eventSignals("signal")).toHaveLength(1);
  };
  expect(() =>
    log.transaction(() => {
      commit();
      unchanged();
      throw Error("rollback");
    }),
  ).toThrow("rollback");
  unchanged();
  log.transaction(commit);
  expect(peer.eventCursor("web")).toBe("next");
  expect(peer.semanticSeen("web")).toEqual([hash(1)]);
  expect(peer.semanticSeen("signal")).toEqual([hash(2)]);
  expect(peer.eventSignals("signal")).toEqual([]);
});
