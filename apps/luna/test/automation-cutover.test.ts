import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalPath, EventLog, FakeProvider, toAbsPath } from "@luna/core";
import { AutomationVersion, type ScheduledTask, scheduleLocal } from "@luna/protocol";
import { shutdown } from "../src/server/app.ts";
import { LegacyAutomation, projectLegacy } from "../src/server/automation/legacy.ts";
import type { AutomationService } from "../src/server/automation/service.ts";
import { automationInbox, automationSource } from "../src/server/automation/sources.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

let root: ReturnType<typeof makeEnv>,
  app: ReturnType<typeof makeApp>,
  service: AutomationService,
  legacy: LegacyAutomation,
  fake: FakeProvider | undefined;
const sid = "chat",
  id = "old",
  due = Date.UTC(2034, 2, 4, 9, 12, 13, 456);
function task(extra: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id,
    sessionId: sid,
    title: "Проверка",
    text: "Готово",
    kind: "reminder",
    delivery: "local",
    notify: false,
    access: "read",
    profile: "default",
    project: "test",
    rule: { type: "once", ...scheduleLocal(due, "UTC", true), atMs: due },
    zone: "UTC",
    miss: "once",
    state: "active",
    revision: 1,
    nextAt: due,
    running: false,
    ...extra,
  };
}
beforeEach(() => {
  root = makeEnv("cutover-");
  fake = undefined;
  app = makeApp(
    { ...root.env, LUNA_AUTOMATIONS_V1: "1" },
    { wrap: (provider) => fake ?? provider },
  );
  app.state.log.create(toAbsPath(canonicalPath(root.tmp)), { id: sid });
  if (!app.state.automations) throw Error("disabled");
  service = app.state.automations;
  legacy = new LegacyAutomation(service, sid);
});
afterEach(async () => {
  await shutdown(app);
  cleanup(root.tmp);
});
function save(t: ScheduledTask, extended = true) {
  const content = projectLegacy(t);
  if (extended) {
    content.graph.nodes.push({ nodeId: "audit", type: "log", version: 1, config: {}, inputs: {} });
    content.graph.edges.push({
      from: { nodeId: "delivery", port: "out" },
      to: { nodeId: "audit", port: "in" },
    });
  }
  const d = service.save(sid, {
    title: t.title,
    content,
    requestId: crypto.randomUUID(),
    baseVersion: 0,
    expectedRevision: 0,
    expectedDraftRevision: 0,
  });
  return {
    draftId: d.draftId,
    automationId: d.automationId,
    expectedDraftRevision: d.revision,
    expectedRevision: d.definitionRevision,
    baseVersion: 0,
    confirmed: true as const,
    requestId: "switch",
  };
}
test("один владелец срока, два клиента, потерянный ответ и старый планировщик", async () => {
  const { log, planner } = app.state,
    store = log.planner(),
    t = task();
  store.create(t);
  const grant = save(t),
    other = save(t);
  const ref = legacy.convert(id, 1, grant);
  expect(new LegacyAutomation(service, sid).convert(id, 1, grant)).toEqual(ref);
  expect(() => legacy.convert(id, 1, { ...other, requestId: "race" })).toThrow();
  expect(store.update(t)).toBe(false);
  expect(store.claim(t, null, due)).toBeNull();
  const old = new EventLog(String(root.env.LUNA_DB));
  try {
    expect(old.planner().due(due, 10)).toEqual([]);
  } finally {
    old.close();
  }
  planner.tick(app.state, due);
  planner.tick(app.state, due);
  for (let i = 0; i < 6; i++) await new Promise<void>((done) => setImmediate(done));
  const notices = log.automationStore((db) =>
    db.query("SELECT payload FROM events WHERE type='luna_notice'").all(),
  );
  const active = service.list(sid).items.filter((x) => x.state === "active");
  expect([
    store.count(),
    active.length,
    notices.length,
    service.execution.history(sid, ref.automationId).length - 1,
  ]).toEqual([0, 1, 1, 0]);
});
test("проекция не публикуется без усложнения, сохраняет секунды и группу", () => {
  const t = task({ draftDelayMs: 13000, state: "draft" });
  expect(AutomationVersion.parse(projectLegacy(t)).graph.nodes[0]?.config.seconds).toBe(13);
  const signal = task({
    rule: {
      type: "event",
      source: { type: "signal", name: "build" },
      condition: { type: "always" },
      intervalSeconds: 60,
    },
  });
  expect(
    projectLegacy(signal).graph.nodes.find((n) => n.type === "collect")?.config.window,
  ).toEqual({ kind: "batch" });
  app.state.log.planner().create(task());
  const grant = save(task(), false);
  expect(() => legacy.convert(id, 1, grant)).toThrow();
  expect(app.state.log.planner().get(id)).toEqual(task());
});
test("сбой удаления откатывает версию, расписание и квитанцию, пауза сохраняется", () => {
  const t = task({ state: "paused" }),
    { log } = app.state;
  log.planner().create(t);
  const grant = save(t);
  log.automationStore((db) =>
    db.run(
      "CREATE TEMP TRIGGER fail_switch BEFORE DELETE ON planner_tasks BEGIN SELECT RAISE(ABORT,'failure'); END",
    ),
  );
  expect(() => legacy.convert(id, 1, grant)).toThrow("failure");
  expect(log.planner().get(id)).toEqual(t);
  expect(service.versions(sid, grant.automationId)).toHaveLength(0);
  log.automationStore((db) => db.run("DROP TRIGGER fail_switch"));
  const ref = legacy.convert(id, 1, grant);
  expect(service.get(sid, ref.automationId).definition.state).toBe("paused");
  expect(
    log.automationStore((db) => db.query("SELECT at,paused FROM automation_wakes").get()),
  ).toEqual({ at: due, paused: 1 });
});
test("ручной запуск D9.3 расходует разовый срок, D9.4 оставляет его", () => {
  const { log } = app.state,
    store = log.planner(),
    t = task();
  store.create(t);
  const run = store.claimNow(t, due - 5000);
  if (!run) throw Error("claim");
  store.finish(run.id, "ok", "");
  expect(store.get(id)?.state).toBe("done");
  const second = task({ id: "second" });
  store.create(second);
  const ref = legacy.convert("second", 1, save(second));
  service.action(sid, ref.automationId, {
    action: "run",
    requestId: "now",
    expectedRevision: ref.revision,
  });
  expect(
    log.automationStore((db) =>
      db.query("SELECT at FROM automation_wakes WHERE kind='schedule'").get(),
    ),
  ).toEqual({ at: due });
});
test("квитанция сигнала и семантическая память переживают удаление", () => {
  const { log, planner } = app.state,
    store = log.planner();
  const t = task({
    nextAt: null,
    rule: {
      type: "event",
      source: { type: "signal", name: "build" },
      condition: { type: "always" },
      intervalSeconds: 60,
    },
  });
  store.create(t);
  const signal = { name: "build", text: "ok", id: "42" };
  expect(planner.emitEvent(app.state, sid, signal)).toBe(1);
  expect(() => legacy.inspect(id)).toThrow("legacy_busy");
  const current = store.get(id);
  if (!current) throw Error("task");
  const run = store.claim(current, null, due);
  if (!run) throw Error("claim");
  expect(store.ackSignals(id, run.id, [signal.id], due)).toBe(true);
  store.finish(run.id, "ok", "");
  const ready = store.get(id);
  if (!ready) throw Error("task");
  log.automationStore((db) =>
    db.run("INSERT INTO planner_semantic_seen(taskId,hash) VALUES(?,?)", [id, "a".repeat(64)]),
  );
  const ref = legacy.convert(id, ready.revision, save(ready));
  expect(planner.emitEvent(app.state, sid, signal)).toBe(0);
  expect(planner.emitEvent(app.state, sid, { ...signal, id: "43" })).toBe(1);
  expect(legacy.history(ref.automationId)?.semanticSeen).toEqual(["a".repeat(64)]);
});
for (const type of ["file", "web"] as const)
  test(`${type} — pending, остаток и изменение после согласия`, () => {
    const { log } = app.state;
    const t = task({
      rule: {
        type: "event",
        source:
          type === "file"
            ? { type, folder: ".", pattern: "*", recursive: false, event: "deleted" }
            : { type, url: "https://example.org", mode: "posts" },
        intervalSeconds: 60,
        condition: { type: "always" },
      },
    });
    log.planner().create(t);
    const cursor = (char: string) =>
      JSON.stringify(
        type === "file"
          ? { v: 2, scope: "a".repeat(43), files: [["gone", char.repeat(43), "detached"]] }
          : { v: 2, scope: "b".repeat(24), seen: [], pending: [char.repeat(24)] },
      );
    const update = (value: string, pending: string | null = null) =>
      log.automationStore((db) =>
        db.run("INSERT OR REPLACE INTO planner_event_cursors VALUES(?,?,?)", [id, value, pending]),
      );
    const grant = save(task());
    update(cursor("b"), "removed");
    expect(() => legacy.convert(id, 1, grant)).toThrow("legacy_pending");
    update("bad");
    expect(() => legacy.convert(id, 1, grant)).toThrow();
    update(cursor("b"));
    expect(() => legacy.convert(id, 1, grant)).toThrow("legacy_remainder");
    const cancel = legacy.inspect(id).fingerprint;
    update(cursor("c"));
    expect(() => legacy.convert(id, 1, { ...grant, cancel })).toThrow("legacy_remainder");
    const ref = legacy.convert(id, 1, { ...grant, cancel: legacy.inspect(id).fingerprint });
    expect(legacy.history(ref.automationId)?.cancelled).toBe(1);
  });
