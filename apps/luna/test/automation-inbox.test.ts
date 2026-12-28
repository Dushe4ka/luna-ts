import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AutomationRuns, canonicalPath, EventLog } from "@luna/core";
import { AutomationItem, type AutomationNode, type EventRule } from "@luna/protocol";
import {
  AutomationInbox,
  type SourceRef,
} from "../../../packages/core/src/store/automation-inbox.ts";
import { shutdown } from "../src/server/app.ts";
import { automationSource, decodeLegacyRemainder } from "../src/server/automation/sources.ts";
import { EventWatcher } from "../src/server/events/watcher.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

let root: ReturnType<typeof makeEnv>;
let app: ReturnType<typeof makeApp>;
let inbox: AutomationInbox;
const scope = { sessionId: "chat", ownerId: "owner", projectId: "project" };
const now = 1_800_000_000_000;
const signal = { name: "build", id: "build 42", text: "done" };

beforeEach(async () => {
  root = makeEnv("luna-08-");
  app = makeApp({ ...root.env, LUNA_AUTOMATIONS_V1: "1" });
  mkdirSync(join(root.tmp, "box"));
  await app.state.runtimes.get(scope.sessionId, canonicalPath(root.tmp));
  inbox = app.state.log.automationStore((db) => new AutomationInbox(db));
});
afterEach(async () => {
  await shutdown(app);
  cleanup(root.tmp);
});

function publish(type: string, config: AutomationNode["config"], previous?: SourceRef) {
  const nodeId = "source";
  const store = app.state.log.automations();
  const baseVersion = previous?.version ?? 0;
  const draft = store.draft({
    ...(previous ? { automationId: previous.automationId } : {}),
    ...scope,
    requestId: crypto.randomUUID(),
    title: "Test",
    baseVersion,
    expectedDraftRevision: 0,
    expectedRevision: previous
      ? (store.get(scope.sessionId, previous.automationId)?.revision ?? 0)
      : 0,
    content: { graph: { nodes: [{ nodeId, type, version: 1, config, inputs: {} }], edges: [] } },
  });
  const { automationId, draftId } = draft;
  store.publish(
    {
      ...scope,
      automationId,
      draftId,
      baseVersion,
      expectedRevision: draft.definitionRevision,
      expectedDraftRevision: draft.revision,
      requestId: crypto.randomUUID(),
      ticketId: crypto.randomUUID(),
      ticketExpiresAt: 4_000_000_000_000,
    },
    {
      ...scope,
      automationId,
      version: baseVersion + 1,
      id: crypto.randomUUID(),
      revision: 1,
      mode: "ask",
      permissions: [],
    },
  );
  return automationSource(app.state.log, scope.sessionId, automationId, nodeId);
}

function page(number: number, last: boolean) {
  return {
    batchId: "batch",
    page: number,
    last,
    cursor: `c${number}`,
    now,
    items: Array.from({ length: 5 }, (_, i) => ({
      id: String(number * 5 + i),
      fields: { n: number * 5 + i },
    })),
  };
}
function inputs(runId: string) {
  return app.state.log.automationStore((db) =>
    db
      .query<{ body: string }, [string]>(
        "SELECT body FROM automation_steps WHERE runId=? ORDER BY seq",
      )
      .all(runId)
      .map((row) => AutomationItem.parse(JSON.parse(row.body).input)),
  );
}

