/** Порт `PY/packages/luna-core/tests/test_session.py` (часть про `Session`). */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AbsPath,
  EventLog,
  LunaError,
  runArgv,
  Session,
  toAbsPath,
  UndoJournal,
} from "@luna/core";
import { assistantMessage, messageText, type Usage, userMessage } from "@luna/protocol";
import { BEGIN_TURN, END_TURN } from "../src/util/turnctl.ts";

const HAS_GIT = Bun.which("git") !== null;
const gitTest = test.skipIf(!HAS_GIT);

// git и каталог состояния /undo не зависят от конфигурации пользователя
let home: string;
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "luna-session-home-"));
  writeFileSync(join(home, "gitconfig"), "");
  const env: Record<string, string> = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t",
    XDG_CONFIG_HOME: home,
    XDG_STATE_HOME: join(home, "state"),
  };
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(home, { recursive: true, force: true });
});

let tmp: AbsPath;
let log: EventLog;
beforeEach(() => {
  tmp = toAbsPath(mkdtempSync(join(tmpdir(), "luna-session-")));
  log = new EventLog(join(tmp, ".luna", "sessions.db"));
});
afterEach(() => {
  log.close();
  rmSync(tmp, { recursive: true, force: true });
});

const usage = (input: number, output: number): Usage => ({
  input,
  output,
  cache_read: 0,
  cache_write: 0,
  reasoning: 0,
});

function turn(s: Session, turnId: string, user: string, reply: string): void {
  const u = usage(10, 2);
  s.append("turn_started", { turn_id: turnId });
  s.append("user", { message: userMessage(user) });
  s.append("assistant", { message: assistantMessage([{ type: "text", text: reply }]), usage: u });
  s.append("turn_done", { turn_id: turnId, usage: u, cost: 0.01, stop_reason: "end" });
}

const texts = (s: Session) => s.messages().map(messageText);
const file = (rel: string) => readFileSync(join(tmp, rel), "utf8");

async function initGit(): Promise<void> {
  for (const args of [
    ["init", "-q"],
    ["config", "user.email", "t@t"],
    ["config", "user.name", "t"],
  ]) {
    const r = await runArgv(["git", ...args], { cwd: tmp, timeoutMs: 30_000, env: process.env });
    if (r.exitCode !== 0) throw new Error(r.output);
  }
}

/** Сессия с журналом /undo (как Python `Session.create(log, wd)` с `undo=True`). */
async function journaled(): Promise<Session & { undoJournal: UndoJournal }> {
  const id = Session.create(log, tmp).id;
  const s = Session.open(log, id, { undo: await UndoJournal.open(tmp, id) });
  return s as Session & { undoJournal: UndoJournal };
}

