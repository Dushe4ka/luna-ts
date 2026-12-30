import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog } from "@luna/core";
import { SessionStateStore } from "../src/session-state.ts";
import { dbPath } from "../src/store.ts";

let tmp: string;
let env: Record<string, string | undefined>;
const stores: SessionStateStore[] = [];
const open = (e = env) => {
  const store = new SessionStateStore(e);
  stores.push(store);
  return store;
};

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "состояние-"));
  env = { HOME: tmp, XDG_CONFIG_HOME: join(tmp, "cfg"), LUNA_DB: join(tmp, "luna.db") };
});
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("SessionStateStore", () => {
  test("unknown session loads defaults", () => {
    const state = open().load("t1", tmp);
    expect(state.sessionId).toBe("t1");
    expect(state.workdir).toBe(tmp);
    expect(state.provider).toBeNull();
    expect(state.model).toBeNull();
    expect(state.plan).toBe(false);
    expect(state.pinned.paths).toEqual([]);
    expect(state.pendingDiagnostics).toBe("");
    expect(state.dirtyBefore).toEqual([]);
    expect(state.mutated).toBe(false);
    expect(state.fixupTurn).toBeNull();
    expect("usage" in state).toBe(false);
  });

  test("every field round-trips", () => {
    const store = open();
    const state = store.load("t1", tmp);
    state.provider = "openai";
    state.model = "gpt-5";
    state.plan = true;
    state.pinned.add("a.py", "b.py");
    state.pendingDiagnostics = "a.py:1 E501";
    state.mutated = true;
    state.fixupTurn = "turn";
    state.dirtyBefore = ["x"];
    store.save(state);

    const again = open().load("t1", tmp);
    expect([again.provider, again.model, again.plan]).toEqual(["openai", "gpt-5", true]);
    expect(again.pinned.paths).toEqual(["a.py", "b.py"]);
    expect(again.pendingDiagnostics).toBe("a.py:1 E501");
    // учёт pipeline на ход живёт только в памяти
    expect([again.mutated, again.fixupTurn, again.dirtyBefore]).toEqual([false, null, []]);
  });

  test("an old table with a usage column still works", () => {
    const db = new Database(dbPath(env), { create: true });
    db.run(
      "CREATE TABLE luna_session_state (thread_id TEXT PRIMARY KEY, workdir TEXT NOT NULL, " +
        "provider TEXT, model TEXT, plan INTEGER NOT NULL DEFAULT 0, " +
        "pinned TEXT NOT NULL DEFAULT '[]', pending_diagnostics TEXT NOT NULL DEFAULT '', " +
        "usage TEXT NOT NULL DEFAULT '[]')",
    );
    db.close();
    const store = open();
    const state = store.load("t1", tmp);
    state.plan = true;
    store.save(state);
    store.save(state); // и путь upsert
    expect(open().load("t1", tmp).plan).toBe(true);
  });

  test("access: an old table gets the column; the level round-trips; junk is null", () => {
    const db = new Database(dbPath(env), { create: true });
    db.run(
      "CREATE TABLE luna_session_state (thread_id TEXT PRIMARY KEY, workdir TEXT NOT NULL, " +
        "provider TEXT, model TEXT, plan INTEGER NOT NULL DEFAULT 0, " +
        "pinned TEXT NOT NULL DEFAULT '[]', pending_diagnostics TEXT NOT NULL DEFAULT '')",
    );
    db.run("INSERT INTO luna_session_state(thread_id, workdir) VALUES ('old', ?)", [tmp]);
    db.close();
    const store = open();
    expect(store.load("old", tmp).access).toBeNull();
    const state = store.load("t1", tmp);
    expect(state.access).toBeNull();
    state.access = "edits";
    store.save(state);
    expect(open().load("t1", tmp).access).toBe("edits");
    const raw = new Database(dbPath(env));
    raw.run("UPDATE luna_session_state SET access = 'всё' WHERE thread_id = 't1'");
    raw.close();
    expect(open().load("t1", tmp).access).toBeNull();
  });

  test("sessions do not share state", () => {
    const store = open();
    const one = store.load("t1", tmp);
    one.plan = true;
    store.save(one);
    expect(store.load("t2", tmp).plan).toBe(false);
  });

  test("degrades to defaults when the db cannot open", () => {
    const blocker = join(tmp, "blocker");
    writeFileSync(blocker, "x");
    const store = open({ HOME: tmp, XDG_CONFIG_HOME: join(blocker, "cfg") });
    expect(store.ok).toBe(false);
    const state = store.load("t1", tmp);
    state.plan = true;
    store.save(state); // ничего не делает и не бросает
    expect(store.load("t1", tmp).plan).toBe(false);
  });
});

