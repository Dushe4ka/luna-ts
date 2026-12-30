import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DB_SCHEMA_VERSION, EventLog, runArgv, toAbsPath } from "@luna/core";
import { ChannelStore } from "../src/store/channel.ts";

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "store-open-"));
  path = join(dir, "luna.db");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const legacySessions = `CREATE TABLE sessions(
  id TEXT PRIMARY KEY, workdir TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
  created REAL NOT NULL, updated REAL NOT NULL, parent_id TEXT, fork_seq INTEGER);
  INSERT INTO sessions VALUES ('old','project','legacy',1,2,NULL,NULL)`;

test("сбой создания индекса откатывает схему и версию журнала вместе с миграцией meta", () => {
  const db = new Database(path, { create: true });
  try {
    db.run(legacySessions);
    db.run("CREATE TABLE sessions_task_tree(x)");
    expect(() => new EventLog(path)).toThrow(/sessions_task_tree/);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 0 });
    expect(
      db.query("SELECT 1 FROM pragma_table_info('sessions') WHERE name='meta'").get(),
    ).toBeNull();
    expect(db.query("SELECT 1 FROM sqlite_schema WHERE name='events'").get()).toBeNull();
    db.run("DROP TABLE sessions_task_tree");
    const log = new EventLog(path);
    try {
      expect(log.info("old")).toMatchObject({ title: "legacy", meta: {} });
      expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: DB_SCHEMA_VERSION });
    } finally {
      log.close();
    }
  } finally {
    db.close();
  }
});

test("откат первого обращения к каналам не оставляет хранилище без таблиц", () => {
  const log = new EventLog(path);
  try {
    const id = log.create(toAbsPath(dir));
    expect(() =>
      log.transaction(() => {
        log.channels().setWorkflowSubscription("owner", id, "flow", 1, "chat");
        throw Error("rollback");
      }),
    ).toThrow("rollback");
    const store = log.channels();
    expect(store.workflowSubscriptions("owner", id)).toEqual([]);
    expect(store.queue("owner")).toEqual([]);
    expect(store.topicFor("owner", id)).toBeNull();
    expect(log.channels()).toBe(store);
  } finally {
    log.close();
  }
});

test("повторное открытие каналов без DDL, после потери триггера и индекса они восстанавливаются", () => {
  const log = new EventLog(path);
  const db = new Database(path);
  try {
    const id = log.create(toAbsPath(dir));
    const first = log.channels();
    first.setWorkflowSubscription("owner", id, "flow", 1, "chat");
    first.receivePart("owner", "event", id, "album", "[]", "body", 1, 10);
    const run = spyOn(db, "run");
    try {
      const reopened = new ChannelStore(db);
      expect(reopened.workflowSubscriptions("owner", id)).toHaveLength(1);
      expect(run.mock.calls.some(([sql]) => /CREATE|ALTER|DROP/i.test(sql))).toBeFalse();
    } finally {
      run.mockRestore();
    }
    db.run("DROP TRIGGER channel_workflow_deleted; DROP INDEX channel_queue");
    const restored = new ChannelStore(db);
    expect(
      db.query("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='channel_queue'").get(),
    ).not.toBeNull();
    expect(log.delete(id)).toBeTrue();
    expect(restored.workflowSubscriptions("owner", id)).toEqual([]);
    expect(restored.pendingBatches("owner")).toEqual([]);
    expect(restored.receivedPart("owner", "event")).toBeTrue();
    expect(db.query("SELECT batch,payload FROM channel_parts").get()).toEqual({
      batch: null,
      payload: null,
    });
  } finally {
    db.close();
    log.close();
  }
});

test("новый user_version не скрывает пропущенную колонку очереди и не понижается", () => {
  const first = new EventLog(path);
  try {
    const id = first.create(toAbsPath(dir));
    first.channels().enqueue("owner", "pending", id, 1, "text");
  } finally {
    first.close();
  }
  const db = new Database(path);
  try {
    // Имена и количество объектов схемы не меняются.
    db.run("ALTER TABLE channel_jobs DROP COLUMN extra_attachments");
    db.run(`PRAGMA user_version=${DB_SCHEMA_VERSION + 1}`);
    const second = new EventLog(path);
    try {
      expect(second.channels().queue("owner")).toMatchObject([
        { event: "pending", body: "text", extra_attachments: 0 },
      ]);
      expect(db.query("PRAGMA user_version").get()).toEqual({
        user_version: DB_SCHEMA_VERSION + 1,
      });
    } finally {
      second.close();
    }
  } finally {
    db.close();
  }
});

test("одновременная миграция старых сессий и очереди с нескольких соединений", async () => {
  const db = new Database(path, { create: true });
  try {
    db.run(legacySessions);
    db.run(`CREATE TABLE channel_jobs (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, binding TEXT NOT NULL, event TEXT NOT NULL,
      session TEXT NOT NULL, received INTEGER NOT NULL, body TEXT NOT NULL, state TEXT NOT NULL,
      result TEXT NOT NULL DEFAULT '', UNIQUE(binding,event));
      INSERT INTO channel_jobs(binding,event,session,received,body,state)
        VALUES('owner','legacy','old',1,'text','queued');
      CREATE INDEX channel_queue ON channel_jobs(binding,state,seq);
      CREATE TRIGGER channel_replace_turn AFTER INSERT ON channel_jobs
        BEGIN SELECT RAISE(ABORT,'old trigger'); END`);
  } finally {
    db.close();
  }
  const script = join(dir, "open.ts");
  const source = join(import.meta.dir, "..", "src", "store", "eventlog.ts");
  writeFileSync(
    script,
    `
    import { EventLog } from ${JSON.stringify(source)};
    const log = new EventLog(process.argv[2]);
    try {
      if (!log.channels().enqueue("owner", process.argv[3], "old", 2, "text")) throw Error("lost job");
    } finally {
      log.close();
    }`,
  );
  const runs = Array.from({ length: 4 }, (_, i) =>
    runArgv([process.execPath, script, path, String(i)], {
      cwd: toAbsPath(dir),
      env: { PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: dir, LUNA_DB: path },
      timeoutMs: 30_000,
    }),
  );
  for (const result of await Promise.all(runs)) expect(result.exitCode, result.output).toBe(0);
  const log = new EventLog(path);
  try {
    expect(log.info("old")?.meta).toEqual({});
    const queue = log.channels().queue("owner");
    expect(queue[0]).toMatchObject({ event: "legacy", now: 0, history_version: null });
    expect(queue.map((row) => row.event).sort()).toEqual(["0", "1", "2", "3", "legacy"]);
  } finally {
    log.close();
  }
}, 60_000);

test("видимость чата требует сообщения пользователя или именно булевого признака расписания", () => {
  const log = new EventLog(path);
  try {
    const id = log.create(toAbsPath(dir));
    expect(log.hasConversation(id)).toBe(false);
    for (const scheduled of [false, 1, "true", null]) log.append(id, "turn_started", { scheduled });
    expect(log.hasConversation(id)).toBe(false);
    log.append(id, "turn_started", { scheduled: true });
    expect(log.hasConversation(id)).toBe(true);
    const other = log.create(toAbsPath(dir));
    expect(log.hasConversation(other)).toBe(false);
    log.append(other, "user", {});
    expect(log.hasConversation(other)).toBe(true);
  } finally {
    log.close();
  }
});