for (const decision of ["verified", "abandon"] as const)
  test(`unknown за пределами истории и решение ${decision}`, () => {
    const { log } = app.state,
      store = log.planner(),
      t = task({
        delivery: "telegram",
        binding: { id: "test", version: 1, projectKey: "test" },
        rule: { type: "cron", cron: "0 9 * * *" },
      });
    store.create(t);
    const run = store.claimNow(t, 1);
    if (!run) throw Error("claim");
    store.finish(run.id, "ok", "", { body: "hello" });
    expect(() => legacy.inspect(id)).toThrow("legacy_busy");
    store.delivered(run.id, 1, "unknown");
    for (let i = 0; i < 26; i++) {
      const current = store.get(id);
      if (!current) throw Error("task");
      const next = store.claimNow(current, i + 2);
      if (!next) throw Error("claim");
      store.finish(next.id, "skipped", "");
    }
    expect(store.list().history.some((r) => r.id === run.id)).toBe(false);
    const current = store.get(id);
    if (!current) throw Error("task");
    const grant = save(task({ revision: current.revision }));
    expect(() => legacy.convert(id, current.revision, grant)).toThrow("legacy_busy");
    expect(legacy.blockers(id, 0)).toMatchObject({
      revision: current.revision,
      deliveries: [{ runId: run.id, attempt: 1, telegram: "unknown" }],
    });
    expect(legacy.blockers(id, 1).deliveries).toHaveLength(0);
    expect(store.resolveUnknown("wrong", run.id, 1, decision)).toBe(false);
    expect(store.resolveUnknown(sid, run.id, 1, decision)).toBe(true);
    expect(store.retryable(run.id, 1)).toBeNull();
    expect(store.retry(run.id, 1)).toBe(false);
    expect(store.resolveUnknown(sid, run.id, 1, decision)).toBe(false);
    expect(legacy.convert(id, current.revision, grant).version).toBe(1);
  });

