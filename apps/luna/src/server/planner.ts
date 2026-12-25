/** Локальные поручения. Только владелец сервера будит очередь. Часовой пояс закреплён при создании. */
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { type EventLog, processAlive } from "@luna/core";
import {
  nextSchedule,
  resolveReminder,
  ScheduleChange,
  type ScheduledTask,
  ScheduleInput,
  scheduleLocal,
} from "@luna/protocol";
import type { Hono } from "hono";
import type { ServerState } from "./app.ts";
import { personalDir } from "./personal.ts";
import { isChatSession, runtimeFor, type SessionRuntime } from "./runtime.ts";
import { sessionThread } from "./session-threads.ts";
import { trustError } from "./trust.ts";
import { runScheduled } from "./turns.ts";

const GRACE_MS = 60_000;
// Без клиента нет /health и сигнала после сна. Сверяем только часы до четырёх раз
// в час на дальних сроках. Задержка заодно укладывается в 32 бита setTimeout.
const MAX_DELAY_MS = 15 * 60_000;
const CLOCK_DRIFT_MS = 1_000;
const MAX_ACTIVE = 3;
const MAX_RUN_MS = 60 * 60_000;
const STALE = "Задача изменилась. Откройте её заново.";
const CHANGED = "Профиль, модель или доступ изменились. Проверьте настройки задачи.";
class PlanError extends Error {}

function session(state: ServerState, id: string) {
  const info = state.log.info(id);
  if (
    !info ||
    !isChatSession(info) ||
    info.meta.forkStatePending ||
    sessionThread(info)?.deletedAt !== undefined
  )
    throw new PlanError("Чат недоступен.");
  if (trustError(state.trustCheck, info.workdir))
    throw new PlanError("Нет доступа к папке проекта.");
  return info;
}

function next(input: ScheduleInput, now: number) {
  try {
    return nextSchedule(input.rule, input.zone, now);
  } catch {
    throw new PlanError("Проверьте дату, время и часовой пояс. Нужен будущий запуск.");
  }
}

function identity(runtime: SessionRuntime) {
  const binding = runtime.binding();
  const config = runtime.config();
  return {
    profile: binding?.record.spec.name ?? "Основной",
    reviewId: [binding?.reviewId ?? "", runtime.routeKey(config)].join("/"),
    access: config.access,
  };
}

function sameContext(runtime: SessionRuntime, task: ScheduledTask) {
  const context = identity(runtime);
  return task.reviewId === context.reviewId && task.access === context.access;
}

export class Planner {
  private readonly store;
  private timer?: ReturnType<typeof setTimeout> | undefined;
  private readonly pending = new Set<Promise<void>>();
  private enabled = false;
  private missedThrough = -Infinity;
  private clockOrigin = 0;
  private stopped = false;

  constructor(log: EventLog) {
    this.store = log.planner();
  }

  start(state: ServerState) {
    if (this.enabled || this.stopped) return;
    this.store.recoverAbandoned(processAlive);
    this.enabled = true;
    this.missedThrough = Date.now() - GRACE_MS;
    this.arm(state);
  }

  /** Сигнал после сна не даёт встроенному или остановленному серверу владение очередью. */
  wake(state: ServerState) {
    if (this.enabled && !this.stopped) this.dispatch(state, Date.now());
  }

  /** Существующий пульс Desktop. В обычном случае нет обращения к БД или замены таймера. */
  checkClock(state: ServerState) {
    if (!this.timer) return;
    if (Math.abs(Date.now() - performance.now() - this.clockOrigin) >= CLOCK_DRIFT_MS)
      this.wake(state);
  }

  private dispatch(state: ServerState, now: number, expected?: number) {
    try {
      this.tick(state, now, expected);
    } catch {
      console.warn("Luna: planner unavailable");
      clearTimeout(this.timer);
      this.scheduleTimer(state, now, now + GRACE_MS);
    }
  }

