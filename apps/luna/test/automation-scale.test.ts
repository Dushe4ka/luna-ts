import { expect, jest, spyOn, test } from "bun:test";
import { canonicalPath, McpManager, toAbsPath } from "@luna/core";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import { AutomationClock } from "../src/server/automation/clock.ts";
import { reviewOf } from "../src/server/automation/suggestions.ts";
import { AutomationWorkspace } from "../src/server/automation/workspace.ts";
import { LUNA_NOTICE } from "../src/server/turns.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

const full = process.env.LUNA_AUTOMATION_SCALE === "1";
const start = Date.UTC(2030, 0, 1);
const hour = 3_600_000;
const session = "scale";
const early = 7;

// Fake timers сдвигают также Bun.nanoseconds() и process.hrtime().
function cpuMs(since: NodeJS.CpuUsage) {
  const { user, system } = process.cpuUsage(since);
  return (user + system) / 1000;
}

function publish(app: LunaApp, count: number) {
  const { automations, log } = app.state;
  if (!automations) throw Error("D9.4 недоступен");
  for (let i = 0; i < count; i++) {
    const hours = i < early ? 1 : i === count - 1 ? 5 : 3;
    const seconds = hours * 3600;
    const text = `Задача ${i}`;
    const draft = automations.save(session, {
      requestId: `create-${i}`,
      title: text,
      baseVersion: 0,
      expectedRevision: 0,
      expectedDraftRevision: 0,
      content: {
        schemaVersion: 1,
        settings: { miss: "once" },
        permissions: [],
        dependencies: [],
        graph: {
          nodes: [
            { nodeId: "start", type: "delay", version: 1, inputs: {}, config: { seconds } },
            {
              nodeId: "end",
              type: "notify",
              version: 1,
              inputs: {},
              config: { target: "chat", text },
            },
          ],
          edges: [{ from: { nodeId: "start", port: "out" }, to: { nodeId: "end", port: "in" } }],
        },
      },
    });
    automations.publish(session, draft.draftId, {
      ...reviewOf(draft),
      confirmed: true,
      requestId: `publish-${i}`,
    });
  }
  expect(log.hasPublishedAutomations()).toBe(true);
}

function counts(app: LunaApp) {
  return app.state.log.automationStore((db) =>
    db
      .query<{ pending: number; runs: number; ok: number }, []>(`
      SELECT (SELECT count(*) FROM automation_wakes) AS pending,
        count(*) AS runs, count(*) FILTER (WHERE status='ok') AS ok FROM automation_runs
    `)
      .get(),
  );
}

function checkDelivered(app: LunaApp, count: number, delivered: number, baseline: number) {
  expect(counts(app)).toEqual({ pending: count - delivered, runs: delivered, ok: delivered });
  const texts = app.state.log
    .records(session)
    .filter((row) => row.type === LUNA_NOTICE)
    .map((row) => row.payload.text);
  expect(texts).toHaveLength(delivered);
  expect(texts.sort()).toEqual(Array.from({ length: delivered }, (_, i) => `Задача ${i}`).sort());
  expect(jest.getTimerCount() - baseline).toBe(delivered < count ? 1 : 0);
}

// Планировщик будит следующую порцию таймером, исполнитель продолжает через setImmediate.
// Не вызываем tick вручную: потерянное пробуждение должно привести к падению проверки.
async function drain(app: LunaApp, count: number) {
  const pending = app.state.log.automationStore((db) =>
    db.query(`SELECT 1 FROM automation_steps WHERE status='ready'
      UNION ALL SELECT 1 FROM automation_wakes WHERE paused=0 AND at<=? LIMIT 1`),
  );
  for (let i = 0; i < count + 2; i++) {
    jest.advanceTimersByTime(1);
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (!pending.get(Date.now())) return;
  }
  throw Error("Очередь не обработана");
}