describe("Session", () => {
  test("messages, usage, cost, title", () => {
    const s = Session.create(log, tmp);
    turn(s, "t1", "first question", "answer one");
    turn(s, "t2", "second", "answer two");
    expect(texts(s)).toEqual(["first question", "answer one", "second", "answer two"]);
    expect(s.usage()).toEqual(usage(20, 4));
    expect(s.cost()).toBeCloseTo(0.02);
    expect(s.title).toBe("first question");
    expect(s.turnIds()).toEqual(["t1", "t2"]);
    expect(s.hasUserMessages).toBe(true);
    expect(texts(Session.open(log, s.id))).toEqual(texts(s));
  });

  test("a title from the first non-empty user line, at most 80 characters", () => {
    const s = Session.create(log, tmp);
    s.append("user", { message: userMessage(`\n  ${"я".repeat(90)}\nsecond line`) });
    expect(s.title).toBe("я".repeat(80));
    s.append("user", { message: userMessage("later") });
    expect(s.title).toBe("я".repeat(80));
  });

  test("compaction replaces old messages with a summary", () => {
    const s = Session.create(log, tmp);
    turn(s, "t1", "a", "b");
    const upto = s.records().at(-1)?.seq as number;
    turn(s, "t2", "c", "d");
    s.append("compacted", { summary: "talked about a", upto_seq: upto, removed: 2 });
    const msgs = s.messages();
    expect(messageText(msgs[0] as never)).toContain("talked about a");
    expect(msgs[0]?.role).toBe("user");
    expect(msgs.slice(1).map(messageText)).toEqual(["c", "d"]);
    expect(s.records().length).toBeGreaterThan(8); // полная история остаётся в журнале
  });

  test("undo/redo rewinds the conversation without a journal", async () => {
    const s = Session.create(log, tmp);
    turn(s, "t1", "a", "b");
    turn(s, "t2", "c", "d");
    expect(await s.undoDepth()).toBe(2);
    const res = await s.undo();
    expect(res?.turnId).toBe("t2");
    expect(res?.note).toBe("conversation rewound");
    expect(texts(s)).toEqual(["a", "b"]);
    expect(await s.undoDepth()).toBe(1);
    expect((await s.redo())?.turnId).toBe("t2");
    expect(texts(s).at(-1)).toBe("d");
    await s.undo();
    turn(s, "t3", "e", "f");
    expect(await s.redo()).toBeNull(); // новый ход очищает redo
    expect(texts(s)).toEqual(["a", "b", "e", "f"]);
  });

  test("undo with no turns is null", async () => {
    const s = Session.create(log, tmp);
    expect(await s.undo()).toBeNull();
    expect(await s.redo()).toBeNull();
  });

  gitTest("undo also reverts files", async () => {
    await initGit();
    writeFileSync(join(tmp, "f.txt"), "one");
    const s = await journaled();
    s.append("turn_started", { turn_id: "t1" });
    await s.undoJournal.beginTurn("t1");
    s.append("user", { message: userMessage("edit") });
    await s.undoJournal.beforeWrite("t1", "f.txt"); // что делает цикл перед файловым инструментом
    writeFileSync(join(tmp, "f.txt"), "two");
    const res = await s.undo();
    expect(res?.turnId).toBe("t1");
    expect(file("f.txt")).toBe("one");
    expect(s.messages()).toEqual([]);
  });

  gitTest("undo skips a ghost journal record between two real turns", async () => {
    await initGit();
    writeFileSync(join(tmp, "f.txt"), "zero");
    const s = await journaled();
    const j = s.undoJournal;
    const answer = { message: assistantMessage([{ type: "text", text: "b" }]), usage: usage(1, 1) };

    s.append("turn_started", { turn_id: "t1" });
    await j.beginTurn("t1");
    s.append("user", { message: userMessage("a") });
    s.append("assistant", answer);
    await j.beforeWrite("t1", "f.txt");
    writeFileSync(join(tmp, "f.txt"), "one");

    // ход, отменённый до первой записи сообщения: запись журнала без видимого хода
    s.append("turn_started", { turn_id: "ghost" });
    await j.beginTurn("ghost");
    await j.beforeWrite("ghost", "f.txt");
    writeFileSync(join(tmp, "f.txt"), "ghost");

    s.append("turn_started", { turn_id: "t2" });
    await j.beginTurn("t2");
    s.append("user", { message: userMessage("c") });
    s.append("assistant", {
      message: assistantMessage([{ type: "text", text: "d" }]),
      usage: usage(1, 1),
    });
    await j.beforeWrite("t2", "f.txt");
    writeFileSync(join(tmp, "f.txt"), "two");

    expect((await s.undo())?.turnId).toBe("t2");
    expect(file("f.txt")).toBe("ghost");
    expect(texts(s)).toEqual(["a", "b"]);

    expect((await s.undo())?.turnId).toBe("t1");
    expect(file("f.txt")).toBe("zero");
    expect(s.messages()).toEqual([]);
  });

  gitTest("redo reports the journal's note", async () => {
    await initGit();
    writeFileSync(join(tmp, "f.txt"), "one");
    const s = await journaled();
    s.append("turn_started", { turn_id: "t1" });
    await s.undoJournal.beginTurn("t1");
    s.append("user", { message: userMessage("a") });
    s.append("assistant", {
      message: assistantMessage([{ type: "text", text: "b" }]),
      usage: usage(1, 1),
    });
    await s.undoJournal.beforeWrite("t1", "f.txt");
    writeFileSync(join(tmp, "f.txt"), "two");
    await s.undo();
    const res = await s.redo();
    expect(res?.turnId).toBe("t1");
    expect(res?.note).toContain("files re-applied");
    expect(res?.note).toEndWith("; turn restored");
  });

  gitTest("undo without a journal record leaves files untouched", async () => {
    await initGit();
    writeFileSync(join(tmp, "f.txt"), "one");
    const s = await journaled();
    s.append("turn_started", { turn_id: "t1" });
    // без beginTurn("t1") — у хода нет записи в журнале
    s.append("user", { message: userMessage("a") });
    s.append("assistant", {
      message: assistantMessage([{ type: "text", text: "b" }]),
      usage: usage(1, 1),
    });
    writeFileSync(join(tmp, "f.txt"), "two");
    const res = await s.undo();
    expect(res?.turnId).toBe("t1");
    expect(file("f.txt")).toBe("two");
    expect(res?.note).toContain("not journaled");
    const back = await s.redo();
    expect(back?.note).toBe("files not journaled for this turn; turn restored");
  });

  test("rewind to a seq", async () => {
    const s = Session.create(log, tmp);
    turn(s, "t1", "a", "b");
    const mark = s.records().at(-1)?.seq as number;
    turn(s, "t2", "c", "d");
    turn(s, "t3", "e", "f");
    expect(await s.rewind(mark)).toBe(2);
    expect(texts(s)).toEqual(["a", "b"]);
    expect(s.records().filter((r) => r.type === "rewound").length).toBe(2);
  });

  test("fork copies history up to a seq", () => {
    const s = Session.create(log, tmp);
    turn(s, "t1", "a", "b");
    const mark = s.records().at(-1)?.seq as number;
    turn(s, "t2", "c", "d");
    const child = s.fork(mark);
    expect(texts(child)).toEqual(["a", "b"]);
    const info = log.info(child.id);
    expect(info?.parentId).toBe(s.id);
    expect(info?.forkSeq).toBe(mark);
    expect(child.title).toBe("a");
    expect(texts(s.fork())).toEqual(texts(s));
  });

  test("approvals and the queue", async () => {
    const s = Session.create(log, tmp);
    const fut = s.expectDecision("c1");
    expect(s.pendingApprovals()).toEqual(["c1"]);
    s.decide("c1", { type: "reject", message: "no" });
    expect(await fut).toEqual({ type: "reject", message: "no" });
    expect(s.pendingApprovals()).toEqual([]);
    expect(() => s.decide("missing", { type: "approve" })).toThrow(LunaError);
    expect(() => s.decide("c1", { type: "approve" })).toThrow(LunaError); // уже решено
    s.queue("also check tests");
    expect(s.drainQueue()).toEqual(["also check tests"]);
    expect(s.drainQueue()).toEqual([]);
  });

  test("an invalid decision throws and keeps the approval pending", async () => {
    const s = Session.create(log, tmp);
    const fut = s.expectDecision("c1");
    expect(() => s.decide("c1", { type: "maybe" })).toThrow(LunaError);
    expect(() => s.decide("c1", { type: "edit" })).toThrow(LunaError);
    expect(s.pendingApprovals()).toEqual(["c1"]);
    s.decide("c1", { type: "approve", always: "execute:ls" });
    expect(await fut).toEqual({ type: "approve", always: "execute:ls" });
  });

  test("child approvals route through the parent and cost adds up", async () => {
    const parent = Session.create(log, tmp);
    const child = Session.open(
      log,
      log.create(tmp, { parentId: parent.id, meta: { kind: "subagent" } }),
    );
    parent.adopt(child);
    const fut = child.expectDecision("k1");
    expect(parent.pendingApprovals()).toEqual([`${child.id}:k1`]);
    parent.decide(`${child.id}:k1`, { type: "approve" });
    expect(await fut).toEqual({ type: "approve" });
    turn(child, "c1", "sub", "done");
    turn(parent, "p1", "main", "ok");
    // ветка (fork) не входит в стоимость родителя
    turn(parent.fork(), "f1", "fork", "ok");
    expect(parent.cost()).toBeCloseTo(0.02);
    const seen: unknown[] = [];
    const unsubscribe = parent.subscribe((e) => seen.push(e));
    parent.notify("ping");
    unsubscribe();
    parent.notify("pong");
    expect(seen).toEqual(["ping"]);
    parent.release(child);
    child.expectDecision("k2");
    expect(parent.pendingApprovals()).toEqual([]);
  });

  test("prefixed approval ids reach only the child", async () => {
    const parent = Session.create(log, tmp);
    const child = Session.open(log, log.create(tmp, { parentId: parent.id }));
    parent.adopt(child);
    let mineDone = false;
    void parent.expectDecision("call_0").then(() => {
      mineDone = true;
    });
    const theirs = child.expectDecision("call_0");
    parent.decide(`${child.id}:call_0`, { type: "approve" });
    expect(await theirs).toEqual({ type: "approve" });
    expect(mineDone).toBe(false);
    expect(parent.pendingApprovals()).toEqual(["call_0"]);
  });

  test("pending approvals prefix child ids and siblings do not collide", async () => {
    const parent = Session.create(log, tmp);
    const a = Session.create(log, tmp);
    const b = Session.create(log, tmp);
    const grand = Session.create(log, tmp);
    parent.adopt(a);
    parent.adopt(b);
    a.adopt(grand);
    const settled = new Set<string>();
    const track = (name: string, p: Promise<unknown>) =>
      p.then(
        () => settled.add(name),
        () => {},
      );
    const fa = a.expectDecision("c1");
    const fb = b.expectDecision("c1");
    const fg = grand.expectDecision("c1");
    track("a", fa);
    expect(parent.pendingApprovals().sort()).toEqual(
      [`${a.id}:c1`, `${b.id}:c1`, `${a.id}:${grand.id}:c1`].sort(),
    );
    expect(() => parent.decide("c1", { type: "approve" })).toThrow(LunaError); // без префикса — нет
    parent.decide(`${b.id}:c1`, { type: "approve" });
    expect(await fb).toEqual({ type: "approve" });
    parent.decide(`${a.id}:${grand.id}:c1`, { type: "reject", message: "no" });
    expect((await fg).type).toBe("reject");
    await Bun.sleep(0);
    expect(settled.has("a")).toBe(false);
  });

  test("a broken listener does not stop the others", () => {
    const warned = spyOn(console, "warn").mockImplementation(() => {});
    const s = Session.create(log, tmp);
    const seen: unknown[] = [];
    s.subscribe(() => {
      throw new Error("broken");
    });
    s.subscribe((e) => seen.push(e));
    s.notify("ping");
    expect(seen).toEqual(["ping"]);
    expect(warned).toHaveBeenCalledWith("session listener failed: broken");
    warned.mockRestore();
  });

  test("turn flags", async () => {
    const s = Session.create(log, tmp);
    expect(s.cancelTurn()).toBe(false);
    // управление ходом — не публичный API: сервер не может закончить живой ход
    for (const name of ["beginTurn", "endTurn", "withdraw"]) expect(name in s).toBe(false);
    const cancel = s[BEGIN_TURN]();
    expect(() => s[BEGIN_TURN]()).toThrow(LunaError);
    const fut = s.expectDecision("c1");
    expect(s.busy).toBe(true);
    expect(s.cancelTurn()).toBe(true);
    expect(cancel.aborted).toBe(true);
    s[END_TURN]();
    expect(s.busy).toBe(false);
    // конец хода снимает ожидающие подтверждения
    expect(s.pendingApprovals()).toEqual([]);
    await expect(fut).rejects.toThrow(LunaError);
  });

  test("export formats", () => {
    const s = Session.create(log, tmp);
    turn(s, "t1", "hello <world>", "hi");
    const md = s.export("md");
    expect(md).toStartWith("# hello <world>\n\n## You\n\nhello <world>\n\n## Luna\n\nhi\n");
    expect(s.export("html")).toContain("&lt;world&gt;");
    const data = JSON.parse(s.export("json"));
    expect(data.id).toBe(s.id);
    expect(data.records[0].type).toBe("turn_started");
    expect(() => s.export("pdf" as never)).toThrow("unknown export format 'pdf'");
  });

  test("export shows tool calls and results", () => {
    const s = Session.create(log, tmp);
    s.append("turn_started", { turn_id: "t1" });
    s.append("user", { message: userMessage("go") });
    s.append("assistant", {
      message: assistantMessage([
        { type: "tool_call", id: "c1", name: "ls", args: { path: "дир" }, extra: {} },
      ]),
      usage: usage(1, 1),
    });
    const md = s.export("md");
    expect(md).toContain('## Luna\n\n→ ls({"path": "дир"})');
    // незавершённый вызов закрыт синтетическим результатом
    expect(md).toContain("## ls (error)\n\ncancelled: the call did not finish");
  });

  test("todos are the latest plan", () => {
    const s = Session.create(log, tmp);
    expect(s.todos()).toEqual([]);
    s.append("todos", { todos: [{ content: "a", status: "pending" }] });
    s.append("todos", { todos: [{ content: "b", status: "completed" }] });
    expect(s.todos()).toEqual([{ content: "b", status: "completed" }]);
  });

  test("opening a missing session throws", () => {
    expect(() => Session.open(log, "nope")).toThrow("no session 'nope'");
  });
});