  private arm(state: ServerState) {
    clearTimeout(this.timer);
    this.timer = undefined;
    // Освобождение слота или чата само вызывает changed(). Опрос не нужен.
    if (!this.enabled || this.stopped || this.pending.size >= MAX_ACTIVE) return;
    const at = this.store.nextDue();
    if (at === null) return;
    this.scheduleTimer(state, Date.now(), at);
  }

  private scheduleTimer(state: ServerState, now: number, at: number) {
    // Изменение очереди могло опередить /health после скачка часов.
    const origin = now - performance.now();
    if (Math.abs(origin - this.clockOrigin) >= GRACE_MS) this.missedThrough = now - GRACE_MS;
    this.clockOrigin = origin;
    const delay = Math.max(0, Math.min(at - now, MAX_DELAY_MS));
    const timer = setTimeout(() => {
      if (this.timer !== timer || this.stopped) return;
      this.timer = undefined;
      const current = Date.now();
      // Дальний срок или откат часов. Сохранённый срок остаётся абсолютным.
      if (current < at) this.scheduleTimer(state, current, at);
      else this.dispatch(state, current, now + delay);
    }, delay);
    timer.unref();
    this.timer = timer;
  }

  private changed(state: ServerState, finished?: string) {
    state.status.publish({
      event: "planner_changed",
      ...(finished && readable(state, finished) ? { finished } : {}),
    });
    this.arm(state);
  }

  create(
    state: ServerState,
    runtime: SessionRuntime,
    raw: ScheduleInput,
    source: "chat" | "manual",
    turnId?: string,
    delayMs?: number,
  ) {
    const info = session(state, runtime.id);
    const input = resolveReminder(ScheduleInput.parse(raw));
    if (!state.runtimes.store.matchesSchedule(runtime.state)) throw new PlanError(CHANGED);
    const context = identity(runtime);
    const fromChat = source === "chat";
    if (fromChat && (state.manager.get(runtime.id)?.origin !== "message" || runtime.state.plan))
      throw new PlanError("Планировать можно только по просьбе пользователя в чате.");
    const draft = fromChat && (context.access !== "full" || runtime.turnAccess() !== "full");
    // Короткий таймер не должен истечь, пока человек читает карточку подтверждения.
    const now = Date.now();
    if (delayMs && input.rule.type === "once") {
      const atMs = now + delayMs;
      input.rule = { type: "once", ...scheduleLocal(atMs, input.zone), atMs };
    }
    const task: ScheduledTask = {
      ...input,
      ...context,
      sessionId: runtime.id,
      id: randomUUID(),
      project: info.workdir === personalDir(state.env) ? "Личное" : basename(info.workdir),
      state: draft ? "draft" : "active",
      nextAt: draft && delayMs ? null : next(input, now),
      ...(draft && delayMs ? { draftDelayMs: delayMs } : {}),
      revision: 1,
      running: false,
      ...(turnId ? { turnId } : {}),
    };
    this.store.create(task);
    this.changed(state);
    return task;
  }

  private requireChat(state: ServerState, runtime: SessionRuntime) {
    session(state, runtime.id);
    const run = state.manager.get(runtime.id);
    if (
      run?.origin !== "message" ||
      run.finished !== null ||
      this.stopped ||
      !state.runtimes.store.matchesSchedule(runtime.state)
    )
      throw new PlanError(CHANGED);
  }

  chatTasks(state: ServerState, runtime: SessionRuntime): ScheduledTask[] {
    this.requireChat(state, runtime);
    return this.store.forSession(runtime.id);
  }

  async changeFromChat(
    state: ServerState,
    runtime: SessionRuntime,
    id: string,
    change: ScheduleChange,
    confirmed: boolean,
    delayMs?: number,
  ): Promise<ScheduledTask | null> {
    this.requireChat(state, runtime);
    if (runtime.state.plan || change.action === "run") throw new PlanError(STALE);
    if (!confirmed && (runtime.turnAccess() !== "full" || identity(runtime).access !== "full"))
      throw new PlanError(CHANGED);
    const task = this.store.get(id);
    if (!task || task.sessionId !== runtime.id) throw new PlanError(STALE);
    await this.change(state, id, ScheduleChange.parse(change), runtime, delayMs);
    return this.store.get(id);
  }

