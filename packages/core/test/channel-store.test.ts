import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog, toAbsPath } from "@luna/core";

const owner = "owner";
const grant = "project-v1";
const history = "chats-v1";
let dir: string;
let path: string;
let log: EventLog;
let session: string;

beforeEach(() => {
  dir = toAbsPath(mkdtempSync(join(tmpdir(), "channel-store-")));
  path = join(dir, "luna.db");
  log = new EventLog(path);
  session = log.create(toAbsPath(dir), {
    meta: { telegram: { binding: owner, project: dir, version: grant } },
  });
});

afterEach(() => {
  log.close();
  rmSync(dir, { recursive: true, force: true });
});

function restart() {
  log.close();
  log = new EventLog(path);
  return log.channels();
}

function mixed(event: string) {
  const jobs = log.channels();
  jobs.enqueue(owner, event, session, Date.now(), "Вопрос", grant, 42);
  jobs.mark(owner, event, "starting");
  expect(jobs.bindHistory(owner, event, history)).toBe(true);
  return jobs;
}

test("starting после рестарта возвращается в очередь с обеими исходными версиями", () => {
  mixed("start");
  const jobs = restart();
  jobs.recover(owner);
  expect(jobs.queue(owner)).toMatchObject([
    {
      event: "start",
      grant_version: grant,
      history_version: history,
      thread_id: 42,
      body: "Вопрос",
    },
  ]);
  expect(jobs.bindHistory(owner, "start", history)).toBe(false);
  jobs.mark(owner, "start", "running");
  expect(jobs.bindHistory(owner, "start", history)).toBe(true);
  expect(jobs.bindHistory(owner, "start", "chats-v2")).toBe(false);
  jobs.recover(owner);
  expect(jobs.queue(owner)).toEqual([]);
  expect(jobs.latest(owner, session)).toMatchObject({
    state: "interrupted",
    grant_version: grant,
    history_version: history,
    body: "",
  });
});

for (const version of [grant, history]) {
  test(`отзыв ${version} чистит зависимый ответ и восстановленную очередь`, () => {
    const jobs = mixed("queued");
    jobs.recover(owner);
    mixed("done");
    jobs.mark(owner, "done", "sent", "Ответ");
    jobs.invalidate("other", version);
    expect(jobs.latest(owner, session)?.result).toBe("Ответ");
    jobs.invalidate(owner, version);
    jobs.mark(owner, "done", "sent", "Опоздавший ответ");
    expect(jobs.latest(owner, session)).toMatchObject({ state: "revoked", body: "", result: "" });
    expect(jobs.queue(owner)).toEqual([]);
    expect(jobs.exists(owner, "done")).toBe(true);
    expect(jobs.standalone(owner, session, "done")).toBe(false);
  });
}

test("при смене read/edit переносится только автономный ответ", () => {
  const jobs = log.channels();
  jobs.enqueue(owner, "own", session, 1, "", grant);
  jobs.mark(owner, "own", "sent");
  mixed("mixed");
  jobs.mark(owner, "mixed", "sent", "С историей");
  log.transaction(() => jobs.rotateProjectChats(owner, dir, grant, "project-v2"));
  expect(jobs.standalone(owner, session, "own")).toBe(true);
  expect(jobs.standalone(owner, session, "mixed")).toBe(false);
  expect(jobs.latest(owner, session)).toMatchObject({ state: "revoked", result: "" });
});

test("зависимый ход не автономен при отправке и после неё", () => {
  const jobs = mixed("mixed");
  for (const state of ["sending", "sent", "unknown", "failed"]) {
    jobs.mark(owner, "mixed", state);
    expect(jobs.standalone(owner, session, "mixed")).toBe(false);
  }
  jobs.enqueue(owner, "own", session, 2, "", grant);
  jobs.mark(owner, "own", "sent");
  jobs.invalidate(owner, history);
  expect(jobs.standalone(owner, session, "own")).toBe(true);
});

