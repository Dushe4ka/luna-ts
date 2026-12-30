import { Database } from "bun:sqlite";
import { expect, jest, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AutomationWaits, userConfigDir } from "@luna/core";
import { shutdown } from "../src/server/app.ts";
import { adjust, admit, capacity, readLimits } from "../src/server/automation/capacity.ts";
import { AutomationClock } from "../src/server/automation/clock.ts";
import { automationRoutes } from "../src/server/automation/routes.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

test("Тяжёлые операции делят слоты, доставка и восстановление доступны в резерве", async () => {
  const { tmp, env } = makeEnv("capacity-");
  const built: string[] = [];
  const app = makeApp(env, { built });
  const db = new Database(":memory:");
  const waits = new AutomationWaits(db);
  const clock = new AutomationClock(waits);
  let delivered = 0,
    recovered = 0,
    heavyStarted = 0;
  const state = capacity({ mode: "balanced" }, {});
  for (let i = 0; i < 8; i++)
    if (admit("heavy", { ...state, active: heavyStarted }).allowed) heavyStarted++;
  jest.useFakeTimers({ now: 1800000000000 });
  try {
    for (let i = 0; i < 100; i++)
      clock.schedule({ id: String(i), rule: { type: "delay", seconds: 3600 } }, Date.now());
    for (const kind of ["delivery", "lease"] as const)
      waits.enqueue({ id: kind, kind, at: Date.now() + 2000 });
    app.state.planner.setAutomationClock(app.state, {
      clock,
      active: () => heavyStarted,
      accept: (batch) => {
        delivered += batch.filter((b) => b.kind === "delivery").length;
        recovered += batch.filter((b) => b.kind === "lease").length;
      },
    });
    app.state.planner.start(app.state);
    const standbyTimers = jest.getTimerCount();
    jest.advanceTimersByTime(3000);
    expect([heavyStarted, delivered, recovered, standbyTimers]).toEqual([3, 1, 1, 1]);
    expect(built).toEqual([]);
    app.state.planner.stop();
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
    await shutdown(app);
    db.close();
    cleanup(tmp);
  }
});
test("Устойчивое давление снижает только новые выдачи, восстановление постепенное", () => {
  expect(
    (["eco", "balanced", "performance"] as const).map((mode) => capacity({ mode }, {}).limit),
  ).toEqual([1, 3, 6]);
  let current = capacity({ mode: "custom", limit: 5 }, { active: 4 });
  for (let i = 0; i < 2; i++) current = adjust(current, { cpu: 0.98 });
  expect(current.limit).toBe(5);
  for (let i = 0; i < 10; i++) current = adjust(current, { memory: 0.96 });
  expect(current.limit).toBe(1);
  expect(current.active).toBe(4);
  expect(admit("heavy", current).allowed).toBe(false);
  for (const job of ["delivery", "manual", "lease"] as const)
    expect(admit(job, current).allowed).toBe(true);
  for (let i = 0; i < 5; i++) current = adjust(current, { cpu: 0.1 });
  expect(current.limit).toBe(2);
  for (let i = 0; i < 15; i++) current = adjust(current, { cpu: 0.1 });
  expect(current.limit).toBe(5);
  expect(readLimits({})).toEqual({ mode: "balanced" });
});

test("отказ поздней миграции отменяет все изменения службы за одно открытие", async () => {
  const { tmp, env } = makeEnv("automation-init-");
  const app = makeApp({ ...env, LUNA_AUTOMATIONS_V1: "0" });
  if (!env.LUNA_DB) throw Error("missing test profile");
  const db = new Database(env.LUNA_DB);
  try {
    const tables = () =>
      db
        .query(
          "SELECT name FROM sqlite_schema WHERE name IN ('automation_polls','automation_events','automation_history') ORDER BY name",
        )
        .all();
    db.run("CREATE TABLE automation_manual(runId TEXT PRIMARY KEY)");
    const service = automationRoutes(app, app.state);
    expect(() => service.execution).toThrow(/sessionId/);
    expect(tables()).toEqual([]);
    db.run("DROP TABLE automation_manual");
    app.state.automations = service;
    expect(service.execution).toBeDefined();
    expect(tables()).toEqual([
      { name: "automation_events" },
      { name: "automation_history" },
      { name: "automation_polls" },
    ]);
  } finally {
    db.close();
    await shutdown(app);
    cleanup(tmp);
  }
});