test("статусы восстанавливаются до первого клиента, закрытие хранилища не закрывает журнал", () => {
  const path = dbPath(env);
  const first = open();
  first.markStarted("interrupted", tmp, 123);
  first.close();
  const log = new EventLog(path);
  const state = new SessionStateStore(env, log);
  try {
    expect(state.recoverInterrupted("Прервано")).toEqual(["interrupted"]);
    expect(state.recoverInterrupted("Снова")).toEqual([]);
    const reader = open();
    expect(reader.status("interrupted")).toMatchObject({
      runningSince: null,
      outcome: "error",
      error: "Прервано",
    });
    state.markStarted("next", tmp, 456);
    expect(reader.status("next")?.runningSince).toBe(456);
    state.close();
    expect(state.ok).toBe(false);
    expect(log.info("absent")).toBeNull();
  } finally {
    state.close();
    log.close();
  }
});

test("сторонний журнал не получает статусы другого профиля", () => {
  const other = join(tmp, "other.db");
  const log = new EventLog(other);
  const first = open();
  first.markStarted("local", tmp, 123);
  const state = new SessionStateStore(env, log);
  try {
    expect(state.recoverInterrupted("Прервано")).toEqual(["local"]);
    expect(first.status("local")?.outcome).toBe("error");
    const check = new Database(other, { readonly: true });
    try {
      expect(
        check.query("SELECT 1 FROM sqlite_schema WHERE name='luna_session_state'").get(),
      ).toBeNull();
    } finally {
      check.close();
    }
  } finally {
    state.close();
    log.close();
  }
});

test("неудачная инициализация статусов откатывается вместе с миграцией", () => {
  const path = dbPath(env);
  const log = new EventLog(path);
  try {
    expect(() =>
      log.withSessionState(path, (db) => {
        db.run("CREATE TABLE state_probe (id INTEGER PRIMARY KEY)");
        throw Error("сбой");
      }),
    ).toThrow("сбой");
    expect(
      log.withSessionState(path, (db) => {
        expect(db.query("SELECT 1 FROM sqlite_schema WHERE name='state_probe'").get()).toBeNull();
        return [];
      }),
    ).toEqual([]);
  } finally {
    log.close();
  }
});

test.each([true, false])(
  "первое чтение plan внутри транзакции журнала, восстановление %s",
  (recover) => {
    const first = open();
    const before = first.load("plan", tmp);
    before.plan = true;
    first.save(before);
    first.close();
    const log = new EventLog(dbPath(env));
    const state = new SessionStateStore(env, log);
    try {
      if (recover) expect(state.recoverInterrupted("Прервано")).toEqual([]);
      expect(log.transaction(() => state.load("plan", tmp).plan)).toBe(true);
      expect(state.ok).toBe(true);
    } finally {
      state.close();
      log.close();
    }
  },
);

test("новая база сервера получает полную схему до первого чтения статусов", () => {
  const path = dbPath(env);
  const log = new EventLog(path);
  const state = new SessionStateStore(env, log);
  try {
    const reader = new Database(path, { readonly: true });
    try {
      expect(
        reader.query("SELECT thread_id, plan, access, reminder FROM luna_session_state").all(),
      ).toEqual([]);
    } finally {
      reader.close();
    }
    expect(log.transaction(() => state.load("new", tmp).plan)).toBe(false);
    expect(state.ok).toBe(true);
  } finally {
    state.close();
    log.close();
  }
});