test("удаление чата сохраняет только квитанции, отвязка удаляет и очередь, и квитанции", () => {
  const jobs = mixed("deleted");
  jobs.mark(owner, "deleted", "sent", "Ответ");
  jobs.enqueue(owner, "own", session, 1, "", grant);
  jobs.mark(owner, "own", "sent");
  expect(log.delete(session)).toBe(true);
  log.create(toAbsPath(dir), {
    id: session,
    meta: { telegram: { binding: owner, project: dir, version: grant } },
  });
  expect(jobs.latest(owner, session)).toBeNull();
  expect(jobs.standalone(owner, session, "own")).toBe(false);
  expect(jobs.standalone(owner, session, "deleted")).toBe(false);
  expect(jobs.enqueue(owner, "deleted", session, 2, "", grant)).toBe(false);
  mixed("pending");
  jobs.recover(owner);
  expect(jobs.queue(owner)).toHaveLength(1);
  jobs.revoke(owner);
  expect(jobs.queue(owner)).toEqual([]);
  expect(jobs.latest(owner, session)).toBeNull();
  expect(jobs.exists(owner, "deleted")).toBe(false);
  expect(jobs.exists(owner, "pending")).toBe(false);
});

function legacyRows(withGrant: boolean, seed: (db: Database) => void) {
  const db = new Database(path);
  try {
    db.run(`CREATE TABLE channel_jobs (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, binding TEXT NOT NULL, event TEXT NOT NULL,
      session TEXT NOT NULL, received INTEGER NOT NULL, body TEXT NOT NULL, state TEXT NOT NULL,
      result TEXT NOT NULL DEFAULT '', UNIQUE(binding,event))`);
    if (withGrant) db.run("ALTER TABLE channel_jobs ADD COLUMN grant_version TEXT");
    seed(db);
  } finally {
    db.close();
  }
}

test("очередь до grant_version наследует отзыв сессии, история не переносится при ротации", () => {
  legacyRows(false, (db) => {
    const row = db.query(`INSERT INTO channel_jobs(binding,event,session,received,body,state)
      VALUES(?,?,?,1,'Текст',?)`);
    row.run(owner, "own", session, "sent");
    row.run(owner, "pending", session, "starting");
    row.run(owner, "mixed", session, "starting");
  });
  const jobs = log.transaction(() => log.channels());
  expect(jobs.bindHistory(owner, "mixed", history)).toBe(true);
  jobs.mark(owner, "mixed", "sent", "Ответ");
  jobs.recover(owner);
  expect(jobs.queue(owner)).toMatchObject([
    { event: "pending", grant_version: null, history_version: null, thread_id: null },
  ]);
  expect(jobs.standalone(owner, session, "mixed")).toBe(false);
  log.transaction(() => jobs.rotateProjectChats(owner, dir, grant, "project-v2"));
  expect(jobs.queue(owner)).toEqual([]);
  expect(jobs.latest(owner, session)).toMatchObject({ state: "revoked", body: "", result: "" });
  expect(jobs.standalone(owner, session, "own")).toBe(true);
});

test("миграция различает старый bindHistory, автономный ход и отдельный чат компьютера", () => {
  const desktop = log.create(toAbsPath(dir));
  legacyRows(true, (db) => {
    db.run(`CREATE TABLE channel_standalone (
      session TEXT, event TEXT, binding TEXT, version TEXT, PRIMARY KEY(session,event)) WITHOUT ROWID`);
    db.run(`CREATE TRIGGER channel_archive_turn AFTER DELETE ON channel_jobs
      WHEN OLD.state='sent' AND OLD.grant_version='project-v1'
      BEGIN INSERT INTO channel_standalone VALUES(OLD.session,OLD.event,OLD.binding,OLD.grant_version); END`);
    const row =
      db.query(`INSERT INTO channel_jobs(binding,event,session,received,body,state,grant_version)
      VALUES(?,?,?,1,'Текст',?,?)`);
    row.run(owner, "own", session, "sent", grant);
    row.run(owner, "legacy", session, "sent", null);
    row.run(owner, "dependent", session, "sent", history);
    row.run(owner, "start", session, "starting", history);
    row.run(owner, "desktop", desktop, "starting", history);
  });
  const jobs = restart();
  jobs.recover(owner);
  expect(jobs.queue(owner)).toMatchObject([
    { event: "start", grant_version: grant, history_version: history },
    { event: "desktop", grant_version: history, history_version: null },
  ]);
  const check = () => {
    const store = log.channels();
    expect(store.standalone(owner, session, "own")).toBe(true);
    expect(store.standalone(owner, session, "legacy")).toBe(true);
    expect(store.standalone(owner, session, "dependent")).toBe(false);
  };
  check();
  log.transaction(() => {
    for (let i = 0; i < 256; i++) {
      jobs.enqueue(owner, String(i), "", i, "");
      jobs.mark(owner, String(i), "command");
    }
  });
  const reopened = restart();
  check();
  reopened.invalidate(owner, history);
  expect(reopened.queue(owner)).toEqual([]);
  check();
  reopened.invalidate(owner, grant);
  expect(reopened.standalone(owner, session, "own")).toBe(false);
});