test("подтверждение ровно в срок разового запуска сохраняет миллисекунды", async () => {
  const { log } = app.state;
  log.planner().create(task());
  const grant = save(task());
  const now = spyOn(Date, "now").mockReturnValue(due);
  try {
    legacy.convert(id, 1, grant);
    expect(
      log.automationStore((db) =>
        db.query("SELECT at FROM automation_wakes WHERE kind='schedule'").get(),
      ),
    ).toEqual({ at: due });
    app.state.planner.tick(app.state, due);
    await drain();
    expect(notices()).toHaveLength(1);
  } finally {
    now.mockRestore();
  }
});

test("только подтверждённый переход по маршруту, перепроигрывание запроса, нельзя оживить старую задачу", async () => {
  const { log } = app.state,
    store = log.planner();
  store.create(task());
  const grant = save(task());
  const url = "http://local/sessions/chat/automations/legacy/old";
  const request = (suffix: string, body?: unknown) =>
    app.fetch(
      new Request(url + suffix, {
        method: body ? "POST" : "GET",
        headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : null,
      }),
    );
  expect((await request("/projection")).status).toBe(200);
  expect(() => service.publish(sid, grant.draftId, grant)).toThrow();
  expect(
    (await request("/convert", { revision: 1, grant: { ...grant, confirmed: false } })).status,
  ).toBe(400);
  expect((await request("/convert", { revision: 2, grant })).status).toBe(409);
  const response = await request("/convert", { revision: 1, grant });
  expect(response.status).toBe(200);
  expect(await (await request("/convert", { revision: 1, grant })).json()).toEqual(
    await response.json(),
  );
  expect(() => store.create(task())).toThrow();
  expect((await request("/convert", { revision: 2, grant })).status).toBe(409);
});