for (const count of [100, 1_000, 10_000]) {
  test.skipIf(count > 100 && !full)(
    `D9.4 · ${count} ожидающих задач, сон и перезапуск без дублей`,
    async () => {
      const { tmp, env } = makeEnv("automation-scale-");
      const built: string[] = [];
      const open = () =>
        makeApp({ ...env, LUNA_PLUGIN_MODE: "local", LUNA_AUTOMATIONS_V1: "1" }, { built });
      const network = spyOn(globalThis, "fetch").mockRejectedValue(Error("Сеть запрещена"));
      const mcp = spyOn(McpManager.prototype, "start").mockResolvedValue([]);
      const files = spyOn(AutomationWorkspace.prototype, "apply").mockRejectedValue(
        Error("Файлы запрещены"),
      );
      let app: LunaApp | undefined;
      jest.useFakeTimers({ now: start });
      try {
        app = open();
        const { state } = app;
        // У пустого сервера уже есть часовая очистка материалов.
        const baseline = jest.getTimerCount();
        expect(state.environment.localOnly).toBe(true);
        state.log.create(toAbsPath(canonicalPath(tmp)), { id: session });
        const seed = process.cpuUsage();
        publish(app, count);
        const publishCpuMs = cpuMs(seed);
        if (full) console.log("SCALE published", { count, publishCpuMs });
        state.planner.start(state);
        await new Promise<void>((resolve) => setImmediate(resolve));
        checkDelivered(app, count, 0, baseline);

        const tick = spyOn(state.planner, "tick");
        const nextWake = spyOn(AutomationClock.prototype, "nextWake");
        const due = spyOn(state.log.planner(), "nextDue");
        const changes = state.log.automationStore((db) => db.query("SELECT total_changes()"));
        const before = changes.get();
        const idle = process.cpuUsage();
        try {
          for (let i = 0; i < 100; i++) {
            jest.advanceTimersByTime(hour / 200);
            state.planner.checkClock(state);
          }
          expect(tick).not.toHaveBeenCalled();
          expect(nextWake).not.toHaveBeenCalled();
          expect(due).not.toHaveBeenCalled();
          expect(changes.get()).toEqual(before);
        } finally {
          due.mockRestore();
          nextWake.mockRestore();
          tick.mockRestore();
        }
        const idleCpuMs = cpuMs(idle);
        const idleRssBytes = process.memoryUsage().rss;
        checkDelivered(app, count, 0, baseline);

        jest.setSystemTime(start + 2 * hour);
        state.planner.checkClock(state);
        expect(counts(app)?.runs).toBe(early);
        await drain(app, early);
        checkDelivered(app, count, early, baseline);

        // Остановка между фиксацией части запусков и первым шагом исполнителя.
        jest.setSystemTime(start + 4 * hour);
        state.planner.wake(state);
        const accepted = counts(app);
        expect(accepted?.ok).toBe(early);
        expect(accepted?.runs).toBeGreaterThan(early);
        expect(accepted?.pending).toBeGreaterThan(1);
        await shutdown(app);
        expect(jest.getTimerCount()).toBe(0);

        const reopen = process.cpuUsage();
        app = open();
        app.state.planner.start(app.state);
        const reopenCpuMs = cpuMs(reopen);
        expect(jest.getTimerCount() - baseline).toBe(1);
        expect(counts(app)).toEqual(accepted);
        if (full) console.log("SCALE recovered", { count, reopenCpuMs, ...accepted });
        const wake = process.cpuUsage();
        await drain(app, count);
        const wakeCpuMs = cpuMs(wake);
        checkDelivered(app, count, count - 1, baseline);
        await shutdown(app);
        expect(jest.getTimerCount()).toBe(0);

        // Последний срок истёк при выключенной службе. Повтор сигнала ничего не добавляет.
        jest.setSystemTime(start + 6 * hour);
        app = open();
        app.state.planner.start(app.state);
        expect(jest.getTimerCount() - baseline).toBe(1);
        await drain(app, 1);
        checkDelivered(app, count, count, baseline);
        app.state.planner.wake(app.state);
        await drain(app, 1);
        checkDelivered(app, count, count, baseline);
        await shutdown(app);
        expect(jest.getTimerCount()).toBe(0);
        expect(built).toEqual([]);
        expect(network).not.toHaveBeenCalled();
        expect(mcp).not.toHaveBeenCalled();
        expect(files).not.toHaveBeenCalled();
        if (full)
          console.log("SCALE", {
            count,
            publishCpuMs,
            idleCpuMs,
            idleRssBytes,
            reopenCpuMs,
            wakeCpuMs,
          });
      } finally {
        try {
          if (app && !app.state.log.closed.aborted) await shutdown(app);
        } finally {
          jest.useRealTimers();
          network.mockRestore();
          mcp.mockRestore();
          files.mockRestore();
          cleanup(tmp);
        }
      }
    },
    // На Windows CI даже 1 000 публикаций и доставок на диск заняли 41 с.
    // Тайм-аут всего сценария не участвует в сравнении p95 и RSS.
    count === 100 ? 30_000 : count === 1_000 ? 360_000 : 1_200_000,
  );
}