  async change(
    state: ServerState,
    id: string,
    change: ScheduleChange,
    chat?: SessionRuntime,
    delayMs?: number,
  ) {
    const task = this.store.get(id);
    if (!task || task.running || task.revision !== change.revision) throw new PlanError(STALE);
    const { action, input } = change;
    if ((action === "edit") !== !!input) throw new PlanError(STALE);
    if (action === "run") {
      if (this.stopped || this.pending.size >= MAX_ACTIVE || state.runtimes.running(task.sessionId))
        throw new PlanError("Чат или планировщик занят. Повторите запуск позже.");
      const info = session(state, task.sessionId);
      const runtime = await runtimeFor(state.runtimes, info.id, info.workdir);
      if (runtime instanceof Response || !this.canStart(state, runtime, task))
        throw new PlanError(CHANGED);
      if (this.pending.size >= MAX_ACTIVE || state.runtimes.running(task.sessionId))
        throw new PlanError(STALE);
      const run = this.store.claimNow(task, Date.now());
      if (!run) throw new PlanError(STALE);
      this.launch(state, task, run.id);
    } else if (action === "delete") {
      if (!this.store.remove(id, change.revision)) throw new PlanError(STALE);
    } else {
      if (action === "pause") {
        if (task.state !== "active") throw new PlanError(STALE);
        task.state = "paused";
        task.nextAt = null;
      } else {
        if (
          (action === "approve" && task.state !== "draft") ||
          (action === "resume" && task.state !== "paused") ||
          task.state === "done"
        )
          throw new PlanError(STALE);
        const info = session(state, task.sessionId);
        const runtime = chat ?? (await runtimeFor(state.runtimes, task.sessionId, info.workdir));
        if (runtime instanceof Response) throw new PlanError(STALE);
        if (!state.runtimes.store.matchesSchedule(runtime.state) || !sameContext(runtime, task))
          throw new PlanError(CHANGED);
        if (input) {
          if (input.rule.type === "once" && task.state === "paused") next(input, Date.now());
          if (
            input.rule.type !== "once" ||
            task.rule.type !== "once" ||
            input.rule.atMs !== task.rule.atMs ||
            input.zone !== task.zone
          )
            delete task.draftDelayMs;
          if (delayMs && task.state === "draft") task.draftDelayMs = delayMs;
          Object.assign(task, input);
        }
        const now = Date.now();
        if (action === "approve" && task.draftDelayMs) {
          const atMs = now + task.draftDelayMs;
          task.rule = { type: "once", ...scheduleLocal(atMs, task.zone), atMs };
          delete task.draftDelayMs;
        }
        if (action !== "edit") task.state = "active";
        task.nextAt = task.state === "paused" || task.draftDelayMs ? null : next(task, now);
      }
      if (!this.store.update(task)) throw new PlanError(STALE);
    }
    this.changed(state);
  }

  /** Резервируем интервал до любого await. Пропущенную серию сворачиваем в один запуск. */
  tick(state: ServerState, now: number, expected?: number) {
    if (this.stopped) return;
    // Сравниваем с ожидаемым срабатыванием. Долгое ожидание свободного чата
    // или слота само по себе не означает пропуск. При откате часов сдвигаем границу назад.
    if (expected === undefined || now - expected >= GRACE_MS) this.missedThrough = now - GRACE_MS;
    else this.missedThrough = Math.min(this.missedThrough, now - GRACE_MS);
    const due = this.store.due(now, MAX_ACTIVE - this.pending.size);
    if (!due.length) {
      this.arm(state);
      return;
    }
    for (const task of due) {
      if (task.nextAt === null) continue;
      const overdue = task.nextAt <= this.missedThrough;
      let nextAt: number | null = null;
      let invalid = false;
      if (task.rule.type !== "once") {
        try {
          nextAt = next(task, now);
        } catch {
          invalid = true;
        }
      }
      const run = this.store.claim(task, nextAt, now);
      if (!run) continue;
      if (invalid || (overdue && task.miss === "skip")) {
        this.store.finish(
          run.id,
          invalid ? "error" : "skipped",
          invalid ? "Не удалось рассчитать повтор." : "Время запуска пропущено.",
        );
        continue;
      }
      this.launch(state, task, run.id);
    }
    this.changed(state);
  }

