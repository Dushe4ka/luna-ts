import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AutomationGrant, AutomationVersion } from "@luna/protocol";
import { toAbsPath } from "../src/platform/paths.ts";
import {
  AutomationStore,
  AutomationStoreError,
  type Draft,
  type Publish,
} from "../src/store/automation.ts";
import { EventLog } from "../src/store/eventlog.ts";
import { initPlannerSchema } from "../src/store/planner.ts";

const logs: EventLog[] = [];
let dir: string | undefined;
function open(path = ":memory:") {
  const log = new EventLog(path);
  logs.push(log);
  return log;
}

function file() {
  dir = mkdtempSync(join(tmpdir(), "luna-automation-"));
  return join(dir, "luna.db");
}

afterEach(() => {
  for (const log of logs.splice(0)) log.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

const scope = { sessionId: "chat", ownerId: "owner", projectId: "project" };
const content: AutomationVersion = {
  schemaVersion: 1,
  graph: {
    nodes: [{ nodeId: "start", type: "manual", version: 1, config: {}, inputs: {} }],
    edges: [],
  },
  settings: {},
  dependencies: [],
  permissions: [],
};
const create = {
  ...scope,
  requestId: "create",
  title: "Сводка",
  content,
  expectedRevision: 0,
  baseVersion: 0,
  expectedDraftRevision: 0,
};

function start(log: EventLog) {
  log.create(toAbsPath(dir ?? tmpdir()), { id: scope.sessionId });
  return log.automations().draft(create);
}

function publishInput(draft: Draft, requestId: string): Publish {
  return {
    ...target(draft, requestId),
    ticketId: `ticket-${requestId}`,
    ticketExpiresAt: 4_000_000_000_000,
  };
}

function grant(input: Publish): AutomationGrant {
  return {
    ...scope,
    id: `grant-${input.ticketId}`,
    automationId: input.automationId,
    version: input.baseVersion + 1,
    revision: 1,
    mode: "ask",
    permissions: [],
  };
}

function failure(command: () => unknown) {
  try {
    command();
  } catch (err) {
    if (err instanceof AutomationStoreError) return err;
    throw err;
  }
  throw new Error("Ожидался отказ команды");
}

test("two publishers on one base version, lost response and replay after reopen", () => {
  const path = file();
  const log = open(path);
  const a = log.automations();
  const b = open(path).automations();
  const initial = publishInput(start(log), "v1");
  const one = a.publish(initial, grant(initial));
  const draft = b.draft({
    ...scope,
    requestId: "edit",
    automationId: one.automationId,
    baseVersion: 1,
    expectedRevision: one.revision,
    expectedDraftRevision: 0,
    title: "Утренняя сводка",
  });
  const mine = publishInput(draft, "mine");
  const other = publishInput(draft, "other");
  const first = a.publish(mine, grant(mine));
  const competing = failure(() => b.publish(other, grant(other)));
  const reopened = open(path).automations();
  const replay = reopened.publish(mine, grant(mine));
  expect([first.version, replay.version, competing.status]).toEqual([2, 2, 409]);
  expect(reopened.published(mine)).toEqual(first);
  expect(reopened.versions("chat", one.automationId).map((v) => v.version)).toEqual([2, 1]);
  expect(reopened.getDraft("chat", draft.draftId)).toBeNull();
  expect(reopened.grant("chat", one.automationId, 2)).toEqual(grant(mine));
  expect(reopened.version("chat", one.automationId, 1)).toMatchObject({ title: "Сводка", content });
});

test("a changed draft invalidates the old approval and stale edits, but not a replay", () => {
  const log = open();
  const original = start(log);
  const store = log.automations();
  const initial = publishInput(original, "first");
  const change = { ...target(original, "edit"), title: "Правка" };
  const next = store.draft(change);
  expect(next).toMatchObject({ revision: 2, content, title: "Правка" });
  expect(
    store.draft({
      ...create,
      content: { ...content, graph: { edges: [], nodes: content.graph.nodes } },
    }),
  ).toEqual(original);
  expect(failure(() => store.draft({ ...change, title: "Подмена" })).status).toBe(409);
  expect(failure(() => store.draft({ ...change, requestId: "stale" })).status).toBe(409);
  expect(failure(() => store.publish(initial, grant(initial))).status).toBe(409);
  const input = publishInput(next, "publish");
  for (const patch of [{ expectedRevision: 0 }, { baseVersion: 1 }, { draftId: "wrong" }]) {
    expect(failure(() => store.publish({ ...input, ...patch }, grant(input))).status).toBe(409);
  }
  expect(store.getDraft("chat", next.draftId)).toEqual(next);
  const result = store.publish(input, grant(input));
  expect(failure(() => store.publish({ ...input, ticketId: "other" }, grant(input))).status).toBe(
    409,
  );
  expect(store.publish(input, grant(input))).toEqual(result);
});

test("expired or already consumed tickets and grants for another target cannot publish", () => {
  const log = open();
  const initial = start(log);
  const store = log.automations();
  const input = publishInput(initial, "first");
  const valid = grant(input);
  expect(failure(() => store.publish({ ...input, ticketExpiresAt: 1 }, valid)).status).toBe(409);
  for (const patch of [
    { sessionId: "other" },
    { projectId: "other" },
    { ownerId: "other" },
    { version: 2 },
    { automationId: "other" },
  ]) {
    expect(failure(() => store.publish(input, { ...valid, ...patch })).status).toBe(409);
  }
  expect(store.published(input)).toBeNull();
  store.publish(input, valid);
  const second = store.draft({ ...create, requestId: "another" });
  const other = publishInput(second, "second");
  expect(
    failure(() => store.publish({ ...other, ticketId: input.ticketId }, grant(other))).status,
  ).toBe(409);
  expect(failure(() => store.publish(other, { ...grant(other), id: valid.id })).status).toBe(409);
  expect(store.versions("chat", second.automationId)).toEqual([]);
  expect(store.publish(other, grant(other)).version).toBe(1);
});

test("failed receipt and aborted outer transaction roll back publication, grant and ticket", () => {
  const log = open();
  const draft = start(log);
  const input = publishInput(draft, "fail");
  const store = log.automations();
  const db = log.automationStore((db) => db);
  db.run(`CREATE TRIGGER fail_receipt BEFORE INSERT ON automation_requests
    BEGIN SELECT RAISE(ABORT, 'no space'); END`);
  expect(() => store.publish(input, grant(input))).toThrow("no space");
  db.run("DROP TRIGGER fail_receipt");
  expect(() =>
    log.transaction(() => {
      store.publish(input, grant(input));
      throw new Error("outer failure");
    }),
  ).toThrow("outer failure");
  expect(store.published(input)).toBeNull();
  expect(store.get("chat", draft.automationId)).toMatchObject({
    currentVersion: 0,
    state: "draft",
    revision: 1,
  });
  expect(store.getDraft("chat", input.draftId)).toEqual(draft);
  expect(store.versions("chat", draft.automationId)).toEqual([]);
  expect(store.grant("chat", draft.automationId, 1)).toBeNull();
  expect(store.publish(input, grant(input)).version).toBe(1);
});

test("session scope covers reads, commands and receipts, deletion also clears open drafts", () => {
  const log = open();
  const draft = start(log);
  const input = publishInput(draft, "publish");
  const store = log.automations();
  log.create(toAbsPath(tmpdir()), { id: "other" });
  const other = store.draft({ ...create, sessionId: "other" });
  expect(store.getDraft("other", draft.draftId)).toBeNull();
  for (const patch of [{ ownerId: "other" }, { projectId: "other" }, { sessionId: "other" }]) {
    expect(failure(() => store.publish({ ...input, ...patch }, grant(input))).status).toBe(404);
  }
  store.publish(input, grant(input));
  expect(store.published({ ...input, sessionId: "other" })).toBeNull();
  expect(store.get("other", draft.automationId)).toBeNull();
  expect(store.version("other", draft.automationId, 1)).toBeNull();
  expect(store.grant("other", draft.automationId, 1)).toBeNull();
  expect(store.versions("other", draft.automationId)).toEqual([]);
  store.draft({ ...create, requestId: "more" });
  expect(store.list("chat")).toHaveLength(2);
  expect(log.delete("chat")).toBeTrue();
  for (const table of ["definitions", "drafts", "versions", "grants", "requests"]) {
    expect(
      log.automationStore((db) =>
        db.query(`SELECT 1 FROM automation_${table} WHERE sessionId = 'chat'`).get(),
      ),
    ).toBeNull();
  }
  expect(store.published(input)).toBeNull();
  expect(failure(() => store.draft(create)).status).toBe(404);
  expect(store.getDraft("other", other.draftId)).toEqual(other);
});

test("deletion cleans legacy reviews by grant, preserves other sessions and supports rollback", () => {
  const path = file();
  // Первая схема 04 связывала подтверждение с сессией только через грант.
  const old = new Database(path, { create: true });
  old.run(`CREATE TABLE automation_reviews (
    review_id TEXT PRIMARY KEY, schema_version INTEGER NOT NULL DEFAULT 1,
    grant_id TEXT NOT NULL, call_key TEXT NOT NULL, operation TEXT NOT NULL, actor TEXT NOT NULL,
    expires_at INTEGER NOT NULL, revision INTEGER NOT NULL, status TEXT NOT NULL, UNIQUE(grant_id,call_key))`);
  old.close();
  const log = open(path);
  const store = log.automations();
  const first = publishInput(start(log), "first");
  const grantId = store.publish(first, grant(first)).grantId;
  log.create(toAbsPath(tmpdir()), { id: "other" });
  const second = {
    ...publishInput(store.draft({ ...create, sessionId: "other" }), "second"),
    sessionId: "other",
  };
  const otherId = store.publish(second, { ...grant(second), sessionId: "other" }).grantId;
  const db = log.automationStore((db) => db);
  const add = db.query(`INSERT INTO automation_reviews
    (review_id,grant_id,call_key,operation,actor,expires_at,revision,status)
    VALUES (?,?,?,'op','actor',4000000000000,1,?)`);
  add.run("a", grantId, "1", "pending");
  add.run("b", grantId, "2", "approved");
  add.run("c", otherId, "1", "pending");
  const reviews = () =>
    db.query("SELECT review_id FROM automation_reviews ORDER BY review_id").values();
  expect(() =>
    log.transaction(() => {
      log.delete("chat");
      expect(reviews()).toEqual([["c"]]);
      throw new Error("rollback");
    }),
  ).toThrow("rollback");
  expect(reviews()).toEqual([["a"], ["b"], ["c"]]);
  expect(log.delete("chat")).toBeTrue();
  expect(reviews()).toEqual([["c"]]);
});

test("opening a 0.1.18 journal twice preserves session, event and D9.3 schedule", () => {
  const path = file();
  const db = new Database(path, { create: true });
  db.run("PRAGMA user_version=1");
  db.run(`CREATE TABLE sessions(id TEXT PRIMARY KEY, workdir TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
    created REAL NOT NULL, updated REAL NOT NULL, parent_id TEXT, fork_seq INTEGER, meta TEXT NOT NULL DEFAULT '{}')`);
  db.run("INSERT INTO sessions(id,workdir,title,created,updated) VALUES ('chat',?,'Чат',0,1)", [
    tmpdir(),
  ]);
  db.run(`CREATE TABLE events(session_id TEXT NOT NULL, seq INTEGER NOT NULL, ts REAL NOT NULL, type TEXT NOT NULL,
     payload TEXT NOT NULL, v INTEGER NOT NULL, PRIMARY KEY (session_id, seq))`);
  db.run(`INSERT INTO events VALUES ('chat',1,1,'user','{"test":1}',1)`);
  initPlannerSchema(db);
  db.run(`INSERT INTO planner_tasks VALUES ('daily','chat','{}','paused',123,4,NULL)`);
  db.run(`INSERT INTO planner_event_cursors VALUES ('daily', 'cursor', 'pending')`);
  db.close();
  const first = open(path);
  expect(first.automations().list("chat")).toEqual([]);
  const draft = first.automations().draft(create);
  const second = open(path);
  expect(second.automations().getDraft("chat", draft.draftId)).toEqual(draft);
  expect(second.info("chat")?.title).toBe("Чат");
  expect(second.records("chat")[0]?.payload).toEqual({ test: 1 });
  expect(
    second.automationStore((db) => db.query("SELECT * FROM planner_tasks").get()),
  ).toMatchObject({ id: "daily", spec: "{}", state: "paused", nextAt: 123, revision: 4 });
  expect(
    second.automationStore((db) => db.query("SELECT pending FROM planner_event_cursors").get()),
  ).toEqual({ pending: "pending" });
});

test("a newer version stays intact and disables writes without breaking the journal", () => {
  const path = file();
  const log = open(path);
  const draft = start(log);
  const input = publishInput(draft, "future");
  const store = log.automations();
  store.publish(input, grant(input));
  const future = '{"schemaVersion":2,"future":[1,2]}';
  log.automationStore((db) => db.run("UPDATE automation_versions SET content=?", [future]));
  const other = open(path);
  expect(failure(() => other.automations().version("chat", draft.automationId, 1)).code).toBe(
    "unsupported_version",
  );
  expect(failure(() => store.draft({ ...create, requestId: "new" })).code).toBe(
    "unsupported_version",
  );
  expect(other.automations().versions("chat", draft.automationId)).toHaveLength(1);
  expect(
    other.automationStore((db) => db.query("SELECT content FROM automation_versions").get()),
  ).toEqual({ content: future });
  expect(other.append("chat", "user", { test: true })).toBe(1);
});

function target(draft: Draft, requestId: string) {
  return {
    ...scope,
    requestId,
    automationId: draft.automationId,
    draftId: draft.draftId,
    baseVersion: draft.baseVersion,
    expectedRevision: draft.definitionRevision,
    expectedDraftRevision: draft.revision,
  };
}

test("discard is conditional and repeatable, an old decision cannot affect a replacement draft", () => {
  const log = open();
  const original = start(log);
  const store = log.automations();
  const abandoned = target(original, "cancel");
  expect(store.discard(abandoned)).toBeTrue();
  expect(store.discard(abandoned)).toBeTrue();
  expect(store.get("chat", original.automationId)).toBeNull();
  expect(store.getDraft("chat", original.draftId)).toBeNull();
  const next = store.draft({ ...create, requestId: "second" });
  const input = publishInput(next, "first");
  const one = store.publish(input, grant(input));
  const edit = {
    ...scope,
    requestId: "open",
    automationId: one.automationId,
    baseVersion: 1,
    expectedRevision: one.revision,
    expectedDraftRevision: 0,
    title: "Другой заголовок",
  };
  const before = store.draft(edit);
  const updated = store.draft({ ...target(before, "replace"), title: "Третье название" });
  expect(failure(() => store.discard(target(before, "old"))).status).toBe(409);
  const cancel = target(updated, "discard");
  store.discard(cancel);
  const replacement = store.draft({ ...edit, requestId: "start-again" });
  expect(store.discard(cancel)).toBeTrue();
  expect(store.getDraft("chat", replacement.draftId)).toEqual(replacement);
  expect(store.get("chat", one.automationId)).toMatchObject({
    title: "Сводка",
    state: "active",
    currentVersion: 1,
  });
  const stale = publishInput(before, "stale");
  expect(failure(() => store.publish(stale, grant(stale))).status).toBe(409);
});

test("editing by node ID preserves other fields and an incomplete draft can be saved", () => {
  const log = open();
  const draft = start(log);
  const store = log.automations();
  const edge = { from: { nodeId: "start", port: "out" }, to: { nodeId: "read", port: "in" } };
  const read = { nodeId: "read", type: "read", version: 1, inputs: {}, config: { count: 2 } };
  const linked = store.draft({
    ...target(draft, "add"),
    edits: { nodes: [read], addEdges: [edge] },
  });
  const renamed = store.draft({
    ...target(linked, "rename"),
    edits: { nodes: [{ nodeId: "read", label: "Текст" }] },
  });
  expect(renamed.content.graph).toEqual({
    nodes: [...content.graph.nodes, { ...read, label: "Текст" }],
    edges: [edge],
  });
  const unlinked = store.draft({ ...target(renamed, "unlink"), edits: { removeEdges: [edge] } });
  expect(unlinked.content.graph.edges).toEqual([]);
  const relinked = store.draft({ ...target(unlinked, "link"), edits: { addEdges: [edge] } });
  const removed = store.draft({
    ...target(relinked, "remove"),
    edits: { removeNodeIds: ["read"] },
  });
  expect(removed.content.graph).toEqual(content.graph);
  const bad = failure(() =>
    store.draft({
      ...target(removed, "invalid"),
      edits: { nodes: [{ nodeId: "unknown", label: "?" }] },
    }),
  );
  expect(bad.status).toBe(422);
  expect(store.getDraft("chat", draft.draftId)).toEqual(removed);
  const empty = store.draft({ ...target(removed, "clear"), edits: { removeNodeIds: ["start"] } });
  expect(empty.content.graph.nodes).toEqual([]);
});

test("rollback creates a new version and grant, management revisions prevent implicit resume", () => {
  const log = open();
  const draft = start(log);
  const store = log.automations();
  const first = publishInput(draft, "first");
  const one = store.publish(first, grant(first));
  const change = {
    ...scope,
    automationId: one.automationId,
    expectedRevision: one.revision,
    requestId: "v2",
    baseVersion: 1,
    expectedDraftRevision: 0,
  };
  const second = publishInput(
    store.draft({ ...change, title: "v2", content: { settings: { zone: "UTC" } } }),
    "second",
  );
  const paused = store.setState({
    ...scope,
    requestId: "pause",
    automationId: one.automationId,
    expectedRevision: one.revision,
    state: "paused",
  });
  expect(failure(() => store.publish(second, grant(second))).status).toBe(409);
  const two = store.publish({ ...second, expectedRevision: paused.revision }, grant(second));
  expect(store.get("chat", one.automationId)).toMatchObject({ state: "paused", title: "v2" });
  const revert = { ...change, baseVersion: 2, expectedRevision: two.revision, requestId: "revert" };
  expect(failure(() => store.draft({ ...revert, fromVersion: 6 })).status).toBe(404);
  const proposal = store.draft({ ...revert, fromVersion: 1 });
  expect(proposal).toMatchObject({ title: "Сводка", baseVersion: 2, content });
  expect(store.get("chat", one.automationId)).toMatchObject({
    currentVersion: 2,
    draftId: proposal.draftId,
  });
  const third = publishInput(proposal, "third");
  expect(store.publish(third, grant(third)).version).toBe(3);
  expect(store.grant("chat", one.automationId, 3)).toEqual(grant(third));
  expect(store.version("chat", one.automationId, 2)?.content.settings).toEqual({ zone: "UTC" });
  expect(store.version("chat", one.automationId, 3)?.content).toEqual(content);
  expect(
    store.versions("chat", one.automationId, { limit: 1, offset: 1 }).map((v) => v.version),
  ).toEqual([2]);
  expect(store.list("chat", { search: "v2" })).toEqual([]);
});

test("an expired ticket rejects a new publish at the boundary but still replays a receipt", () => {
  const log = open();
  const original = start(log);
  let now = 100;
  const store = log.automationStore((db) => new AutomationStore(db, () => now));
  const input = { ...publishInput(original, "approve"), ticketExpiresAt: 100 };
  expect(failure(() => store.publish(input, grant(input))).code).toBe("invalid_ticket");
  const approved = { ...input, ticketExpiresAt: 101 };
  const first = store.publish(approved, grant(approved));
  now = 101;
  expect(store.publish(approved, grant(approved))).toEqual(first);
  expect(first.createdAt).toBe(100);
});

test("a grant copied from another version cannot be returned as the version's authority", () => {
  const log = open();
  const input = publishInput(start(log), "approve");
  const store = log.automations();
  store.publish(input, grant(input));
  log.automationStore((db) =>
    db.run("UPDATE automation_grants SET content=?", [
      JSON.stringify({ ...grant(input), version: 2 }),
    ]),
  );
  expect(failure(() => store.grant("chat", input.automationId, 1)).code).toBe("invalid_grant");
});

test("an unfamiliar storage format blocks changes even when the graph itself is v1", () => {
  const log = open();
  const draft = start(log);
  const store = log.automations();
  log.automationStore((db) => db.run("UPDATE automation_definitions SET formatVersion=2"));
  expect(failure(() => store.discard(target(draft, "remove"))).code).toBe("unsupported_version");
  expect(store.getDraft("chat", draft.draftId)).toEqual(draft);
});

test("the session summary contains only definition fields and its draft reference", () => {
  const log = open();
  const draft = start(log);
  const definitions = log.automations().list("chat");
  expect(definitions).toEqual([
    {
      ...scope,
      automationId: draft.automationId,
      draftId: draft.draftId,
      title: "Сводка",
      currentVersion: 0,
      revision: 1,
      state: "draft",
      createdAt: draft.updatedAt,
      updatedAt: draft.updatedAt,
    },
  ]);
});