test("latest filters by thread before choosing the newest job, even in the same session", () => {
  const store = log.channels();
  for (const [key, thread] of [
    ["first", 13],
    ["main", undefined],
    ["second", 14],
  ] as const) {
    store.enqueue(owner, key, session, Date.now(), key, grant, thread);
    store.mark(owner, key, "sent", key);
  }
  expect(store.latest(owner, session, 13)?.result).toBe("first");
  expect(store.latest(owner, session, null)?.result).toBe("main");
  expect(store.latest(owner, session, 14)?.result).toBe("second");
  expect(store.latest(owner, session, 15)).toBeNull();
  expect(store.latest(owner, session)?.result).toBe("second");
});

const context = JSON.stringify({ body: { material_ids: ["m1", "m2"], model: "test" }, stamp: "a" });

function put(source: "desktop" | "orb" | "tui", event: string, id = session, payload = context) {
  const seq = log.channels().putLocal(id, source, event, "Текст", payload);
  if (seq === null) throw new Error("Expected a new queue item");
  return seq;
}

test("очередь чата объединяет источники по seq, смена приоритета видна и Telegram", () => {
  const jobs = log.channels();
  const other = log.create(toAbsPath(dir));
  expect(jobs.hasPending(session)).toBe(false);
  expect(jobs.pendingHead(session)).toBeNull();
  const at = Date.now();
  const first = put("desktop", "a");
  expect(jobs.pendingHead(session)).toMatchObject({
    seq: first,
    binding: "local:desktop",
    state: "queued",
    now: 0,
    body: "Текст",
    control: context,
    material_ids: '["m1","m2"]',
    grant_version: null,
    history_version: null,
    thread_id: null,
  });
  expect(jobs.pendingHead(session)?.received).toBeGreaterThanOrEqual(at);
  expect(jobs.pendingHead(session)?.received).toBeLessThanOrEqual(Date.now());
  jobs.enqueue(owner, "tg1", session, 5, "Раньше", grant, 42);
  const tg1 = jobs.latest(owner, session)?.seq;
  if (tg1 === undefined) throw new Error("Expected the first Telegram message");
  const second = put("orb", "b");
  jobs.enqueue(owner, "tg2", session, 1, "Позже", grant, 42, ["tg"], "ask", history);
  const third = put("tui", "c");
  const outside = put("desktop", "d", other);
  const tg = jobs.latest(owner, session);
  if (!tg) throw new Error("Expected the second Telegram message");
  expect(jobs.pending(session).map((j) => j.seq)).toEqual([first, tg1, second, tg.seq, third]);
  expect(jobs.pendingSessions()).toEqual([session, other]);
  expect(jobs.hasPending(session)).toBe(true);
  expect(jobs.setPending(other, outside, "now")).toBe(true);
  expect(jobs.setPending(session, third, "now")).toBe(true);
  expect(jobs.setPending(session, tg.seq, "now")).toBe(true);
  expect(jobs.setPending(session, outside, "now")).toBe(false);
  expect(jobs.setPending(other, tg.seq, "remove")).toBe(false);
  expect(jobs.setPending(session, tg.seq, "edit", "Правка")).toBe(true);
  expect(jobs.pendingHead(session)).toMatchObject({
    seq: tg.seq,
    now: 1,
    thread_id: 42,
    grant_version: grant,
    history_version: history,
    control: "ask",
    material_ids: '["tg"]',
    body: "Правка",
  });
  expect(jobs.queue(owner).map((j) => j.event)).toEqual(["tg2", "tg1"]);
  expect(jobs.pending(session).filter((j) => j.now)).toHaveLength(1);
  expect(jobs.setPending(session, second, "now")).toBe(true);
  expect(jobs.pending(session).map((j) => j.seq)).toEqual([second, first, tg1, tg.seq, third]);
  expect(jobs.queue(owner).map((j) => j.event)).toEqual(["tg1", "tg2"]);
  jobs.resetPriority(session);
  expect(jobs.pendingHead(session)?.seq).toBe(first);
  expect(jobs.pendingHead(other)?.now).toBe(1);
});

