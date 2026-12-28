import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { canonicalPath, toAbsPath } from "@luna/core";
import { nextSchedule, type ScheduledTask, scheduleLocal } from "@luna/protocol";
import { shutdown } from "../src/server/app.ts";
import { LegacyAutomation, projectLegacy } from "../src/server/automation/legacy.ts";
import type { AutomationService } from "../src/server/automation/service.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

let root: ReturnType<typeof makeEnv>,
  app: ReturnType<typeof makeApp>,
  service: AutomationService,
  legacy: LegacyAutomation;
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
let restoreTime: () => void;
beforeEach(() => {
  const clock = spyOn(Date, "now").mockReturnValue(due - 86400000);
  restoreTime = () => clock.mockRestore();
  root = makeEnv("reverse-");
  app = makeApp({ ...root.env, LUNA_AUTOMATIONS_V1: "1" });
  app.state.log.create(toAbsPath(canonicalPath(root.tmp)), { id: sid });
  if (!app.state.automations) throw Error("disabled");
  service = app.state.automations;
  legacy = new LegacyAutomation(service, sid);
});
afterEach(async () => {
  restoreTime();
  await shutdown(app);
  cleanup(root.tmp);
});
function save(t: ScheduledTask) {
  const content = projectLegacy(t);
  content.graph.nodes.push({ nodeId: "audit", type: "log", version: 1, config: {}, inputs: {} });
  content.graph.edges.push({
    from: { nodeId: "delivery", port: "out" },
    to: { nodeId: "audit", port: "in" },
  });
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
function prepare(mode: "simple" | "complex" | "changed" = "simple", t = task()) {
  app.state.log.planner().create(t);
  const grant = save(t);
  const first = legacy.convert(id, t.revision, grant);
  const { automationId } = first;
  let expectedRevision = first.revision;
  if (mode !== "complex") {
    const content = projectLegacy(mode === "changed" ? { ...t, text: "Иной текст" } : t);
    const d = service.save(sid, {
      automationId,
      title: t.title,
      content,
      baseVersion: first.version,
      expectedRevision,
      expectedDraftRevision: 0,
      requestId: "simplify",
    });
    expectedRevision = service.publish(sid, d.draftId, {
      automationId,
      baseVersion: first.version,
      expectedRevision,
      expectedDraftRevision: d.revision,
      requestId: "publish",
      confirmed: true,
    }).revision;
  }
  service.action(sid, automationId, { action: "pause", expectedRevision, requestId: "pause" });
  return {
    automationId,
    expectedRevision: expectedRevision + 1,
    confirmed: true,
    requestId: "reverse",
  };
}
function reverse(body: unknown) {
  return app.fetch(
    new Request("http://local/sessions/chat/automations/legacy/old/reverse", {
      method: "POST",
      headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}
test("исходное уведомление возвращается на паузе с тем же сроком, история остаётся, старые команды отклоняются", async () => {
  const cmd = prepare();
  const store = app.state.log.planner();
  expect((await reverse({ ...cmd, confirmed: false })).status).toBe(400);
  expect((await reverse({ ...cmd, expectedRevision: cmd.expectedRevision - 1 })).status).toBe(409);
  expect(store.get(id)).toBeNull();
  const result = await reverse(cmd);
  expect(result.status).toBe(200);
  expect(store.get(id)).toEqual(task({ state: "paused", revision: 2 }));
  expect(store.update(task())).toBe(false);
  expect(legacy.history(cmd.automationId)?.task).toEqual(task());
  expect(service.get(sid, cmd.automationId).definition.state).toBe("archived");
  expect(service.versions(sid, cmd.automationId)).toHaveLength(2);
  expect(() =>
    service.action(sid, cmd.automationId, {
      action: "resume",
      expectedRevision: cmd.expectedRevision,
      requestId: "old",
    }),
  ).toThrow();
  expect(
    app.state.log.automationStore((db) => db.query("SELECT id FROM automation_wakes").all()),
  ).toEqual([]);
  const updated = task({ state: "paused", revision: 2, title: "Изменено в D9.3" });
  expect(store.update(updated)).toBe(true);
  expect(await (await reverse(cmd)).json()).toEqual(await result.json());
  expect(store.get(id)).toEqual({ ...updated, revision: 3 });
  expect((await reverse({ ...cmd, expectedRevision: cmd.expectedRevision + 1 })).status).toBe(409);
  expect((await reverse({ ...cmd, requestId: "another" })).status).toBe(409);
  expect(store.count()).toBe(1);
});
for (const mode of ["complex", "changed"] as const)
  test(`отказ без снятия паузы для ${mode}`, async () => {
    const cmd = prepare(mode);
    expect((await reverse(cmd)).status).toBe(409);
    expect(app.state.log.planner().count()).toBe(0);
    expect(service.get(sid, cmd.automationId).definition.state).toBe("paused");
  });
test("сбой записи D9.3 откатывает архив и квитанцию, повтор возвращает тот же срок", async () => {
  const cmd = prepare();
  const { log } = app.state;
  log.automationStore((db) =>
    db.run(
      "CREATE TEMP TRIGGER fail_reverse BEFORE INSERT ON planner_tasks BEGIN SELECT RAISE(ABORT,'failed'); END",
    ),
  );
  expect((await reverse(cmd)).status).toBe(409);
  expect(service.get(sid, cmd.automationId).definition.state).toBe("paused");
  expect(log.planner().count()).toBe(0);
  log.automationStore((db) => db.run("DROP TRIGGER fail_reverse"));
  expect((await reverse(cmd)).status).toBe(200);
  expect(log.planner().get(id)?.nextAt).toBe(due);
});
test("потерянный срок нельзя восстановить из старого снимка", async () => {
  const cmd = prepare();
  app.state.log.automationStore((db) => db.run("DELETE FROM automation_wakes"));
  expect((await reverse(cmd)).status).toBe(409);
  expect(service.get(sid, cmd.automationId).definition.state).toBe("paused");
  expect(app.state.log.planner().count()).toBe(0);
});
test("повторяющееся уведомление забирает следующий срок из очереди, а не из снимка", async () => {
  const rule = { type: "cron" as const, cron: "0 9 * * *" };
  const cmd = prepare("simple", task({ rule, nextAt: due }));
  const at = nextSchedule(rule, "UTC", Date.now());
  expect((await reverse(cmd)).status).toBe(200);
  expect(app.state.log.planner().get(id)?.nextAt).toBe(at);
});
test("нельзя пропустить ближайшее срабатывание из-за несовместимого срока при возобновлении D9.3", async () => {
  const rule = { type: "cron" as const, cron: "0 9 * * *" };
  const cmd = prepare("simple", task({ rule }));
  const later = nextSchedule(rule, "UTC", nextSchedule(rule, "UTC", Date.now()));
  app.state.log.automationStore((db) => db.run("UPDATE automation_wakes SET at=?", [later]));
  expect((await reverse(cmd)).status).toBe(409);
  expect(app.state.log.planner().count()).toBe(0);
});
test("подтверждённая квитанция сохраняется, неизвестный исход блокирует возврат", async () => {
  const cmd = prepare();
  const { log } = app.state;
  log.automationStore((db) =>
    db.run(
      "INSERT INTO automation_effects(key,attempt,sessionId,digest,state,submittedAt) VALUES('notice',1,'chat','digest','unknown',1)",
    ),
  );
  expect((await reverse(cmd)).status).toBe(409);
  log.automationStore((db) =>
    db.run("UPDATE automation_effects SET state='confirmed',finishedAt=2"),
  );
  expect((await reverse(cmd)).status).toBe(200);
  expect(
    log.automationStore((db) => db.query("SELECT state,finishedAt FROM automation_effects").get()),
  ).toEqual({ state: "confirmed", finishedAt: 2 });
});
test("ручной запуск на паузе нельзя отменить обратным переносом", async () => {
  const cmd = prepare();
  service.action(sid, cmd.automationId, {
    action: "run",
    requestId: "manual",
    expectedRevision: cmd.expectedRevision,
  });
  expect((await reverse(cmd)).status).toBe(409);
  expect(service.get(sid, cmd.automationId).definition.state).toBe("paused");
  expect(app.state.log.planner().count()).toBe(0);
});