test("две страницы переживают сбой до записи курсора и перезапуск до drain", () => {
  const ref = publish("file", { folder: "box" });
  const { log } = app.state;
  const first = inbox.acceptPage(ref, page(0, false));
  expect(inbox.drain(first.batchId)).toEqual([]);
  expect(inbox.advancesPending(ref.automationId, 1)).toBe(true);
  log.automationStore((db) =>
    db.run(`CREATE TRIGGER disk_full BEFORE UPDATE OF cursor ON automation_sources
    BEGIN SELECT RAISE(ABORT,'disk full'); END`),
  );
  expect(() => inbox.acceptPage(ref, page(1, true))).toThrow("disk full");
  expect(inbox.position(ref).cursor).toBe("c0");
  expect(inbox.ready()).toEqual([]);
  log.automationStore((db) => db.run("DROP TRIGGER disk_full"));
  const version2 = publish("file", { folder: "box" }, ref);
  const second = inbox.acceptPage(version2, page(1, true));
  const again = inbox.acceptPage(ref, page(1, true));
  const accepted = first.accepted + second.accepted + again.accepted;
  const batchEnds = [first, second, again].filter((p) => p.batchEnd).length;
  if (!root.env.LUNA_DB) throw Error("Нет временной БД");
  const reopened = new EventLog(root.env.LUNA_DB);
  try {
    const recovered = reopened.automationStore((db) => new AutomationInbox(db));
    expect(recovered.ready()).toEqual(["batch"]);
    expect(recovered.advancesPending(ref.automationId, 1)).toBe(true);
    const runs = recovered.drain("batch");
    expect(runs).toHaveLength(1);
    expect(recovered.drain("batch")).toEqual([]);
    const runId = runs[0]?.runId;
    if (!runId) throw Error("Нет запуска");
    expect(reopened.automationStore((db) => new AutomationRuns(db)).run(runId)).toMatchObject({
      version: 1,
      total: 10,
      status: "ready",
    });
    const items = inputs(runId);
    const unique = new Set(items.map((i) => i.id)).size;
    const lost = Array.from({ length: 10 }, (_, n) => n).filter(
      (n) => !items.some((i) => i.fields.n === n),
    ).length;
    expect([accepted, unique, batchEnds, lost]).toEqual([10, 10, 1, 0]);
    expect(recovered.advancesPending(ref.automationId, 2)).toBe(false);
    for (const item of items) {
      expect(recovered.advancesPending(ref.automationId, 1)).toBe(true);
      recovered.markAdvanced(runId, item.id);
    }
    expect(recovered.advancesPending(ref.automationId, 1)).toBe(false);
  } finally {
    reopened.close();
  }
});

test("пропуск страницы, другое поколение и подмена повтора не сдвигают курсор", () => {
  const ref = publish("file", { folder: "box" });
  expect(() => inbox.acceptPage(ref, page(1, true))).toThrow();
  inbox.acceptPage(ref, page(0, false));
  expect(() =>
    inbox.acceptPage({ ...ref, generation: ref.generation + 1 }, page(1, true)),
  ).toThrow();
  expect(() => inbox.acceptPage(ref, { ...page(0, false), items: [] })).toThrow();
  expect(() => inbox.acceptPage(ref, { ...page(0, true), batchId: "other" })).toThrow();
  expect(inbox.position(ref).cursor).toBe("c0");
  expect(inbox.acceptPage(ref, { ...page(1, true), items: page(0, false).items }).accepted).toBe(0);
  expect(inbox.acceptPage(ref, page(0, false)).accepted).toBe(0);
  expect(inbox.position(ref).cursor).toBe("c1");
  expect(inbox.drain("batch")[0]?.count).toBe(5);
});

test("ошибка создания шага откатывает весь запуск, отмена снимает барьер", () => {
  const ref = publish("file", { folder: "box" });
  const { log } = app.state;
  inbox.acceptPage(ref, page(0, true));
  log.automationStore((db) =>
    db.run(`CREATE TRIGGER fail_step BEFORE INSERT ON automation_steps
    BEGIN SELECT RAISE(ABORT,'failure'); END`),
  );
  expect(() => inbox.drain("batch")).toThrow("failure");
  expect(inbox.ready()).toEqual(["batch"]);
  expect(log.automationStore((db) => db.query("SELECT * FROM automation_runs").get())).toBeNull();
  log.automationStore((db) => db.run("DROP TRIGGER fail_step"));
  expect(inbox.drain("batch")).toHaveLength(1);
  expect(inbox.advancesPending(ref.automationId, 1)).toBe(true);
  log.automationStore((db) => db.run("UPDATE automation_runs SET status='cancelled',finishedAt=1"));
  expect(inbox.advancesPending(ref.automationId, 1)).toBe(false);
});

const watcher = new EventWatcher();
async function poll(ref: SourceRef, authorize = () => true) {
  const state = app.state;
  const runtime = await state.runtimes.get("chat", canonicalPath(root.tmp));
  const result = await watcher.pollAutomation(state, runtime, ref, now, authorize);
  return { ...result, items: result.runs.flatMap((run) => inputs(run.runId)) };
}
const fileConfig = { folder: "box", pattern: "*.txt", recursive: true, event: "written" };
function path(name: string) {
  return join(root.tmp, "box", name);
}

