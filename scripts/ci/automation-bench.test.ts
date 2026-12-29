import { expect, test } from "bun:test";
import { type PlannerData, scheduleLocal } from "@luna/protocol";
import { type LunaApp, shutdown } from "../../apps/luna/src/server/app.ts";
import { cleanup, makeApp, makeEnv } from "../../apps/luna/test/support/server.ts";
import { p95 } from "./automation-bench.ts";

test("p95 берёт ближайший ранг и не меняет порядок наблюдений", () => {
  const ms = Array.from({ length: 20 }, (_, i) => 20 - i);
  expect(p95(ms)).toBe(19);
  expect(ms[0]).toBe(20);
  expect(p95([...ms, 100])).toBe(20);
});

test("p95 не скрывает короткие серии и ошибочные задержки", () => {
  expect(() => p95(Array(19).fill(0))).toThrow();
  for (const bad of [-1, NaN, Infinity]) {
    expect(() => p95([...Array(20).fill(0), bad])).toThrow();
  }
});

const elapsed = (start: number) => (Bun.nanoseconds() - start) / 1e6;

async function readPlanner(app: LunaApp) {
  const start = Bun.nanoseconds();
  const response = await app.request("/planner", { headers: { authorization: "Bearer t" } });
  if (!response.ok) throw Error(`GET /planner: ${response.status}`);
  const data = (await response.json()) as PlannerData;
  return { data, ms: elapsed(start) };
}

// Отдельный профиль на точку. Создание задач и подписок не входит в задержку доставки.
async function sample(count: number, journal: boolean) {
  const root = makeEnv("latency-");
  try {
    return await measure(root, count, journal);
  } finally {
    cleanup(root.tmp);
  }
}

async function measure(root: ReturnType<typeof makeEnv>, count: number, journal: boolean) {
  const built: string[] = [];
  const start = Bun.nanoseconds();
  const app = makeApp(
    { ...root.env, LUNA_PLUGIN_MODE: "local", LUNA_AUTOMATIONS_V1: process.env.CANDIDATE },
    { built },
  );
  const makeAppMs = elapsed(start);
  const { state } = app;
  try {
    const empty = await readPlanner(app);
    expect(empty.data.tasks).toHaveLength(0);
    const due = Math.ceil(Date.now() / 60000) * 60000 + 3600000;
    const reminder = (atMs: number, text: string) => ({
      title: text,
      text,
      kind: "reminder" as const,
      delivery: "local" as const,
      notify: false,
      rule: { type: "once" as const, ...scheduleLocal(atMs, "UTC"), atMs },
      zone: "UTC",
      miss: "once" as const,
    });
    const first = await state.runtimes.get("chat0", root.tmp);
    const sleeper = state.planner.create(state, first, reminder(due + 3600000, "later"), "manual");
    for (let i = 1; i < 100; i++) state.log.planner().create({ ...sleeper, id: `sleep${i}` });
    const loaded = await readPlanner(app);
    expect(loaded.data.tasks).toHaveLength(100);
    const deliveries: number[] = [];
    const recipients = new Set<string>();
    const ids: string[] = [];
    let tick = 0;
    for (let i = 0; i < count; i++) {
      const rt = await state.runtimes.get(`chat${i}`, root.tmp);
      const task = state.planner.create(state, rt, reminder(due, rt.id), "manual");
      ids.push(task.id);
      state.manager.subscribe(rt.id, (event) => {
        if (event.event === "text_delta" && event.text === rt.id) {
          deliveries.push(elapsed(tick));
          recipients.add(rt.id);
        }
      });
    }
    state.planner.start(state);
    // Открытый журнал заново получает снимок после каждого завершения.
    const reads: ReturnType<typeof readPlanner>[] = [];
    const unsubscribe = state.status.subscribe((event) => {
      if (journal && event.event === "planner_changed" && event.finished)
        reads.push(readPlanner(app));
    });
    // Срок задаём явно. Ожидание системного таймера не измеряется.
    tick = Bun.nanoseconds();
    state.planner.tick(state, due);
    await state.planner.settled();
    const batchMs = elapsed(tick);
    unsubscribe();
    const snapshots = await Promise.all(reads);
    const journalMs = elapsed(tick);
    expect(snapshots).toHaveLength(journal ? count : 0);
    const final = snapshots.at(-1) ?? (await readPlanner(app));
    expect(
      final.data.history
        .filter((row) => row.status === "ok")
        .map((row) => row.taskId)
        .sort(),
    ).toEqual(ids.sort());
    expect(deliveries).toHaveLength(count);
    expect(recipients.size).toBe(count);
    expect(built).toEqual([]);
    return { makeAppMs, emptyMs: empty.ms, open100Ms: loaded.ms, deliveries, batchMs, journalMs };
  } finally {
    state.planner.stop();
    await shutdown(app);
  }
}

if (process.env.LUNA_BENCH_LATENCY === "1") {
  test("локальные напоминания и история планировщика", async () => {
    let requests = 0;
    const original = globalThis.fetch;
    try {
      globalThis.fetch = Object.assign(async () => {
        requests++;
        throw Error("Network disabled");
      }, globalThis.fetch);
      for (const [count, journal] of [
        [1, false],
        [3, false],
        [3, true],
      ] as const) {
        await sample(count, journal); // прогрев
        const rows = [];
        for (let i = 0; i < 20; i++) rows.push(await sample(count, journal));
        const deliveries = rows.flatMap((r) => r.deliveries);
        expect(requests).toBe(0);
        console.log(
          "BENCH " +
            JSON.stringify({
              count,
              journal,
              samples: rows.length,
              texts: deliveries.length,
              fetchAttempts: requests,
              p95Ms: {
                makeApp: p95(rows.map((r) => r.makeAppMs)),
                getEmpty: p95(rows.map((r) => r.emptyMs)),
                get100: p95(rows.map((r) => r.open100Ms)),
                tickToText: p95(deliveries),
                tickToSettled: p95(rows.map((r) => r.batchMs)),
                ...(journal && { tickToHistory: p95(rows.map((r) => r.journalMs)) }),
              },
            }),
        );
      }
    } finally {
      globalThis.fetch = original;
    }
  }, 90000);
}
