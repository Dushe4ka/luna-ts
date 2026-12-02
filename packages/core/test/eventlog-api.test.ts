import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  conversations,
  descendants,
  EventLog,
  isConversation,
  makeTitle,
  ProjectIndex,
  type SessionInfo,
  toAbsPath,
} from "@luna/core";
import { userMessage } from "@luna/protocol";

const wd = toAbsPath(tmpdir());
let dirs: string[] = [];
let logs: EventLog[] = [];
let indexes: ProjectIndex[] = [];
afterEach(() => {
  for (const l of logs) l.close();
  logs = [];
  for (const p of indexes) p.close();
  indexes = [];
  const pending = dirs;
  dirs = [];
  for (const d of pending) {
    rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
function fileLog(name = "s.db"): { log: EventLog; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "elog-"));
  dirs.push(dir);
  const path = join(dir, name);
  const log = new EventLog(path);
  logs.push(log);
  return { log, path };
}
function setTimes(path: string, times: Record<string, [number, number]>): void {
  const raw = new Database(path);
  for (const [id, [created, updated]] of Object.entries(times)) {
    raw.run("UPDATE sessions SET created = ?, updated = ? WHERE id = ?", [created, updated, id]);
  }
  raw.close();
}
const turn = (log: EventLog, id: string, turnId: string) => {
  log.append(id, "turn_started", { turn_id: turnId });
  log.append(id, "user", { message: userMessage(turnId) });
  log.append(id, "turn_done", { turn_id: turnId });
};

describe("EventLog API (port of test_session.py)", () => {
  test("create stores meta; info returns it", () => {
    const { log } = fileLog();
    const id = log.create(wd, { title: "hello", meta: { kind: "subagent" } });
    expect(log.info(id)).toMatchObject({ title: "hello", meta: { kind: "subagent" } });
    expect(log.info(log.create(wd))?.meta).toEqual({});
  });

  test("fork copies history up to seq", () => {
    const { log } = fileLog();
    const id = log.create(wd, { title: "w" });
    turn(log, id, "a");
    const mark = log.records(id).at(-1)?.seq ?? 0;
    turn(log, id, "b");
    const child = log.fork(id, mark, {});
    expect(log.records(child).length).toBe(mark);
    expect(log.records(child).map((r) => r.seq)).toEqual([1, 2, 3]);
    expect(log.info(child)).toMatchObject({
      parentId: id,
      forkSeq: mark,
      title: "w",
      meta: { kind: "fork" },
    });
    expect(log.fork(id, null, {})).not.toBe(child);
  });

  test("fork honours an overridden workdir and title", () => {
    const { log } = fileLog();
    const id = log.create(wd, { title: "w" });
    turn(log, id, "a");
    const other = toAbsPath(join(tmpdir(), "fork-wd"));
    const child = log.fork(id, null, { workdir: other, title: "renamed" });
    expect(log.info(child)).toMatchObject({ workdir: other, title: "renamed", parentId: id });
  });

  test("fork of a missing session throws and leaves no rows", () => {
    const { log } = fileLog();
    expect(() => log.fork("nope", null, {})).toThrow(/no session/);
    expect(log.list(undefined).length).toBe(0);
  });

  test("fork is atomic", () => {
    const { log, path } = fileLog();
    const id = log.create(wd);
    turn(log, id, "a");
    const raw = new Database(path);
    raw.run(
      `CREATE TRIGGER boom BEFORE INSERT ON events WHEN NEW.session_id != '${id}' AND NEW.seq = 3 BEGIN SELECT RAISE(ABORT, 'boom'); END`,
    );
    raw.close();
    expect(() => log.fork(id, null, {})).toThrow(/boom/);
    expect(log.list().map((i) => i.id)).toEqual([id]);
  });

  test("delete cascades to subagent/background children but keeps forks", () => {
    const { log } = fileLog();
    const root = log.create(wd);
    const sub = log.create(wd, { parentId: root, meta: { kind: "subagent" } });
    const grand = log.create(wd, { parentId: sub, meta: { kind: "subagent" } });
    const bg = log.create(wd, { parentId: root, meta: { kind: "background" } });
    const fork = log.create(wd, { parentId: root, forkSeq: 1, meta: { kind: "fork" } });
    const forkChild = log.create(wd, { parentId: fork, meta: { kind: "subagent" } });
    for (const s of [root, sub, grand, bg, fork, forkChild]) log.append(s, "todos", { x: 1 });

    expect(log.delete(root)).toBe(true);
    for (const s of [root, sub, grand, bg]) {
      expect(log.info(s)).toBeNull();
      expect(log.records(s)).toEqual([]);
    }
    const kept = log.info(fork);
    expect(kept?.parentId).toBeNull();
    expect(kept?.forkSeq).toBe(1);
    expect(kept?.meta).toEqual({ kind: "fork" });
    expect(log.records(fork).length).toBe(1);
    expect(log.info(forkChild)?.parentId).toBe(fork);
    expect(log.delete(root)).toBe(false);
  });

  test("delete is one transaction", () => {
    const { log, path } = fileLog();
    const root = log.create(wd);
    const child = log.create(wd, { parentId: root, meta: { kind: "subagent" } });
    log.append(root, "todos", {});
    log.append(child, "todos", {});
    const raw = new Database(path);
    raw.run(
      `CREATE TRIGGER boom BEFORE DELETE ON sessions WHEN OLD.id = '${child}' BEGIN SELECT RAISE(ABORT, 'boom'); END`,
    );
    raw.close();
    expect(() => log.delete(root)).toThrow(/boom/);
    expect(log.info(root)).not.toBeNull();
    expect(log.info(child)).not.toBeNull();
    expect(log.records(root).length).toBe(1);
    expect(log.records(child).length).toBe(1);
  });

  test("append to a deleted session throws and leaves no rows", () => {
    const { log, path } = fileLog();
    const id = log.create(wd);
    log.delete(id);
    expect(() => log.append(id, "user", { message: userMessage("hi") })).toThrow(/no session/);
    const raw = new Database(path);
    expect(raw.query("SELECT COUNT(*) AS n FROM events").get()).toEqual({ n: 0 });
    raw.close();
  });

  test("delete forgets the assembly journal rows when the table exists", () => {
    const { log, path } = fileLog();
    const raw = new Database(path);
    raw.run("CREATE TABLE subagent_runs(parent_session TEXT, child_session TEXT)");
    const parent = log.create(wd);
    const child = log.create(wd, { parentId: parent });
    const other = log.create(wd);
    raw.run("INSERT INTO subagent_runs VALUES (?, ?)", [parent, child]);
    raw.run("INSERT INTO subagent_runs VALUES (?, ?)", [other, "c2"]);
    expect(log.delete(parent)).toBe(true);
    expect(raw.query("SELECT parent_session AS p FROM subagent_runs").all()).toEqual([
      { p: other },
    ]);
    raw.close();
  });

  test("delete without a journal table still works", () => {
    const { log } = fileLog();
    expect(log.delete(log.create(wd))).toBe(true);
  });

  test("prune removes old sessions only", () => {
    const { log, path } = fileLog();
    const old = log.create(wd);
    const fresh = log.create(wd);
    const raw = new Database(path);
    raw.run("UPDATE sessions SET updated = 0 WHERE id = ?", [old]);
    raw.close();
    expect(log.prune(30, toAbsPath(join(tmpdir(), "elsewhere")))).toBe(0);
    expect(log.info(old)).not.toBeNull();
    expect(log.prune(30, wd)).toBe(1);
    expect(log.info(old)).toBeNull();
    expect(log.info(fresh)).not.toBeNull();
    expect(log.prune(30)).toBe(0);
  });

  test("children are ordered by creation", () => {
    const { log, path } = fileLog();
    const root = log.create(wd);
    const b = log.create(wd, { parentId: root });
    const a = log.create(wd, { parentId: root });
    log.create(wd);
    setTimes(path, { [a]: [1, 1], [b]: [2, 2] });
    expect(log.children(root).map((i) => i.id)).toEqual([a, b]);
  });

  test("setMeta merges, ignores missing sessions, keeps every key across connections", () => {
    const { log, path } = fileLog();
    const other = new EventLog(path);
    logs.push(other);
    const id = log.create(wd, { meta: { kind: "subagent" } });
    log.setMeta(id, { a: 1 });
    other.setMeta(id, { b: 2 });
    log.setMeta(id, { a: 3 });
    expect(log.info(id)?.meta).toEqual({ kind: "subagent", a: 3, b: 2 });
    log.setMeta("missing", { a: 1 });
    expect(log.info("missing")).toBeNull();
  });

  test("list filters by workdir, orders by updated and honours the limit", () => {
    const { log, path } = fileLog();
    const other = toAbsPath(join(tmpdir(), "other-wd"));
    const a = log.create(wd);
    const b = log.create(wd);
    const c = log.create(other);
    setTimes(path, { [a]: [1, 1], [b]: [2, 2], [c]: [3, 3] });
    expect(log.list(wd).map((i) => i.id)).toEqual([b, a]);
    expect(log.list().map((i) => i.id)).toEqual([c, b, a]);
    expect(log.list(undefined, 2).length).toBe(2);
  });
});

describe("schema migration", () => {
  test("a database created by phases 1-3 opens without data loss", () => {
    const dir = mkdtempSync(join(tmpdir(), "elog-old-"));
    dirs.push(dir);
    const path = join(dir, "luna.db");
    const raw = new Database(path);
    // схема фаз 1-3, как она была записана на диск
    raw.run(`CREATE TABLE sessions(
      id TEXT PRIMARY KEY, workdir TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
      created REAL NOT NULL, updated REAL NOT NULL, parent_id TEXT, fork_seq INTEGER,
      meta TEXT NOT NULL DEFAULT '{}')`);
    raw.run(`CREATE TABLE events(
      session_id TEXT NOT NULL, seq INTEGER NOT NULL, ts REAL NOT NULL, type TEXT NOT NULL,
      payload TEXT NOT NULL, v INTEGER NOT NULL, PRIMARY KEY (session_id, seq))`);
    raw.run("INSERT INTO sessions VALUES ('old', ?, 'legacy', 1, 2, NULL, NULL, '{}')", [wd]);
    raw.run("INSERT INTO events VALUES ('old', 1, 1, 'user', ?, 1)", [
      JSON.stringify({ message: userMessage("hi") }),
    ]);
    raw.close();
    const projects = new ProjectIndex(path);
    indexes.push(projects);
    projects.trust(wd);
    const log = new EventLog(path);
    logs.push(log);
    expect(log.info("old")).toMatchObject({ title: "legacy", meta: {} });
    expect(log.records("old").length).toBe(1);
    expect(log.append("old", "turn_done", {})).toBe(2);
    expect(projects.isTrusted(wd)).toBe(true);
    expect(log.delete(log.fork("old", null, {}))).toBe(true);
  });

  test("a database without the meta column gets it", () => {
    const dir = mkdtempSync(join(tmpdir(), "elog-old-"));
    dirs.push(dir);
    const path = join(dir, "luna.db");
    const raw = new Database(path);
    raw.run(`CREATE TABLE sessions(
      id TEXT PRIMARY KEY, workdir TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
      created REAL NOT NULL, updated REAL NOT NULL, parent_id TEXT, fork_seq INTEGER)`);
    raw.run("INSERT INTO sessions VALUES ('old', ?, 't', 1, 2, NULL, NULL)", [wd]);
    raw.close();
    const log = new EventLog(path);
    logs.push(log);
    expect(log.info("old")?.meta).toEqual({});
    log.setMeta("old", { k: 1 });
    expect(log.info("old")?.meta).toEqual({ k: 1 });
  });
});

describe("store helpers (port of tests/test_store.py)", () => {
  test("makeTitle collapses whitespace and truncates", () => {
    expect(makeTitle("  hello   world\n")).toBe("hello world");
    expect(makeTitle("x".repeat(100))).toBe(`${"x".repeat(72)}…`);
    expect(makeTitle("x".repeat(72))).toBe("x".repeat(72));
    // значения сняты с реального Python
    expect(makeTitle(`${"x".repeat(71)}😀😀`)).toBe(`${"x".repeat(71)}😀…`);
    expect(makeTitle("😀".repeat(40))).toBe("😀".repeat(40));
    expect(makeTitle("\x1fa\x1fb\x1f")).toBe("a b");
    expect(makeTitle("\ufeffab\ufeff")).toBe("\ufeffab\ufeff");
    expect(makeTitle("a\x1cb\x85c\u200bd\xa0e")).toBe("a b c\u200bd e");
  });

  test("conversations skip children and empty sessions", () => {
    const { log } = fileLog();
    const real = log.create(wd, { title: "real" });
    log.append(real, "user", { message: userMessage("hi") });
    log.create(wd, { title: "empty" });
    const child = log.create(wd, { title: "child", parentId: real });
    log.append(child, "user", { message: userMessage("sub") });
    expect(conversations(log, wd).map((i) => i.id)).toEqual([real]);
  });

  test("a fork is a conversation but a subagent is not", () => {
    const { log } = fileLog();
    const parent = log.create(wd, { title: "work" });
    log.append(parent, "user", { message: userMessage("hi") });
    const fork = log.fork(parent, null, {});
    const sub = log.create(wd, { parentId: parent, meta: { kind: "subagent" } });
    log.append(sub, "user", { message: userMessage("sub") });
    expect(new Set(conversations(log, wd).map((i) => i.id))).toEqual(new Set([parent, fork]));
    expect(isConversation(log.children(parent).find((i) => i.id === sub) as SessionInfo)).toBe(
      false,
    );
    expect(isConversation(log.children(parent).find((i) => i.id === fork) as SessionInfo)).toBe(
      true,
    );
  });

  test("descendants are children before parents and skip forks", () => {
    const { log } = fileLog();
    const root = log.create(wd);
    const child = log.create(wd, { parentId: root });
    const grand = log.create(wd, { parentId: child });
    const fork = log.create(wd, { parentId: root, meta: { kind: "fork" } });
    expect(descendants(log, root)).toEqual([grand, child]);
    expect(descendants(log, root)).not.toContain(fork);
  });

  test("conversations survive many newer child runs; limit applies after filtering", () => {
    const { log } = fileLog();
    const real = log.create(wd, { title: "real" });
    log.append(real, "user", { message: userMessage("hi") });
    for (let i = 0; i < 120; i++) {
      const c = log.create(wd, { parentId: real, meta: { kind: "subagent" } });
      log.append(c, "user", { message: userMessage("x") });
    }
    expect(conversations(log, wd).map((i) => i.id)).toEqual([real]);
    expect(conversations(log, undefined).map((i) => i.id)).toEqual([real]);
    expect(conversations(log, wd, 1).length).toBe(1);
  });
});