  private launch(state: ServerState, task: ScheduledTask, id: string) {
    const job = this.execute(state, task, id)
      .catch(() => {
        console.warn("Luna: failed to record schedule result");
      })
      .finally(() => {
        this.pending.delete(job);
        this.changed(state, task.sessionId);
      });
    this.pending.add(job);
  }

  private async execute(state: ServerState, task: ScheduledTask, runId: string) {
    try {
      const info = session(state, task.sessionId);
      const result = await runScheduled(state, task, info.workdir, MAX_RUN_MS);
      this.store.finish(runId, result.status, result.detail);
    } catch (error) {
      this.store.finish(
        runId,
        "error",
        error instanceof PlanError
          ? error.message
          : "Не удалось запустить задачу. Проверьте чат и доступ к проекту.",
      );
    }
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  canStart(state: ServerState, runtime: SessionRuntime, task: ScheduledTask) {
    return (
      !this.stopped &&
      state.runtimes.store.matchesSchedule(runtime.state) &&
      !runtime.state.plan &&
      !runtime.hasLiveTasks &&
      !runtime.session.pendingApprovals().length &&
      sameContext(runtime, task)
    );
  }

  async settled() {
    await Promise.allSettled([...this.pending]);
  }
}

function readable(state: ServerState, id: string) {
  try {
    session(state, id);
    return true;
  } catch {
    return false;
  }
}

export function plannerRoutes(app: Hono, state: ServerState) {
  app.get("/planner/count", (c) =>
    c.json({
      count: state.log.planner().count((id) => readable(state, id), c.req.query("active") === "1"),
    }),
  );
  app.post("/planner/wake", (c) => {
    state.planner.wake(state);
    return c.json({ ok: true });
  });
  app.get("/planner", (c) => {
    const snapshot = state.log.planner().list();
    const visible = new Map<string, boolean>();
    function canRead({ sessionId }: { sessionId: string }) {
      if (!visible.has(sessionId)) {
        visible.set(sessionId, readable(state, sessionId));
      }
      return visible.get(sessionId);
    }
    return c.json({
      tasks: snapshot.tasks.filter(canRead),
      history: snapshot.history.filter(canRead),
    });
  });
  app.get("/sessions/:id/schedules", (c) => {
    try {
      session(state, c.req.param("id"));
    } catch {
      return c.json({ error: "not_found" }, 404);
    }
    return c.json({ tasks: state.log.planner().forSession(c.req.param("id")) });
  });
  app.post("/sessions/:id/schedules", async (c) => {
    const parsed = ScheduleInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "bad_request" }, 400);
    try {
      const info = session(state, c.req.param("id"));
      const runtime = await runtimeFor(state.runtimes, info.id, info.workdir);
      if (runtime instanceof Response) return runtime;
      return c.json(state.planner.create(state, runtime, parsed.data, "manual"));
    } catch (error) {
      return c.json(
        {
          error: "schedule_invalid",
          detail: error instanceof PlanError ? error.message : "Проверьте настройки чата.",
        },
        409,
      );
    }
  });
  app.post("/planner/:id", async (c) => {
    const parsed = ScheduleChange.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "bad_request" }, 400);
    try {
      await state.planner.change(state, c.req.param("id"), parsed.data);
      return c.json({ ok: true });
    } catch (error) {
      return c.json(
        { error: "schedule_conflict", detail: error instanceof PlanError ? error.message : STALE },
        409,
      );
    }
  });
}