test("сверка без подсказки ОС, стабилизация, десять файлов до сводки, изменение пути и удаление", async () => {
  const files = publish("file", fileConfig);
  const removed = publish("file", { ...fileConfig, event: "deleted" });
  writeFileSync(path("base.txt"), "first");
  expect((await poll(files)).items).toEqual([]);
  await poll(removed);
  for (let n = 0; n < 10; n++) writeFileSync(path(`${n}.txt`), "document body");
  expect((await poll(files)).items).toEqual([]);
  writeFileSync(path("0.txt"), "still writing");
  const stable = await poll(files);
  expect(stable.items).toHaveLength(9);
  expect(stable.result.examples).toHaveLength(5);
  expect(stable.runs).toHaveLength(1);
  expect(stable.items[0]?.files?.[0]?.kind).toBe("file");
  expect(JSON.stringify(stable.items)).not.toContain("document body");
  expect((await poll(files)).items).toMatchObject([
    { fields: { name: "0.txt", event: "created" } },
  ]);
  writeFileSync(path("0.txt"), "new version");
  await poll(files);
  expect((await poll(files)).items).toMatchObject([{ fields: { event: "changed" } }]);
  expect((await poll(files)).items).toHaveLength(0);
  renameSync(path("base.txt"), path("renamed.txt"));
  await poll(files);
  expect((await poll(files)).items).toMatchObject([{ fields: { name: "renamed.txt" } }]);
  const gone = (await poll(removed)).items;
  expect(gone).toMatchObject([{ fields: { name: "base.txt", event: "deleted", removed: true } }]);
  expect(gone[0]?.files).toBeUndefined();
  expect(gone[0]?.fields.text).toBeUndefined();
});

test("отзыв во время чтения не подтверждает снимок, 1 025 файлов дают диагностику", async () => {
  const ref = publish("file", fileConfig);
  await poll(ref);
  writeFileSync(path("0.txt"), "ok");
  await poll(ref);
  const before = inbox.position(ref);
  let allowed = true;
  await expect(
    poll(ref, () => {
      const result = allowed;
      allowed = false;
      return result;
    }),
  ).rejects.toThrow();
  expect(inbox.position(ref)).toEqual(before);
  for (let i = 1; i <= 1024; i++) writeFileSync(path(`${i}.txt`), "ok");
  await expect(poll(ref)).rejects.toThrow("Слишком много файлов");
  expect(inbox.position(ref)).toEqual(before);
  expect(inbox.ready()).toEqual([]);
});

test("таблица CSV передаёт новые строки с одинаковыми значениями, кавычками и без повтора старых", async () => {
  const ref = publish("table", { ...fileConfig, pattern: "*.csv" });
  const start = "city;total\nTomsk;10\n";
  writeFileSync(path("report.csv"), start);
  expect((await poll(ref)).items).toEqual([]);
  const extended = `${start}"A;B";12\n"A;B";12\n`;
  writeFileSync(path("report.csv"), extended);
  await poll(ref);
  const result = await poll(ref);
  expect(result.items.map((i) => i.fields.row)).toEqual([
    { city: "A;B", total: "12" },
    { city: "A;B", total: "12" },
  ]);
  expect(new Set(result.items.map((i) => i.id)).size).toBe(2);
  expect(inbox.position(ref).cursor).not.toContain("Tomsk");
  writeFileSync(path("report.csv"), `${extended}Tula;15\n`);
  await poll(ref);
  expect((await poll(ref)).items).toMatchObject([
    { fields: { row: { city: "Tula", total: "15" } } },
  ]);
  unlinkSync(path("report.csv"));
  expect((await poll(ref)).items).toEqual([]);
});

test("RSS больше лимита D9.3, версия публикации, 304 и неизменённый HTML", async () => {
  const dns = spyOn(Bun.dns, "lookup").mockResolvedValue([
    { family: 4, address: "93.184.216.34", ttl: 0 },
  ]);
  const send = spyOn(globalThis, "fetch").mockRejectedValue(new Error("нет фикстуры"));
  try {
    const url = "https://news.example/feed";
    const rss = publish("rss", { url });
    const change = publish("web", { url, mode: "change" });
    function reply(text: string, type = "application/rss+xml") {
      send.mockResolvedValueOnce(
        new Response(text, { headers: { "content-type": type, etag: '"next"' } }),
      );
    }
    function feed(count: number, first = "Title") {
      reply(
        "<rss><channel>" +
          Array.from(
            { length: count },
            (_, n) => `<item><guid>${n}</guid><title>${n === 0 ? first : n}</title></item>`,
          ).join("") +
          "</channel></rss>",
      );
    }
    feed(1);
    expect((await poll(rss)).items).toEqual([]);
    feed(131);
    const result = await poll(rss);
    expect(result.items).toHaveLength(130);
    expect(result.result.examples).toHaveLength(5);
    expect(result.runs).toHaveLength(1);
    feed(131, "Updated");
    expect((await poll(rss)).items).toMatchObject([{ fields: { title: "Updated" } }]);
    send.mockResolvedValueOnce(new Response(null, { status: 304 }));
    expect((await poll(rss)).items).toEqual([]);
    expect(new Headers(send.mock.calls[3]?.[1]?.headers).get("if-none-match")).toBe('"next"');
    for (const [html, n] of [
      ["first", 0],
      ["first", 0],
      ["new", 1],
      ["new", 0],
      ["back", 1],
      ["new", 1],
    ] as const) {
      reply(`<p>${html}</p>`, "text/html");
      expect((await poll(change)).items).toHaveLength(n);
    }
  } finally {
    dns.mockRestore();
    send.mockRestore();
  }
});

