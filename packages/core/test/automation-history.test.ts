import { afterEach, expect, test } from "bun:test";
import { AutomationRunner } from "../src/automation/runner.ts";
import { toAbsPath } from "../src/platform/paths.ts";
import { AutomationHistory } from "../src/store/automation-history.ts";
import { AutomationRuns } from "../src/store/automation-runs.ts";
import { EventLog } from "../src/store/eventlog.ts";

const day = 86400000;
const run = {
  sessionId: "s",
  automationId: "a",
  runId: "r",
  version: 1,
  grantId: "g",
  grantRevision: 1,
  trigger: { nodeId: "source", type: "manual" as const },
};
const step = {
  stepId: "one",
  nodeId: "node",
  input: { id: "item", fields: { secret: "LEAK", title: "Счёт" } },
};
const event = {
  ...run,
  ...step,
  status: "failed" as const,
  at: 1,
  attempt: 1,
  output: { Authorization: "LEAK", text: "Bearer LEAK" },
  error: "invalid_input",
  model: "test",
  tokens: 8,
  cost: 2,
  replay: { ref: "file", version: "1", expiresAt: 50 * day },
};
const filter = { sessionId: "s", automationId: "a", authorize: () => true };
let log: EventLog;
afterEach(() => log.close());
function setup() {
  log = new EventLog(":memory:");
  log.create(toAbsPath("/tmp"), { id: "s" });
  const db = log.automationStore((db) => db);
  const runs = new AutomationRuns(db);
  const runner = new AutomationRunner(runs, { now: () => 1, authorize: () => true });
  runner.start(run, [step, { ...step, stepId: "two", input: { id: "other", fields: {} } }]);
  return { db, runs, runner, h: log.automationHistory() };
}
test("500 000 001 байт, закрепление и живая аренда", () => {
  const { db, runner, runs } = setup();
  const lease = runner.claim(1, "worker");
  const h = new AutomationHistory(db, { measure: (_, kind) => (kind === "pin" ? 500000000 : 1) });
  h.pin(run, "sample", { password: "LEAK", ok: 1 }, 1);
  h.appendRecord(event);
  const { overLimit, full } = h.prune(2, 500000000);
  const sample = h.sample(filter, "sample");
  expect([
    overLimit,
    Number(!sample),
    Number(!runs.step("r", "one")),
    Number(JSON.stringify(sample).includes("LEAK")),
  ]).toEqual([false, 0, 0, 0]);
  expect(full).toBe(true);
  expect(lease?.signal.aborted).toBe(false);
  expect(() => h.pin(run, "another", {}, 2)).toThrow();
  db.run("UPDATE automation_history_size SET bytes=0");
  expect(new AutomationHistory(db).bytes()).toBe(500000000);
});
test("сроки, режимы, фильтры, курсор и отзыв прав", () => {
  const { h, db } = setup();
  for (const mode of ["minimal", "balanced", "full"] as const) h.appendRecord({ ...event, mode });
  const page = h.records(
    { ...filter, status: "failed", source: "source", nodeId: "node", search: "invalid", limit: 2 },
    2,
  );
  expect(page.items).toHaveLength(2);
  expect(page.items[0]?.output).toBeDefined();
  expect(JSON.stringify(db.query("SELECT * FROM automation_history").all())).not.toContain("LEAK");
  if (!page.next) throw Error();
  expect(h.records({ ...filter, before: page.next }, 2).items[0]?.input).toBeUndefined();
  expect(h.records({ ...filter, authorize: () => false }, 2).items).toEqual([]);
  expect(h.records(filter, 2).items[0]?.replay?.ref).toBe("file");
  h.prune(15 * day);
  expect(h.records(filter, 15 * day).items[0]?.replay).toBeUndefined();
  expect(h.records(filter, 15 * day).items[0]?.output).toBeUndefined();
  expect(h.records(filter, 15 * day).items[0]?.error).toBe("invalid_input");
  h.prune(31 * day);
  expect(h.records(filter, 31 * day).items[0]?.error).toBeUndefined();
  h.prune(91 * day);
  expect(h.records(filter, 91 * day).items).toHaveLength(0);
  expect(h.stats(filter).cost).toBe(6);
  h.prune(366 * day);
  expect(h.bytes()).toBe(0);
});
test("статистика завершённых запусков, расход проб и удаление чата", () => {
  const { runner, h } = setup();
  const a = runner.claim(1, "a"),
    b = runner.claim(1, "b");
  if (!a || !b) throw Error();
  runner.commitStep(a, { status: "failed" });
  runner.commitStep(b, { status: "succeeded" });
  h.appendRecord({ ...event, preview: true, runId: "preview" });
  expect(h.stats(filter)).toMatchObject({
    runs: 1,
    partial: 1,
    objects: 2,
    cost: 0,
    previewCost: 2,
  });
  expect(h.stats({ ...filter, authorize: () => false }).runs).toBe(0);
  h.pin(run, "sample", {}, 1);
  log.delete("s");
  expect(h.bytes()).toBe(0);
});

test("неизвестная цена пробы учитывается отдельно от нулевой и не меняет рабочие метрики", () => {
  const { h } = setup();
  const preview = { ...event, runId: "preview", preview: true };
  h.appendRecord({ ...preview, cost: null, tokens: 0 });
  expect(h.stats(filter)).toMatchObject({ unknown: 1, previewCost: 0 });
  const { cost: _cost, ...unpriced } = preview;
  h.appendRecord(unpriced);
  h.appendRecord({ ...preview, cost: 0 });
  h.appendRecord(preview);
  expect(h.stats(filter)).toMatchObject({
    unknown: 2,
    previewCost: 2,
    cost: 0,
    tokens: 0,
    errors: [],
    slow: [],
    runs: 0,
  });
  expect(h.stats({ ...filter, authorize: () => false })).toMatchObject({
    unknown: 0,
    previewCost: 0,
  });
});

test("после завершения убирает рабочие данные и оставляет только очищенные детали", () => {
  const { runner, db, h } = setup();
  const lease = runner.claim(1, "a");
  if (!lease) throw Error();
  runner.commitStep(lease, { status: "failed", result: { password: "LEAK" } });
  runner.cancel("r");
  expect(JSON.stringify(db.query("SELECT * FROM automation_steps").all())).not.toContain("LEAK");
  expect(h.records(filter, 2).items[0]?.input).toEqual({ title: "Счёт" });
  expect(h.stats(filter).runs).toBe(1);
});

test("первое открытие истории внутри отменённой транзакции не оставляет устаревший кеш", () => {
  log = new EventLog(":memory:");
  expect(() =>
    log.transaction(() => {
      expect(log.automationHistory().bytes()).toBe(0);
      throw Error("undo-init");
    }),
  ).toThrow("undo-init");
  expect(log.automationHistory().bytes()).toBe(0);
  expect(log.automations().list("s")).toEqual([]);
});
