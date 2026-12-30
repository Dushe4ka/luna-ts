import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type PlannerData, scheduleLocal } from "@luna/protocol";
import { type LunaApp, shutdown } from "../../apps/luna/src/server/app.ts";
import { cleanup, makeApp, makeEnv } from "../../apps/luna/test/support/server.ts";
import {
  acceptanceSamples,
  compareSeries,
  p95,
  pairTimeoutMs,
  pooledStartupP95,
  type StartupSample,
  startupP95,
  withPairedSamples,
} from "./automation-bench.ts";

if (process.env.LUNA_BENCH_LATENCY !== "1") {
  test("парные точки идут по очереди, включая прогрев и последний неполный цикл", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bench-order-"));
    const trace: string[] = [];
    const worker = (name: string, first: boolean) =>
      withPairedSamples(dir, first, async (next) => {
        for (let i = 0; i < 5; i++) {
          await next();
          trace.push(name + i);
          await Bun.sleep(3);
          trace.push("/");
        }
      });
    try {
      await Promise.all([worker("A", false), worker("B", true)]);
      expect(trace.join("")).toBe("B0/A0/A1/B1/B2/A2/A3/B3/B4/A4/");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("каждая сторона прерывает ожидание отсутствующего процесса", async () => {
    for (const first of [true, false]) {
      const dir = mkdtempSync(join(tmpdir(), "bench-timeout-"));
      try {
        await expect(withPairedSamples(dir, first, async () => {}, 5)).rejects.toThrow(
          "Таймаут парного замера",
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("ошибка в первой точке не даёт второй версии начать замер", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bench-failure-"));
    try {
      const failed = withPairedSamples(dir, true, async (next) => {
        await next();
        throw Error("Ошибка образца");
      });
      const peer = withPairedSamples(dir, false, async (next) => next(), 100);
      await Promise.all([
        expect(failed).rejects.toThrow("Ошибка образца"),
        expect(peer).rejects.toThrow("Таймаут парного замера: 0"),
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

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

test("общий p95 запуска берёт ранг 200 из 210 сырых замеров для каждой операции", () => {
  const groups = [0, 70, 140].map((offset) =>
    Array.from({ length: 70 }, (_, i) => {
      const n = offset + i + 1;
      return { makeAppMs: n, emptyMs: 231 - n, open100Ms: 2 * n };
    }),
  );
  expect(groups.map((rows) => startupP95(rows).makeApp)).toEqual([67, 137, 207]);
  expect(pooledStartupP95(groups)).toEqual({ makeApp: 200, getEmpty: 220, get100: 400 });
  expect(() => pooledStartupP95(groups.slice(1))).toThrow();
  expect(() => pooledStartupP95(groups.map((rows) => rows.slice(1)))).toThrow();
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

// В новом процессе сервер при старте подключается к уже существующей базе.
// Сравниваем инициализацию приложения. Импорт модулей и наполнение базы в таймер не входят.
async function reopen(count: 0 | 100, samples: number, next: () => Promise<void>) {
  // Подготовка базы входит в очередь первого прогрева, но не в его таймер.
  await next();
  const root = makeEnv("reopen-");
  const built: string[] = [];
  const env = {
    ...root.env,
    LUNA_PLUGIN_MODE: "local",
    LUNA_AUTOMATIONS_V1: process.env.CANDIDATE,
  };
  try {
    const seed = makeApp(env, { built });
    try {
      if (count) {
        const due = Date.now() + 3600000;
        const rt = await seed.state.runtimes.get("chat", root.tmp);
        const task = seed.state.planner.create(
          seed.state,
          rt,
          {
            title: "Тест",
            text: "Проверка",
            kind: "reminder",
            delivery: "local",
            notify: false,
            rule: { type: "once", ...scheduleLocal(due, "UTC", true), atMs: due },
            zone: "UTC",
            miss: "once",
          },
          "manual",
        );
        for (let i = 1; i < count; i++) seed.state.log.planner().create({ ...task, id: `r${i}` });
      }
    } finally {
      await shutdown(seed);
    }
    const open: number[] = [];
    const reads: number[] = [];
    for (let i = -5; i < samples; i++) {
      if (i !== -5) await next();
      const start = Bun.nanoseconds();
      const app = makeApp(env, { built });
      const ms = elapsed(start);
      try {
        app.state.planner.start(app.state);
        const health = await app.request("/health", { headers: { authorization: "Bearer t" } });
        expect(health.ok).toBe(true);
        const { data, ms: read } = await readPlanner(app);
        expect(data.tasks.length).toBe(count);
        if (i >= 0) {
          open.push(ms);
          reads.push(read);
        }
      } finally {
        app.state.planner.stop();
        await shutdown(app);
      }
    }
    expect(built).toEqual([]);
    return { makeApp: p95(open), readPlanner: p95(reads) };
  } finally {
    cleanup(root.tmp);
  }
}

if (process.env.LUNA_BENCH_LATENCY === "1") {
  const extended = process.env.LUNA_BENCH_EXTENDED === "1";
  async function measureLatency(next?: () => Promise<void>) {
    let requests = 0;
    const original = globalThis.fetch;
    try {
      globalThis.fetch = Object.assign(async () => {
        requests++;
        throw Error("Network disabled");
      }, globalThis.fetch);
      const samples = extended ? acceptanceSamples : 20;
      const startup: StartupSample[][] = [];
      for (const [count, journal] of [
        [1, false],
        [3, false],
        [3, true],
      ] as const) {
        const rows = [];
        for (let i = extended ? -5 : -1; i < samples; i++) {
          if (next) await next();
          const row = await sample(count, journal);
          if (i >= 0) rows.push(row);
        }
        if (extended) startup.push(rows);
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
                ...startupP95(rows),
                tickToText: p95(deliveries),
                tickToSettled: p95(rows.map((r) => r.batchMs)),
                ...(journal && { tickToHistory: p95(rows.map((r) => r.journalMs)) }),
              },
            }),
        );
      }
      if (next) {
        const pooled = {
          pooled: true,
          samples: samples * startup.length,
          p95Ms: pooledStartupP95(startup),
          fetchAttempts: requests,
        };
        console.log(`BENCH ${JSON.stringify(pooled)}`);
        for (const reopenCount of [0, 100] as const) {
          const p95Ms = await reopen(reopenCount, samples, next);
          expect(requests).toBe(0);
          console.log(
            `BENCH ${JSON.stringify({ reopenCount, samples, p95Ms, fetchAttempts: requests })}`,
          );
        }
      }
      expect(requests).toBe(0);
    } finally {
      globalThis.fetch = original;
    }
  }

  const timeout = extended ? pairTimeoutMs : 180000;
  test(
    "локальные напоминания и история планировщика",
    async () => {
      if (!extended) return measureLatency();
      const dir = process.env.LUNA_BENCH_PAIR;
      const first = process.env.LUNA_BENCH_FIRST;
      if (!dir || (first !== "0" && first !== "1")) throw Error("Нет параметров парного замера");
      await withPairedSamples(dir, first === "1", measureLatency);
    },
    timeout,
  );
}

test("барьер включения сравнивает медианы двух полных серий с порогом 15%", () => {
  const a = [100, 120, 100, 200, 200, 150];
  expect(compareSeries(a, [115, 115, 180, 235, 240, 250]).blocked).toBe(false);
  expect(compareSeries(a, [116, 116, 10, 235, 240, 250]).blocked).toBe(true);
  expect(compareSeries(a, [140, 135, 100, 210, 210, 500]).blocked).toBe(false);
  expect(() => compareSeries(a, [1, 2, 3])).toThrow();
  expect(() => compareSeries([...a.slice(0, 5), NaN], a)).toThrow();
});