test("обычный планировщик без схем не создаёт исполнителя и не опрашивает пустые таблицы", async () => {
  const { tmp, env } = makeEnv("automation-idle-");
  const poll = spyOn(AutomationClock.prototype, "dispatchDue");
  const next = spyOn(AutomationClock.prototype, "nextWake");
  const app = makeApp({ ...env, LUNA_AUTOMATIONS_V1: "1" });
  try {
    const { planner } = app.state;
    planner.start(app.state);
    for (let i = 0; i < 10; i++) planner.tick(app.state, Date.now() + i);
    await new Promise<void>((done) => setImmediate(done));
    expect(poll).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
    if (!env.LUNA_DB) throw Error("missing test profile");
    const db = new Database(env.LUNA_DB, { readonly: true });
    try {
      expect(
        db
          .query(
            "SELECT name FROM sqlite_schema WHERE name IN ('automation_polls','automation_history','automation_definitions','automation_versions')",
          )
          .all(),
      ).toEqual([]);
    } finally {
      db.close();
    }
  } finally {
    poll.mockRestore();
    next.mockRestore();
    await shutdown(app);
    cleanup(tmp);
  }
});

test("резерв для напоминания работает до первого графа, поручение ожидает слота", async () => {
  const { tmp, env } = makeEnv("no-graph-");
  const built: string[] = [];
  const app = makeApp({ ...env, LUNA_AUTOMATIONS_V1: "1" }, { built });
  const { state } = app;
  const { planner } = state;
  planner.configureCapacity(state, { mode: "eco" });
  try {
    const rt = await state.runtimes.get("s", tmp);
    const inputs = {
      title: "Тест",
      text: "Проверка",
      rule: { type: "cron" as const, cron: "* * * * *" },
      zone: "UTC",
      miss: "once" as const,
      notify: false,
      delivery: "local" as const,
    };
    const other = await state.runtimes.get("other", tmp);
    const active = planner.create(state, other, { ...inputs, kind: "agent" }, "manual");
    planner.tick(state, active.nextAt ?? 0);
    expect(planner.automationSlots(0)).toBe(0);
    const agent = planner.create(state, rt, { ...inputs, kind: "agent" }, "manual");
    const notice = planner.create(state, rt, { ...inputs, kind: "reminder" }, "manual");
    // До самого срока для постановки таймера достаточно одного значения из индекса.
    const lookup = spyOn(state.log.planner(), "firstReminder");
    try {
      planner.start(state);
      expect(lookup).not.toHaveBeenCalled();
    } finally {
      lookup.mockRestore();
    }
    const received: string[] = [];
    const unsubscribe = state.manager.subscribe(rt.id, (event) => {
      if (event.event === "text_delta") received.push(event.text);
    });
    planner.tick(state, notice.nextAt ?? 0);
    await planner.settled();
    unsubscribe();
    expect(received).toEqual([inputs.text]);
    expect(
      state.log
        .planner()
        .list()
        .history.filter((row) => row.taskId === notice.id),
    ).toMatchObject([{ status: "ok" }]);
    expect(state.log.planner().get(agent.id)?.nextAt).toEqual(agent.nextAt);
    expect(state.log.planner().get(notice.id)?.nextAt).toBeGreaterThan(notice.nextAt ?? 0);
    expect(built).not.toContain("s");
    expect(planner.automationSlots(0)).toBe(1);
  } finally {
    await shutdown(app);
    cleanup(tmp);
  }
});

test("после остановки исполнителя часы D9.4 отсоединены от планировщика", async () => {
  const { tmp, env } = makeEnv("detach-");
  const app = makeApp({ ...env, LUNA_AUTOMATIONS_V1: "1" });
  const tick = spyOn(AutomationClock.prototype, "dispatchDue");
  try {
    const { automations, planner } = app.state;
    if (!automations) throw Error("missing api");
    automations.execution.start();
    await automations.stop();
    planner.tick(app.state, Date.now());
    expect(tick).not.toHaveBeenCalled();
  } finally {
    tick.mockRestore();
    await shutdown(app);
    cleanup(tmp);
  }
});

test("при каждом старте берём лимит из профиля, игнорируя его подмену в проекте", async () => {
  const { tmp, env } = makeEnv("capacity-start-");
  const directory = userConfigDir(env);
  try {
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, ".luna.toml"), '[automations.capacity]\nmode="performance"');
    for (const [settings, expected] of [
      ['[automations.capacity]\nmode="eco"', 1],
      ['[automations.capacity]\nmode="custom"\nlimit=7', 7],
      ['[automations.capacity]\nmode="custom"\nlimit=0', 3],
      ["[broken", 1],
      ["", 3],
    ] as const) {
      writeFileSync(join(directory, "config.toml"), settings);
      const app = makeApp({ ...env, LUNA_PLUGIN_MODE: "local", LUNA_AUTOMATIONS_V1: "1" });
      try {
        expect(app.state.planner.automationSlots(0)).toBe(expected);
        expect(app.state.environment.publicNetwork).toBe(false);
        expect(app.state.environment.telegram).toBe(false);
      } finally {
        await shutdown(app);
      }
    }
  } finally {
    cleanup(tmp);
  }
});