async function legacySignal() {
  const { state } = app;
  const { planner } = state;
  const runtime = await state.runtimes.get("chat", canonicalPath(root.tmp));
  const rule: EventRule = {
    type: "event",
    source: { type: "signal", name: signal.name },
    condition: { type: "always" },
    intervalSeconds: 60,
  };
  const task = planner.create(
    state,
    runtime,
    {
      kind: "reminder",
      rule,
      zone: "UTC",
      miss: "once",
      title: "build",
      text: "done",
      notify: true,
      delivery: "local",
    },
    "manual",
  );
  return task.id;
}

test("emitEvent атомарен со старым владельцем, повтор независим для каждой активной подписки", async () => {
  const { state } = app;
  const { log, planner } = state;
  const taskId = await legacySignal();
  const first = publish("signal", { name: signal.name });
  const second = publish("signal", { name: signal.name });
  publish("signal", { name: "other" });
  const wakeups: boolean[] = [];
  const execution = {
    wakeReady() {
      wakeups.push(log.automationStore((db) => db.inTransaction));
    },
  };
  const observed = Object.assign({}, state, { automations: { execution } });
  const emit = () => planner.emitEvent(observed, "chat", signal);
  log.automationStore((db) =>
    db.run(`CREATE TRIGGER fail_inbox BEFORE INSERT ON automation_inbox
    BEGIN SELECT RAISE(ABORT,'failure'); END`),
  );
  expect(emit).toThrow();
  expect(log.planner().eventSignals(taskId)).toEqual([]);
  log.automationStore((db) => db.run("DROP TRIGGER fail_inbox"));
  expect(emit()).toBe(3);
  expect(emit()).toBe(0);
  expect(wakeups).toEqual([false]);
  expect(log.planner().eventSignals(taskId)).toHaveLength(1);
  for (const ref of [first, second]) expect(inbox.advancesPending(ref.automationId, 1)).toBe(true);
  const ids = log.automationStore((db) =>
    db.query<{ runId: string }, []>("SELECT runId FROM automation_runs").all(),
  );
  expect(ids).toHaveLength(2);
  if (!ids[0]) throw Error("Нет запуска");
  expect(inputs(ids[0].runId)).toMatchObject([
    { fields: { name: "build", text: "done", eventId: "build 42" } },
  ]);
});

test("остаток D9.3 — две версии файлов, очередь публикаций, отдельный pending, неизвестный формат", () => {
  const id = "a".repeat(43);
  const file = (v: number, status: string) =>
    JSON.stringify({ v, scope: id, files: [["a", id, status]] });
  for (const [v, status] of [
    [1, "deleted"],
    [2, "ready"],
    [2, "detached"],
    [2, "created"],
    [2, "changed"],
  ] as const) {
    const pending = decodeLegacyRemainder("file", file(v, status));
    expect(pending.items).toMatchObject([{ id, path: "a", state: status }]);
    expect(pending.blocked).toBe(true);
  }
  const hash = "e".repeat(24);
  const saved = JSON.stringify({ v: 2, scope: hash, seen: [], pending: [hash] });
  expect(decodeLegacyRemainder("web", saved).items).toEqual([{ id: hash, state: "pending" }]);
  expect(decodeLegacyRemainder("signal", "", "{}").blocked).toBe(true);
  expect(decodeLegacyRemainder("file", undefined).blocked).toBe(false);
  expect(decodeLegacyRemainder("file", file(2, "ready")).fingerprint).not.toBe(
    decodeLegacyRemainder("file", file(2, "detached")).fingerprint,
  );
  for (const raw of [file(3, "ready"), file(2, "unknown"), "{", file(1, "ready")])
    expect(() => decodeLegacyRemainder("file", raw)).toThrow();
  expect(() => decodeLegacyRemainder("web", saved.replace('"v":2', '"v":3'))).toThrow();
});