test("два клиента не захватывают одну запись, возврат сохраняет правки и вложения", () => {
  const jobs = log.channels();
  const seq = put("desktop", "request");
  const peer = new EventLog(path);
  try {
    const other = peer.channels();
    expect(other.putLocal(session, "desktop", "request", "Повтор", context)).toBeNull();
    expect(jobs.setPending(session, seq, "edit")).toBe(false);
    expect(other.setPending(session, seq, "edit", "Изменено")).toBe(true);
    expect(jobs.claimLocal(seq)).toBe(true);
    expect(other.claimLocal(seq)).toBe(false);
    expect(other.hasPending(session)).toBe(false);
    expect(other.pendingSessions()).toEqual([]);
    for (const action of ["edit", "remove", "now"] as const)
      expect(other.setPending(session, seq, action, "Опоздало")).toBe(false);
    jobs.settleLocal(seq, "queued");
    expect(other.pendingHead(session)).toMatchObject({ seq, body: "Изменено", control: context });
    expect(other.pendingMaterialIds()).toEqual(new Set(["m1", "m2"]));
    expect(other.claimLocal(seq)).toBe(true);
    other.settleLocal(seq, "sent");
    jobs.settleLocal(seq, "queued");
    expect(jobs.latest("local:desktop", session)).toMatchObject({
      state: "sent",
      body: "",
      control: null,
      material_ids: null,
    });
    expect(jobs.pendingMaterialIds().size).toBe(0);
    expect(jobs.putLocal(session, "desktop", "request", "Повтор", context)).toBeNull();
  } finally {
    peer.close();
  }
});

test("приоритет обходит паузу ровно для выбранного сообщения, повторный выбор заменяет его", () => {
  const jobs = log.channels();
  const first = put("tui", "first");
  const next = put("orb", "next");
  jobs.pauseQueue(session, "Пауза");
  expect(jobs.claimLocal(first)).toBe(false);
  jobs.setPending(session, next, "now");
  expect(jobs.claimLocal(next)).toBe(true);
  expect(jobs.claimLocal(first)).toBe(false);
  jobs.setPending(session, first, "now");
  jobs.settleLocal(next, "queued");
  expect(jobs.pending(session).map((job) => job.now)).toEqual([1, 0]);
  expect(jobs.claimLocal(first)).toBe(true);
  jobs.settleLocal(first, "interrupted");
  expect(jobs.latest("local:tui", session)).toMatchObject({
    state: "interrupted",
    body: "",
    control: null,
    material_ids: null,
  });
  expect(jobs.claimLocal(next)).toBe(false);
  jobs.pauseQueue(session, null);
  expect(jobs.claimLocal(next)).toBe(true);
});

test("restampLocal обновляет только ожидающие локальные сообщения выбранного чата", () => {
  const jobs = log.channels();
  const other = log.create(toAbsPath(dir));
  const active = put("desktop", "active");
  expect(jobs.claimLocal(active)).toBe(true);
  put("orb", "queued");
  put("tui", "other", other);
  jobs.enqueue(owner, "tg", session, 1, "Текст", grant, 42, ["tg"], "ask");
  const stamp = '["новый", "профиль"]';
  jobs.restampLocal(session, stamp);
  const head = jobs.pendingHead(session);
  expect(JSON.parse(head?.control ?? "")).toEqual({ ...JSON.parse(context), stamp });
  expect(head?.material_ids).toBe('["m1","m2"]');
  expect(jobs.latest("local:desktop", session)?.control).toBe(context);
  expect(jobs.pendingHead(other)?.control).toBe(context);
  expect(jobs.queue(owner)[0]?.control).toBe("ask");
});

test("удаление из очереди очищает локальные данные и сохраняет черновики Telegram для discarded", () => {
  const jobs = log.channels();
  const seq = put("desktop", "local");
  jobs.enqueue(owner, "tg", session, 1, "Текст", grant, 42, ["tg"]);
  const tg = jobs.queue(owner)[0]?.seq ?? -1;
  expect(jobs.claimLocal(tg)).toBe(false);
  jobs.settleLocal(tg, "sent");
  expect(jobs.setPending(session, tg, "remove")).toBe(true);
  expect(jobs.discarded(owner)).toMatchObject([
    { state: "cancelled", body: "", material_ids: '["tg"]' },
  ]);
  expect(jobs.setPending(session, seq, "remove")).toBe(true);
  expect(jobs.setPending(session, seq, "remove")).toBe(false);
  expect(jobs.latest("local:desktop", session)).toMatchObject({
    state: "cancelled",
    body: "",
    material_ids: null,
    control: null,
  });
  expect(jobs.pendingMaterialIds().size).toBe(0);
  expect(jobs.putLocal(session, "desktop", "local", "Повтор", context)).toBeNull();
  expect(jobs.enqueue(owner, "tg", session, 2, "Повтор")).toBe(false);
});

