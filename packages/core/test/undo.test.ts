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
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AbsPath,
  gcUndo,
  runArgv,
  toAbsPath,
  UndoJournal,
  type UndoResult,
  undoStateDir,
  withFileLockAsync,
} from "@luna/core";

const HAS_GIT = Bun.which("git") !== null;
const gitTest = test.skipIf(!HAS_GIT);

// Тестовые репозитории не зависят от глобального git-конфига пользователя.
const GIT_ENV: Record<string, string> = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};
let home: string;
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "luna-undo-home-"));
  writeFileSync(join(home, "gitconfig"), "");
  const env = {
    ...GIT_ENV,
    GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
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
beforeEach(() => {
  tmp = toAbsPath(mkdtempSync(join(tmpdir(), "luna-undo-")));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const p = (rel: string) => join(tmp, rel);
/** Журналы сессий проекта в каталоге состояния (вне рабочего дерева). */
const sessions = (...rel: string[]) => join(undoStateDir(tmp), "sessions", ...rel);
const shadowGit = (...args: string[]) =>
  git(`--git-dir=${join(undoStateDir(tmp), "git")}`, ...args);
const read = (rel: string) => readFileSync(p(rel), "utf8");
const write = (rel: string, text: string | Uint8Array) => writeFileSync(p(rel), text);
const bytes = (rel: string) => new Uint8Array(readFileSync(p(rel)));

async function git(...args: string[]): Promise<string> {
  const r = await runArgv(["git", ...args], { cwd: tmp, timeoutMs: 30_000, env: process.env });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.output}`);
  return r.output;
}

async function repo(): Promise<AbsPath> {
  await git("init", "-q");
  await git("config", "user.email", "t@t");
  await git("config", "user.name", "t");
  write("a.txt", "one\n");
  await git("add", ".");
  await git("commit", "-qm", "init");
  return tmp;
}

async function repo2(): Promise<AbsPath> {
  await repo();
  write("b.txt", "bee\n");
  await git("add", ".");
  await git("commit", "-qm", "b");
  return tmp;
}

const open = (sid = "s1") => UndoJournal.open(tmp, sid);
const must = (r: UndoResult | null): UndoResult => {
  expect(r).not.toBeNull();
  return r as UndoResult;
};

describe("UndoJournal", () => {
  gitTest("git undo/redo restores and removes created files", async () => {
    await repo();
    const j = await open();
    expect(j.isGit).toBe(true);
    expect(await j.depth()).toBe(0);
    await j.beginTurn("t1");
    for (const rel of ["a.txt", "new.txt"]) await j.beforeWrite("t1", rel);
    write("a.txt", "two\n");
    write("new.txt", "created\n");
    expect(await j.depth()).toBe(1);
    const res = must(await j.undo());
    expect(res.turnId).toBe("t1");
    expect(read("a.txt")).toBe("one\n");
    expect(existsSync(p("new.txt"))).toBe(false);
    expect(await j.depth()).toBe(0);
    expect(await j.redoDepth()).toBe(1);
    expect(must(await j.redo()).turnId).toBe("t1");
    expect(read("a.txt")).toBe("two\n");
    expect(read("new.txt")).toBe("created\n");
    expect(await j.undo()).not.toBeNull();
    expect(await j.undo()).toBeNull();
  });

  gitTest("git redo is cleared by a new turn and the index is untouched", async () => {
    await repo();
    const j = await open();
    await j.beginTurn("t1");
    write("a.txt", "two\n");
    await j.undo();
    await j.beginTurn("t2");
    expect(await j.redoDepth()).toBe(0);
    expect(await git("diff", "--cached", "--name-only")).toBe("");
  });

  test("journal without git", async () => {
    write("a.txt", "one\n");
    const j = await open();
    expect(j.isGit).toBe(false);
    await j.beginTurn("t1");
    await j.beforeWrite("t1", "a.txt");
    write("a.txt", "two\n");
    await j.beforeWrite("t1", "a.txt"); // второй write в том же ходе хранит первый пре-образ
    write("a.txt", "three\n");
    await j.beforeWrite("t1", "b.txt");
    write("b.txt", "new\n");
    const diff = await j.diff();
    expect(diff).toContain("-one");
    expect(diff).toContain("+three");
    const res = must(await j.undo());
    expect(res.turnId).toBe("t1");
    expect(read("a.txt")).toBe("one\n");
    expect(existsSync(p("b.txt"))).toBe(false);
    await j.redo();
    expect(read("a.txt")).toBe("three\n");
    expect(read("b.txt")).toBe("new\n");
  });

  test("journal diff is a unified diff with a/ and b/ headers", async () => {
    write("a.txt", "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n");
    const j = await open();
    await j.beginTurn("t1");
    await j.beforeWrite("t1", "a.txt");
    write("a.txt", "1\n2\n3\n4\nfive\n6\n7\n8\n9\n10\n");
    expect(await j.diff()).toBe(
      [
        "--- a/a.txt",
        "+++ b/a.txt",
        "@@ -2,7 +2,7 @@",
        " 2",
        " 3",
        " 4",
        "-5",
        "+five",
        " 6",
        " 7",
        " 8",
      ].join("\n"),
    );
  });

  test("a turn without changes still counts", async () => {
    const j = await open();
    await j.beginTurn("t1");
    expect(await j.depth()).toBe(1);
    expect(must(await j.undo()).note).toBe("no file changes in this turn");
  });

  test("gc keeps the named session", async () => {
    for (const sid of ["a", "b", "c"]) await (await UndoJournal.open(tmp, sid)).beginTurn("t");
    await gcUndo(tmp, { keepMax: 1, keep: "a" });
    const left = readdirSync(sessions()).sort();
    expect(left).toContain("a");
    expect(left).toHaveLength(2);
  });

  // -- undo не заявляет успех, когда восстановить не удалось --

  gitTest("undo reports failure when the snapshot is missing", async () => {
    await repo();
    const j = await open();
    await j.beginTurn("t1");
    write("a.txt", "two\n");
    const proto = UndoJournal.prototype as unknown as { snapshotTree: () => Promise<null> };
    const spy = spyOn(proto, "snapshotTree").mockImplementation(async () => null);
    try {
      const res = must(await j.undo());
      expect(res.note).toBe("files could not be restored (no snapshot of the turn)");
    } finally {
      spy.mockRestore();
    }
    // запись хода всё равно откатана, хотя восстановить ничего не удалось
    expect(await j.depth()).toBe(0);
    expect(await j.redoDepth()).toBe(1);
  });

  test("undo notes files that could not be restored", async () => {
    mkdirSync(p("d"));
    const j = await open();
    await j.beginTurn("t1");
    await j.beforeWrite("t1", "d");
    rmSync(p("d"), { recursive: true });
    write("d", "now a file\n");
    const res = must(await j.undo());
    expect(res.note).toContain("could not restore");
    expect(res.note).toContain("d");
  });

  // -- пре-образы вне git байт-в-байт --

  test("journal restores CRLF and binary bytes exactly", async () => {
    write("a.txt", new TextEncoder().encode("one\r\ntwo\r\n"));
    write("b.bin", new Uint8Array([0, 1, 0xff, 0xfe]));
    const j = await open();
    await j.beginTurn("t1");
    await j.beforeWrite("t1", "a.txt");
    await j.beforeWrite("t1", "b.bin");
    write("a.txt", "changed\n");
    write("b.bin", "also changed");
    await j.undo();
    expect(bytes("a.txt")).toEqual(new TextEncoder().encode("one\r\ntwo\r\n"));
    expect(bytes("b.bin")).toEqual(new Uint8Array([0, 1, 0xff, 0xfe]));
  });

  // -- topTurn/discardTop/topRedo --

  gitTest("topTurn and discardTop", async () => {
    await repo();
    const j = await open();
    expect(await j.topTurn()).toBeNull();
    await j.beginTurn("t1");
    expect(await j.topTurn()).toBe("t1");
    await j.beginTurn("t2");
    expect(await j.topTurn()).toBe("t2");
    expect(await j.depth()).toBe(2);
    await j.discardTop();
    expect(await j.topTurn()).toBe("t1");
    expect(await j.depth()).toBe(1);
    write("a.txt", "still there\n");
    expect(read("a.txt")).toBe("still there\n"); // discardTop не трогает файлы
    await j.discardTop();
    expect(await j.topTurn()).toBeNull();
    expect(await j.depth()).toBe(0);
    await j.discardTop(); // пустой журнал — no-op
    expect(await j.depth()).toBe(0);
  });

  gitTest("topRedo", async () => {
    await repo();
    const j = await open();
    expect(await j.topRedo()).toBeNull();
    await j.beginTurn("t1");
    await j.undo();
    expect(await j.topRedo()).toBe("t1");
    await j.redo();
    expect(await j.topRedo()).toBeNull();
  });

  test("parallel beforeWrite keeps every pre-image", async () => {
    const names = Array.from({ length: 16 }, (_, i) => `f${i}.txt`);
    for (const name of names) write(name, `old ${name}\n`);
    const journal = await UndoJournal.open(tmp, "s");
    await journal.beginTurn("t1");
    await Promise.all(
      names.map(async (n) => (await UndoJournal.open(tmp, "s")).beforeWrite("t1", n)),
    );
    for (const name of names) write(name, "new\n");
    await journal.undo();
    for (const n of names) expect(read(n)).toBe(`old ${n}\n`);
  });

  // -- undo/redo трогают только изменённое ходом и не затирают правки пользователя --

  gitTest("git undo keeps user changes made after the turn", async () => {
    await repo2();
    const j = await open();
    await j.beginTurn("t1");
    await j.beforeWrite("t1", "a.txt");
    write("a.txt", "two\n");
    await j.endTurn("t1");
    write("b.txt", "user edit\n");
    write("notes.md", "my notes\n");
    const res = must(await j.undo());
    expect(read("a.txt")).toBe("one\n");
    expect(read("b.txt")).toBe("user edit\n");
    expect(read("notes.md")).toBe("my notes\n");
    expect(res.note).not.toContain("skipped");
    await j.redo();
    expect(read("a.txt")).toBe("two\n");
    expect(read("b.txt")).toBe("user edit\n");
    expect(read("notes.md")).toBe("my notes\n");
  });

  gitTest("git undo skips a turn path the user changed since", async () => {
    await repo2();
    const j = await open();
    await j.beginTurn("t1");
    for (const rel of ["a.txt", "new.txt"]) await j.beforeWrite("t1", rel);
    write("a.txt", "two\n");
    write("new.txt", "created\n");
    await j.endTurn("t1");
    write("a.txt", "user edit\n");
    let res = must(await j.undo());
    expect(read("a.txt")).toBe("user edit\n");
    expect(existsSync(p("new.txt"))).toBe(false);
    expect(res.note).toContain("skipped a.txt: changed since the turn");
    // redo тоже пропускает: содержимое уже не пре-образ хода
    res = must(await j.redo());
    expect(read("a.txt")).toBe("user edit\n");
    expect(read("new.txt")).toBe("created\n");
    expect(res.note).toContain("skipped a.txt: changed since");
  });

  gitTest("git redo skips a path the user changed after the undo", async () => {
    await repo2();
    const j = await open();
    await j.beginTurn("t1");
    for (const rel of ["a.txt", "b.txt"]) await j.beforeWrite("t1", rel);
    write("a.txt", "two\n");
    write("b.txt", "turn b\n");
    await j.endTurn("t1");
    await j.undo();
    write("a.txt", "user edit\n");
    const res = must(await j.redo());
    expect(read("a.txt")).toBe("user edit\n");
    expect(read("b.txt")).toBe("turn b\n");
    expect(res.note).toContain("skipped a.txt");
  });

  test("journal undo and redo skip files the user edited", async () => {
    write("a.txt", "one\n");
    write("b.txt", "bee\n");
    const j = await open();
    await j.beginTurn("t1");
    for (const rel of ["a.txt", "b.txt"]) {
      await j.beforeWrite("t1", rel);
      write(rel, `turn ${rel}\n`);
    }
    await j.endTurn("t1");
    write("b.txt", "user edit\n");
    let res = must(await j.undo());
    expect(read("a.txt")).toBe("one\n");
    expect(read("b.txt")).toBe("user edit\n");
    expect(res.note).toContain("skipped b.txt: changed since the turn");
    write("a.txt", "user again\n");
    res = must(await j.redo());
    expect(read("a.txt")).toBe("user again\n");
    expect(read("b.txt")).toBe("user edit\n");
    expect(res.note).toContain("skipped");
    expect(res.note).toContain("a.txt");
  });

  test("journal undo survives an error mid-restore", async () => {
    for (const rel of ["a.txt", "b.txt", "c.txt"]) write(rel, `old ${rel}\n`);
    const j = await open();
    await j.beginTurn("t1");
    for (const rel of ["a.txt", "b.txt", "c.txt"]) {
      await j.beforeWrite("t1", rel);
      write(rel, "new\n");
    }
    await j.endTurn("t1");
    type Writer = { writeImage: (rel: string, image: unknown) => boolean };
    const proto = UndoJournal.prototype as unknown as Writer;
    const real = proto.writeImage;
    const spy = spyOn(proto, "writeImage").mockImplementation(function (
      this: Writer,
      rel: string,
      image: unknown,
    ) {
      if (rel === "b.txt") throw Object.assign(new Error("read-only"), { code: "EACCES" });
      return real.call(this, rel, image);
    });
    let fresh: UndoJournal;
    try {
      const res = must(await j.undo());
      expect(read("a.txt")).toBe("old a.txt\n");
      expect(read("c.txt")).toBe("old c.txt\n");
      expect(read("b.txt")).toBe("new\n");
      expect(res.note).toContain("could not restore");
      expect(res.note).toContain("b.txt");
      // журнал сохранён: ход переехал в стек redo
      fresh = await open();
      expect(await fresh.depth()).toBe(0);
      expect(await fresh.redoDepth()).toBe(1);
    } finally {
      spy.mockRestore();
    }
    await fresh.redo();
    expect(read("a.txt")).toBe("new\n");
    expect(read("b.txt")).toBe("new\n");
  });

  // -- в git-режиме восстанавливаются только пути файловых инструментов; ход с командами
  // -- восстанавливает весь diff, но называет лишние пути --

  gitTest("git undo leaves files edited outside Luna during the turn", async () => {
    await repo2();
    const j = await open();
    await j.beginTurn("t1");
    await j.beforeWrite("t1", "a.txt");
    write("a.txt", "two\n");
    write("b.txt", "user edit during the turn\n"); // редактор пользователя
    await j.endTurn("t1");
    const res = must(await j.undo());
    expect(read("a.txt")).toBe("one\n");
    expect(read("b.txt")).toBe("user edit during the turn\n");
    expect(res.note).toBe("files restored");
    await j.redo();
    expect(read("a.txt")).toBe("two\n");
    expect(read("b.txt")).toBe("user edit during the turn\n");
  });

  gitTest("git undo of a turn with commands restores and names the extra paths", async () => {
    await repo2();
    const j = await open();
    await j.beginTurn("t1");
    await j.beforeWrite("t1", "a.txt");
    write("a.txt", "two\n");
    await j.noteCommand("t1");
    write("b.txt", "changed by a command\n");
    await j.endTurn("t1");
    const res = must(await j.undo());
    expect(read("a.txt")).toBe("one\n");
    expect(read("b.txt")).toBe("bee\n");
    expect(res.note).toContain("also restored (changed by commands or outside Luna): b.txt");
    expect(res.note).not.toContain("a.txt");
  });

  gitTest("git undo without a recorded end restores only tool paths", async () => {
    await repo2();
    const j = await open();
    await j.beginTurn("t1");
    await j.beforeWrite("t1", "a.txt");
    write("a.txt", "two\n");
    write("b.txt", "user edit\n");
    await j.noteCommand("t1"); // даже с командами: без end «сейчас» — не конец хода
    const res = must(await j.undo()); // без endTurn: процесс умер посреди хода
    expect(read("a.txt")).toBe("one\n");
    expect(read("b.txt")).toBe("user edit\n");
    expect(res.note).not.toContain("also restored");
  });

  test("journal mode keeps pre-images of files named like Object.prototype keys", async () => {
    const names = ["__proto__", "constructor", "toString"];
    for (const name of names) write(name, `old ${name}\n`);
    const j = await open();
    await j.beginTurn("t1");
    for (const name of names) {
      await j.beforeWrite("t1", name);
      write(name, "new\n");
    }
    await j.endTurn("t1");
    expect(must(await j.undo()).note).toBe("files restored");
    for (const name of names) expect(read(name)).toBe(`old ${name}\n`);
    expect(must(await j.redo()).note).toBe("files re-applied");
    for (const name of names) expect(read(name)).toBe("new\n");
    expect(must(await j.undo()).note).toBe("files restored");
    for (const name of names) expect(read(name)).toBe(`old ${name}\n`);
  });

  gitTest("git-mode gc deletes the shadow refs of removed sessions", async () => {
    await repo();
    for (const sid of ["a", "b"]) await (await UndoJournal.open(tmp, sid)).beginTurn("t");
    const refs = async () =>
      (await shadowGit("for-each-ref", "--format=%(refname)", "refs/luna/undo"))
        .split("\n")
        .filter(Boolean)
        .sort();
    expect(await refs()).toEqual(["refs/luna/undo/a", "refs/luna/undo/b"]);
    await gcUndo(tmp, { keepMax: 0, keep: "a" });
    expect(await refs()).toEqual(["refs/luna/undo/a"]);
    expect(readdirSync(sessions())).toEqual(["a"]);
    expect(await git("for-each-ref", "refs/luna")).toBe(""); // репозиторий пользователя не тронут
  });

  test("two processes share one journal without losing updates", async () => {
    const j = await UndoJournal.open(tmp, "s");
    expect(j.isGit).toBe(false);
    await j.beginTurn("t1");
    const count = 60;
    const writer = join(import.meta.dir, "fixtures", "journal-writer.ts");
    const runs = ["a", "b"].map((prefix) =>
      runArgv([process.execPath, writer, tmp, prefix, String(count)], {
        cwd: tmp,
        timeoutMs: 120_000,
        env: process.env,
      }),
    );
    for (const r of await Promise.all(runs)) expect(r).toMatchObject({ exitCode: 0, output: "" });
    const data = JSON.parse(readFileSync(sessions("s", "journal.json"), "utf8"));
    expect(Object.keys(data.turns[0].files)).toHaveLength(2 * count);
  }, 130_000);

  test("reads on an empty journal create nothing", async () => {
    const j = await UndoJournal.open(tmp, "s");
    expect(await j.undo()).toBeNull();
    expect(await j.redo()).toBeNull();
    await j.discardTop();
    await j.beforeWrite("t1", "a.txt");
    await j.noteCommand("t1");
    await j.endTurn("t1");
    expect(existsSync(p(".luna"))).toBe(false);
  });

  test("gc skips a journal whose lock is held", async () => {
    const j = await UndoJournal.open(tmp, "old");
    await j.beginTurn("t1");
    const dir = sessions("old");
    utimesSync(join(dir, "journal.json"), 0, 0);
    await withFileLockAsync(join(dir, "journal.lock"), async () => {
      await gcUndo(tmp, { keepDays: 1, keepMax: 0 });
      expect(existsSync(dir)).toBe(true);
    });
    await gcUndo(tmp, { keepDays: 1, keepMax: 0 });
    expect(existsSync(dir)).toBe(false);
  });

  for (const autocrlf of ["true", "input"]) {
    gitTest(`git undo restores bytes exactly despite core.autocrlf=${autocrlf}`, async () => {
      await repo2();
      await git("config", "core.autocrlf", autocrlf);
      const enc = new TextEncoder();
      write("b.txt", enc.encode("bee\n"));
      write("crlf.txt", enc.encode("one\r\ntwo\r\n"));
      const j = await open();
      await j.beginTurn("t1");
      await j.noteCommand("t1");
      write("b.txt", enc.encode("changed by a command\n"));
      write("crlf.txt", enc.encode("changed\n"));
      await j.endTurn("t1");
      await j.undo();
      expect(bytes("b.txt")).toEqual(enc.encode("bee\n"));
      expect(bytes("crlf.txt")).toEqual(enc.encode("one\r\ntwo\r\n"));
    });
  }
});