test("сигнал по обе стороны перехода даёт работу только новой независимой подписке", async () => {
  const taskId = await legacySignal();
  const { state } = app;
  const store = state.log.planner();
  const emit = () => state.planner.emitEvent(state, "chat", signal);
  expect(emit()).toBe(1);
  const task = store.get(taskId);
  if (!task) throw Error("task");
  const ref = publish("signal", { name: signal.name });
  expect(() => inbox.copySignalReceipts(ref, taskId)).toThrow();
  const run = store.claim(task, null, now);
  if (!run) throw Error("claim");
  expect(store.ackSignals(taskId, run.id, [signal.id], now)).toBe(true);
  store.finish(run.id, "ok", "done");
  state.log.transaction(() => {
    expect(inbox.copySignalReceipts(ref, taskId)).toBe(1);
    expect(store.remove(taskId, store.get(taskId)?.revision ?? -1)).toBe(true);
  });
  publish("signal", { name: signal.name });
  expect(emit()).toBe(1);
  expect(inbox.advancesPending(ref.automationId, 1)).toBe(false);
  expect(emit()).toBe(0);
});

test("после ошибки drain наблюдатель выдаёт сохранённый снимок даже после удаления файла", async () => {
  const ref = publish("file", fileConfig);
  await poll(ref);
  writeFileSync(path("snapshot.txt"), "original");
  await poll(ref);
  app.state.log.automationStore((db) =>
    db.run(`CREATE TRIGGER fail_drain BEFORE INSERT ON automation_runs
    BEGIN SELECT RAISE(ABORT,'drain failure'); END`),
  );
  await expect(poll(ref)).rejects.toThrow("drain failure");
  expect(inbox.ready()).toHaveLength(1);
  app.state.log.automationStore((db) => db.run("DROP TRIGGER fail_drain"));
  unlinkSync(path("snapshot.txt"));
  const recovered = await poll(ref);
  expect(recovered.items).toMatchObject([{ fields: { name: "snapshot.txt" } }]);
  expect(inbox.ready()).toEqual([]);
  expect((await poll(ref)).items).toEqual([]);
});

test("переиздание с новым интервалом сохраняет поколение, смена папки задаёт новую базу", async () => {
  const ref = publish("file", fileConfig);
  await poll(ref);
  writeFileSync(path("latest.txt"), "v1");
  await poll(ref);
  const same = publish("file", { intervalSeconds: 30, ...fileConfig }, ref);
  expect(same.generation).toBe(ref.generation);
  expect((await poll(same)).items).toHaveLength(1);
  const folder = "other";
  mkdirSync(join(root.tmp, folder));
  writeFileSync(join(root.tmp, folder, "old.txt"), "v1");
  const changed = publish("file", { ...fileConfig, folder }, same);
  expect(changed.generation).toBeGreaterThan(ref.generation);
  expect((await poll(changed)).items).toEqual([]);
  await expect(poll(same)).rejects.toThrow();
});

test("после отмены снимка его страницы не возобновляются, квитанция отмены привязана к ревизии", () => {
  const ref = publish("file", fileConfig);
  inbox.acceptPage(ref, page(0, false));
  const position = inbox.position(ref);
  inbox.acceptPage(ref, page(1, false));
  expect(inbox.cancelSnapshot(ref, "batch", position.revision)).toBe(false);
  expect(inbox.advancesPending(ref.automationId, 1)).toBe(true);
  expect(inbox.cancelSnapshot(ref, "batch", inbox.position(ref).revision)).toBe(true);
  expect(inbox.advancesPending(ref.automationId, 1)).toBe(false);
  expect(() => inbox.acceptPage(ref, page(2, true))).toThrow();
  expect(inbox.drain("batch")).toEqual([]);
});

test("неизвестный узел, устаревший снимок и приостановленная подписка не создают запуск", () => {
  const ref = publish("signal", { name: signal.name });
  const { log, planner } = app.state;
  const wrong = { ...ref, trigger: { nodeId: "unknown", type: "file" as const } };
  expect(() => inbox.acceptPage(wrong, page(0, true))).toThrow();
  expect(planner.emitEvent(app.state, "chat", signal)).toBe(1);
  expect(() => inbox.checkpoint(ref, 0, "old")).toThrow();
  log.automations().setState({
    ...scope,
    requestId: "pause",
    automationId: ref.automationId,
    expectedRevision: log.automations().get("chat", ref.automationId)?.revision ?? 0,
    state: "paused",
  });
  expect(planner.emitEvent(app.state, "chat", { ...signal, id: "other" })).toBe(0);
  expect(log.delete("chat")).toBe(true);
  expect(inbox.position(ref).cursor).toBeUndefined();
  expect(inbox.advancesPending(ref.automationId, 1)).toBe(false);
});