test("после сбоя неопределённый запуск не повторяется, следующие сообщения ждут подтверждения", () => {
  const jobs = log.channels();
  const other = log.create(toAbsPath(dir));
  const empty = log.create(toAbsPath(dir));
  const active = put("desktop", "active");
  jobs.claimLocal(active);
  const following = put(
    "orb",
    "after",
    session,
    JSON.stringify({ body: { material_ids: ["kept"] }, stamp: "b" }),
  );
  jobs.setPending(session, following, "now");
  jobs.enqueue(owner, "tg", session, 1, "Текст", grant, 42, ["tg"]);
  jobs.mark(owner, "tg", "starting");
  jobs.claimLocal(put("desktop", "manual", other));
  jobs.enqueue(owner, "waiting", other, 1, "Ожидает");
  jobs.pauseQueue(other, "Вручную");
  jobs.claimLocal(put("tui", "alone", empty));
  const store = restart();
  expect(store.pendingMaterialIds()).toEqual(new Set(["m1", "m2", "kept", "tg"]));
  store.recoverLocal();
  store.recoverLocal();
  store.settleLocal(active, "queued");
  expect(store.latest("local:desktop", session)).toMatchObject({
    state: "interrupted",
    body: "",
    control: null,
    material_ids: null,
  });
  expect(store.pendingHead(session)).toMatchObject({ seq: following, now: 0 });
  expect(store.pauseReason(session)).toBeTruthy();
  expect(store.claimLocal(following)).toBe(false);
  expect(store.pauseReason(other)).toBe("Вручную");
  expect(store.pauseReason(empty)).toBeNull();
  expect(store.pendingSessions()).toEqual([session, other]);
  expect(store.pendingMaterialIds()).toEqual(new Set(["kept", "tg"]));
  expect(store.latest(owner, session)?.state).toBe("queued");
  store.recover(owner);
  expect(store.latest(owner, session)?.state).toBe("queued");
  expect(store.putLocal(session, "desktop", "active", "Повтор", context)).toBeNull();
});

test("режим общий, пауза и сообщения удаляются вместе с чатом, квитанции сохраняются", () => {
  const jobs = log.channels();
  expect(jobs.queueMode()).toBe("queue");
  jobs.setQueueMode("interrupt");
  put("desktop", "old");
  jobs.pauseQueue(session, "Причина");
  const reopened = restart();
  expect(reopened.pauseReason(session)).toBe("Причина");
  expect(reopened.queueMode()).toBe("interrupt");
  expect(log.delete(session)).toBe(true);
  reopened.pauseQueue(session, "Поздняя пауза");
  expect(reopened.putLocal(session, "desktop", "late", "Текст", context)).toBeNull();
  log.create(toAbsPath(dir), { id: session });
  expect(reopened.pauseReason(session)).toBeNull();
  expect(reopened.hasPending(session)).toBe(false);
  expect(reopened.queueMode()).toBe("interrupt");
  expect(reopened.putLocal(session, "desktop", "old", "Текст", context)).toBeNull();
  reopened.setQueueMode("queue");
  expect(restart().queueMode()).toBe("queue");
});

test("миграция сохраняет FIFO и лимит Telegram, общий список загружает все ожидающие", () => {
  legacyRows(false, (db) => {
    db.run("CREATE INDEX channel_queue ON channel_jobs(binding,state,seq)");
    const row = db.query(
      "INSERT INTO channel_jobs(binding,event,session,received,body,state) VALUES(?,?,?,1,'old','queued')",
    );
    for (let i = 0; i < 19; i++) row.run(owner, String(i), session);
  });
  const jobs = log.channels();
  expect(jobs.pending(session)).toHaveLength(19);
  expect(jobs.pendingHead(session)).toMatchObject({ event: "0", now: 0 });
  const last = jobs.pending(session).at(-1)?.seq ?? -1;
  expect(log.transaction(() => jobs.setPending(session, last, "now"))).toBe(true);
  const reopened = restart();
  expect(reopened.queue(owner)).toHaveLength(17);
  expect(reopened.queue(owner)[0]?.event).toBe("18");
  expect(reopened.pendingHead(session)?.seq).toBe(last);
});