test.each([2, 0])(
  "сверяем только текущую попытку %i, ноль после восстановления",
  async (current) => {
    const { log } = app.state,
      store = log.planner();
    const t = task({
      delivery: "telegram",
      binding: { id: "test", version: 1, projectKey: "test" },
      rule: { type: "cron", cron: "0 9 * * *" },
    });
    store.create(t);
    const run = store.claimNow(t, 1);
    if (!run) throw Error("claim");
    expect(() => legacy.convert(id, 1, save(t))).toThrow("legacy_busy");
    store.finish(run.id, "ok", "", { body: "x" });
    store.delivered(run.id, 1, "unknown");
    expect(store.retry(run.id, 1)).toBe(true);
    expect(
      log.automationStore((db) =>
        db
          .query(
            "SELECT outcome,decision FROM planner_delivery_decisions WHERE runId=? AND attempt=1",
          )
          .get(run.id),
      ),
    ).toEqual({ outcome: "unknown", decision: "retry" });
    store.delivered(run.id, 2, "unknown");
    const revision = store.get(id)?.revision;
    const send = (attempt: number, rev = revision) =>
      app.fetch(
        new Request("http://local/sessions/chat/automations/legacy/old/resolve", {
          method: "POST",
          headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "verified", runId: run.id, attempt, revision: rev }),
        }),
      );
    if (!current) {
      log.automationStore((db) =>
        db.query("UPDATE planner_runs SET attempt = 0 WHERE id = ?").run(run.id),
      );
    }
    expect((await send(-1)).status).toBe(400);
    expect((await send(1)).status).toBe(409);
    expect((await send(current === 0 ? 2 : 0)).status).toBe(409);
    expect((await send(current, 0)).status).toBe(409);
    expect((await send(current)).status).toBe(200);
    expect(store.retry(run.id, current)).toBe(false);
  },
);

test("повторяющийся срок переносится без пересчёта от момента публикации", async () => {
  const { log } = app.state,
    t = task({ rule: { type: "cron", cron: "0 9 * * *" } });
  log.planner().create(t);
  const grant = save(t);
  legacy.convert(id, 1, grant);
  expect(log.automationStore((db) => db.query("SELECT at FROM automation_wakes").get())).toEqual({
    at: due,
  });
  app.state.planner.tick(app.state, due - 1);
  await drain();
  expect(notices()).toHaveLength(0);
  app.state.planner.tick(app.state, due);
  await drain();
  expect(notices()).toHaveLength(1);
  expect(log.automationStore((db) => db.query("SELECT at FROM automation_wakes").get())).toEqual({
    at: Date.UTC(2034, 2, 5, 9),
  });
});

const files = () =>
  task({
    rule: {
      type: "event",
      source: { type: "file", folder: ".", event: "written", pattern: "*.txt", recursive: false },
      intervalSeconds: 10,
      condition: { type: "always" },
    },
  });