test("квитанции переживают вытеснение, совпадение локального id не меняет историю Telegram", () => {
  const jobs = log.channels();
  jobs.enqueue(owner, "same", session, 1, "Текст", grant);
  jobs.mark(owner, "same", "sent");
  log.transaction(() => {
    for (let i = 0; i < 256; i++) {
      jobs.enqueue(owner, String(i), "", i, "");
      jobs.mark(owner, String(i), "command");
    }
  });
  expect(jobs.latest(owner, session)).toBeNull();
  log.transaction(() => {
    for (let i = 0; i < 257; i++) {
      const seq = put("desktop", i === 0 ? "same" : String(i));
      jobs.claimLocal(seq);
      jobs.settleLocal(seq, "sent");
    }
  });
  expect(jobs.standalone(owner, session, "same")).toBe(true);
  expect(jobs.putLocal(session, "desktop", "same", "Повтор", context)).toBeNull();
  expect(put("orb", "same")).toBeGreaterThan(0);
  expect(jobs.hasPending(session)).toBe(true);
});

test("локальный requestId уникален внутри чата и источника, включая повтор после рестарта", () => {
  const a = log.create(toAbsPath(dir), { id: "a" });
  const b = log.create(toAbsPath(dir), { id: "a:b" });
  const one = put("desktop", "c", a);
  const two = put("desktop", "c", b);
  const three = put("desktop", "b:c", a);
  const jobs = restart();
  expect(jobs.pending(a).map((job) => job.seq)).toEqual([one, three]);
  expect(jobs.pendingHead(b)?.seq).toBe(two);
  for (const id of [a, b]) {
    expect(jobs.putLocal(id, "desktop", "c", "Повтор", context)).toBeNull();
  }
});

test("claimLocal проверяет FIFO и свежий now всех каналов непосредственно при захвате", () => {
  const jobs = log.channels();
  const first = put("desktop", "old");
  const second = put("orb", "later");
  expect(jobs.claimLocal(second)).toBe(false);
  jobs.enqueue(owner, "tg", session, 1, "Текст");
  const tg = jobs.queue(owner)[0]?.seq ?? -1;
  const peer = new EventLog(path);
  try {
    expect(jobs.pendingHead(session)?.seq).toBe(first);
    expect(peer.channels().setPending(session, tg, "now")).toBe(true);
    expect(jobs.claimLocal(first)).toBe(false);
    expect(peer.channels().setPending(session, second, "now")).toBe(true);
    expect(jobs.claimLocal(first)).toBe(false);
    expect(jobs.claimLocal(second)).toBe(true);
    peer.channels().resetPriority(session);
    jobs.settleLocal(second, "queued");
    expect(jobs.pendingHead(session)?.seq).toBe(first);
    expect(jobs.pending(session).some((job) => job.now)).toBe(false);
  } finally {
    peer.close();
  }
});

test("Telegram starting занимает исходное место до запуска локальной очереди", () => {
  const jobs = log.channels();
  jobs.enqueue(owner, "tg", session, 1, "Текст", grant, 42, ["file"], "ask", history);
  jobs.mark(owner, "tg", "starting");
  const local = put("desktop", "next");
  const store = restart();
  store.recoverLocal();
  expect(store.pendingHead(session)).toMatchObject({
    event: "tg",
    state: "queued",
    grant_version: grant,
    history_version: history,
    thread_id: 42,
    control: "ask",
    material_ids: '["file"]',
  });
  expect(store.pauseReason(session)).toBeNull();
  expect(store.claimLocal(local)).toBe(false);
  store.recover(owner);
  expect(store.pending(session)).toHaveLength(2);
  store.mark(owner, "tg", "sent");
  expect(store.claimLocal(local)).toBe(true);
});

for (const state of ["running", "sending"]) {
  test(`Telegram ${state} после аварии прерывается до выдачи зависимого local`, () => {
    const jobs = log.channels();
    jobs.enqueue(owner, "tg", session, 1, "Начатый ход", grant, 42, ["tg"], "ask", history);
    jobs.mark(owner, "tg", state);
    const local = put("tui", "next");
    jobs.setPending(session, local, "now");
    const other = log.create(toAbsPath(dir));
    const unrelated = put("orb", "other", other);
    const store = restart();
    store.recoverLocal();
    expect(store.latest(owner, session)).toMatchObject({ state: "interrupted", body: "" });
    expect(store.pendingHead(session)).toMatchObject({ seq: local, now: 0 });
    expect(store.pauseReason(session)).toBeTruthy();
    expect(store.claimLocal(local)).toBe(false);
    expect(store.claimLocal(unrelated)).toBe(true);
    store.recover(owner);
    expect(store.claimLocal(local)).toBe(false);
    store.pauseQueue(session, null);
    expect(store.claimLocal(local)).toBe(true);
  });
}