test("новый источник требует сверки исходного снимка и не выдаёт архив за событие", async () => {
  const { log } = app.state;
  log.planner().create(task());
  const grant = save(files());
  expect(() => legacy.convert(id, 1, grant)).toThrow("legacy_baseline_required");
  const baseline = await legacy.baseline(id, 1, grant);
  writeFileSync(join(root.tmp, "first.txt"), "old");
  await expect(legacy.confirm(id, 1, { ...grant, baseline })).rejects.toThrow(
    "legacy_baseline_changed",
  );
  const approval = { ...grant, baseline: await legacy.baseline(id, 1, grant) };
  const ref = await legacy.confirm(id, 1, approval);
  const source = automationSource(log, sid, ref.automationId, "source");
  expect(automationInbox(log).position(source).cursor).toContain("first.txt");
  expect(service.execution.history(sid, ref.automationId)).toHaveLength(0);
  service.save(sid, {
    automationId: ref.automationId,
    expectedRevision: ref.revision,
    expectedDraftRevision: 0,
    baseVersion: 1,
    title: "Правка",
    content: projectLegacy(files()),
    requestId: "later",
  });
  writeFileSync(join(root.tmp, "second.txt"), "new");
  expect(await legacy.confirm(id, 1, approval)).toEqual(ref);
});
test("неизменный файловый источник наследует курсор и срок", async () => {
  const { log } = app.state,
    t = files();
  log.planner().create(t);
  const grant = save(t);
  const scope = createHash("sha256")
    .update(JSON.stringify([canonicalPath(root.tmp), ".", "*.txt", false, "written"]))
    .digest("base64url");
  const cursor = JSON.stringify({ v: 2, scope, files: [] });
  log.automationStore((db) =>
    db.run("INSERT INTO planner_event_cursors VALUES(?,?,NULL)", [id, cursor]),
  );
  const ref = legacy.convert(id, 1, grant);
  const source = automationSource(log, sid, ref.automationId, "source");
  expect(automationInbox(log).position(source).cursor).toBe(cursor);
  expect(log.automationStore((db) => db.query("SELECT at FROM automation_wakes").get())).toEqual({
    at: due,
  });
});

test("при явном отключении не открываются маршруты перехода", async () => {
  const local = makeEnv("cutover-off-");
  const disabled = makeApp({ ...local.env, LUNA_AUTOMATIONS_V1: "0" });
  try {
    disabled.state.log.create(toAbsPath(local.tmp), { id: sid });
    disabled.state.log.planner().create(task());
    const response = await disabled.fetch(
      new Request("http://local/sessions/chat/automations/legacy/old/projection", {
        headers: { Authorization: "Bearer t" },
      }),
    );
    expect(response.status).toBe(404);
    expect(disabled.state.log.planner().get(id)).toEqual(task());
  } finally {
    await shutdown(disabled);
    cleanup(local.tmp);
  }
});

async function drain() {
  for (let i = 0; i < 12; i++) await new Promise<void>((done) => setImmediate(done));
}
function notices() {
  return app.state.log.records(sid).filter((r) => r.type === "luna_notice");
}

for (const [type, text, miss, hit] of [
  ["contains", "счёт, готов", "счет готов", "СЧЕТ,   готов"],
  ["all", "build,готов", "build", "ГОТОВ"],
  ["any", "ошибка,сбой", "норма", "СБОЙ"],
] as const)
  test(`фильтр D9.3 ${type} пропускает только совпавший сигнал`, async () => {
    const { planner, log } = app.state;
    const t = task({
      nextAt: null,
      rule: {
        type: "event",
        source: { type: "signal", name: "build" },
        condition: { type, text },
        intervalSeconds: 60,
      },
    });
    log.planner().create(t);
    const grant = save(t);
    expect(service.validate(sid, grant.draftId, grant).valid).toBe(true);
    legacy.convert(id, 1, grant);
    for (const [eventId, body, count] of [
      ["1", miss, 0],
      ["2", hit, 1],
    ] as const) {
      expect(planner.emitEvent(app.state, sid, { id: eventId, name: "build", text: body })).toBe(1);
      planner.tick(app.state, Date.now());
      await drain();
      expect(notices()).toHaveLength(count);
    }
    expect(
      log.automationStore((db) =>
        db
          .query(
            "SELECT status FROM automation_steps WHERE json_extract(body,'$.nodeId')='condition' ORDER BY seq",
          )
          .all(),
      ),
    ).toEqual([{ status: "skipped" }, { status: "succeeded" }]);
  });
test("semantic D9.3 передаёт данные модели и доставляет только при true", async () => {
  const { log } = app.state;
  const t = task({
    nextAt: null,
    rule: {
      type: "event",
      source: { type: "signal", name: "build" },
      condition: { type: "semantic", text: "Сборка завершена?" },
      intervalSeconds: 60,
    },
  });
  log.planner().create(t);
  legacy.convert(id, 1, save(t));
  for (const [eventId, text, value] of [
    ["negative", "в процессе", false],
    ["positive", "готово", true],
  ] as const) {
    const itemId = createHash("sha256")
      .update(JSON.stringify(["build", eventId]))
      .digest("hex");
    fake = new FakeProvider([
      FakeProvider.text(JSON.stringify([{ id: itemId, value, reason: "проверка" }])),
    ]);
    expect(app.state.planner.emitEvent(app.state, sid, { name: "build", id: eventId, text })).toBe(
      1,
    );
    await finishRuns();
    const request = JSON.stringify(fake.requests.at(-1));
    expect(request).toContain("Сборка завершена?");
    expect(request).toContain(text);
    expect(notices()).toHaveLength(value ? 1 : 0);
  }
});

test("CSV D9.3 сравнивает содержимое файла строго выше порога", async () => {
  const t = task({
    rule: {
      type: "event",
      source: {
        type: "file",
        folder: ".",
        pattern: "sales.csv",
        event: "written",
        recursive: false,
      },
      condition: { type: "csv", threshold: 10 },
      intervalSeconds: 10,
    },
  });
  app.state.log.planner().create(t);
  const ref = legacy.convert(id, 1, save(t));
  for (const [actual, count] of [
    [90, 0],
    [89, 1],
  ] as const) {
    writeFileSync(join(root.tmp, "sales.csv"), `Город;План;Факт\nОмск;100;${actual}`);
    service.action(sid, ref.automationId, {
      action: "run",
      requestId: `csv${actual}`,
      expectedRevision: ref.revision,
      items: [{ id: "item", fields: { path: "sales.csv" } }],
    });
    await finishRuns();
    expect(notices()).toHaveLength(count);
  }
});

async function finishRuns() {
  await drain();
  for (let i = 0; i < 100; i++) {
    if (
      !app.state.log.automationStore((db) =>
        db.query("SELECT 1 FROM automation_runs WHERE finishedAt IS NULL").get(),
      )
    )
      return;
    await new Promise((done) => setTimeout(done, 5));
  }
  throw Error("Запуск не завершился");
}

test("переход не теряет фильтр содержимого, если маска не даёт права read на конкретный файл", () => {
  const t = files();
  if (t.rule.type !== "event") throw Error("event");
  t.rule.condition = { type: "contains", text: "важно" };
  app.state.log.planner().create(t);
  const grant = save(t);
  expect(() => legacy.convert(id, 1, grant)).toThrow("legacy_file_content");
  expect(app.state.log.planner().get(id)).toEqual(t);
});

test("восстановление копии D9.3 отдельно от D9.4 сохраняет владельца и квитанции в каждом профиле", async () => {
  const { log, planner } = app.state,
    store = log.planner();
  const t = task({
    nextAt: null,
    rule: {
      type: "event",
      source: { type: "signal", name: "build" },
      condition: { type: "always" },
      intervalSeconds: 60,
    },
  });
  store.create(t);
  const signal = { name: "build", text: "ok", id: "42" };
  expect(planner.emitEvent(app.state, sid, signal)).toBe(1);
  expect(() => legacy.inspect(id)).toThrow("legacy_busy");
  const current = store.get(id);
  if (!current) throw Error("task");
  const run = store.claim(current, null, due);
  if (!run) throw Error("claim");
  expect(store.ackSignals(id, run.id, [signal.id], due)).toBe(true);
  store.finish(run.id, "ok", "");
  const ready = store.get(id);
  if (!ready) throw Error("task");

  const snapshot = join(root.tmp, "before.db");
  log.automationStore((db) => db.query("VACUUM INTO ?").run(snapshot));
  const ref = legacy.convert(id, ready.revision, save(ready));
  const after = { ...signal, id: "43" };
  expect(planner.emitEvent(app.state, sid, after)).toBe(1);

  const restore = makeEnv("cutover-restore-");
  try {
    copyFileSync(snapshot, String(restore.env.LUNA_DB));
    const restored = makeApp({ ...restore.env, LUNA_AUTOMATIONS_V1: "0" });
    try {
      const state = restored.state;
      expect(state.log.planner().get(id)).toEqual(ready);
      expect(state.automations).toBeUndefined();
      expect(state.planner.emitEvent(state, sid, signal)).toBe(0);
      expect(state.planner.emitEvent(state, sid, after)).toBe(1);
    } finally {
      await shutdown(restored);
    }
  } finally {
    cleanup(restore.tmp);
  }
  expect(store.count()).toBe(0);
  expect(
    service
      .list(sid)
      .items.filter((x) => x.state === "active")
      .map((x) => x.automationId),
  ).toEqual([ref.automationId]);
  expect(planner.emitEvent(app.state, sid, signal)).toBe(0);
  expect(planner.emitEvent(app.state, sid, after)).toBe(0);
});
