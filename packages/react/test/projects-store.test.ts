import { describe, expect, test } from "bun:test";
import { ServerError, type StreamEvent } from "@luna/client";
import {
  type Delay,
  type ProjectsClient,
  ProjectsStore,
  RECONNECT_DELAYS_MS,
  readable,
  type Scheduler,
} from "../src/index.ts";

/** Ручной планировщик: «кадр» наступает, только когда тест вызывает `flush`. */
class ManualScheduler implements Scheduler {
  private queue: (() => void)[] = [];

  schedule(fn: () => void): () => void {
    this.queue.push(fn);
    return () => {
      this.queue = this.queue.filter((f) => f !== fn);
    };
  }

  flush(): void {
    const queue = this.queue;
    this.queue = [];
    for (const fn of queue) fn();
  }
}

const status = (id: string, st: string, updated = 1, workdir = "/w") =>
  ({ id, workdir, title: `t ${id}`, status: st, updated }) as never;

const project = (workdir: string) =>
  ({
    workdir,
    name: workdir,
    kind: "project",
    exists: true,
    counts: { running: 0, queued: 0, waiting: 0, done: 0, error: 0 },
  }) as never;

/** Ждёт, пока выполнится условие (микрозадачи без реального времени). */
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i += 1) await Promise.resolve();
  expect(cond()).toBe(true);
}

/** Один «разговор» с потоком: события, затем либо конец, либо ошибка, либо висим до signal. */
type Script = { events: StreamEvent[]; end: "close" | "throw" | "hang" };

function fakeClient(scripts: Script[], projectsAnswers: unknown[][] = [[project("/w")]]) {
  const calls = { stream: 0, listProjects: 0, signals: [] as AbortSignal[] };
  const client: ProjectsClient = {
    async listProjects() {
      const answer = projectsAnswers[Math.min(calls.listProjects, projectsAnswers.length - 1)];
      calls.listProjects += 1;
      return answer as never;
    },
    async *stream(signal) {
      const script = scripts[Math.min(calls.stream, scripts.length - 1)];
      calls.stream += 1;
      if (signal) calls.signals.push(signal);
      for (const event of script?.events ?? []) yield event;
      if (script?.end === "throw")
        throw new ServerError("connection to the Luna server dropped: X");
      if (script?.end === "hang") {
        await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
      }
    },
  };
  return { client, calls };
}

/** Задержка, которая записывает паузы и возвращает управление сразу. */
function instantDelay(log: number[]): Delay {
  return async (ms) => {
    log.push(ms);
  };
}

describe("ProjectsStore", () => {
  test("снимок /stream заполняет проекты и статусы; session_status обновляет строку", async () => {
    const scheduler = new ManualScheduler();
    const { client } = fakeClient([
      {
        events: [
          { event: "snapshot", sessions: [status("a", "running")] },
          { event: "session_status", session: status("a", "done", 2) },
        ],
        end: "hang",
      },
    ]);
    const store = new ProjectsStore({ client, scheduler, delay: instantDelay([]) });
    store.start();
    await until(() => {
      scheduler.flush();
      const view = store.getSnapshot();
      return view.projects.length === 1 && view.sessions["/w"]?.[0]?.status === "done";
    });
    const view = store.getSnapshot();
    expect(view.connected).toBe(true);
    expect(view.error).toBeNull();
    expect(Object.isFrozen(view)).toBe(true);
    expect(Object.isFrozen(view.sessions["/w"])).toBe(true);
    store.stop();
  });

  test("разрыв потока — connected=false, переподключение и новый снимок заменяет старые строки", async () => {
    const scheduler = new ManualScheduler();
    const pauses: number[] = [];
    const { client, calls } = fakeClient([
      { events: [{ event: "snapshot", sessions: [status("old", "running")] }], end: "throw" },
      { events: [{ event: "snapshot", sessions: [status("new", "idle")] }], end: "hang" },
    ]);
    const store = new ProjectsStore({ client, scheduler, delay: instantDelay(pauses) });
    store.start();
    await until(() => calls.stream === 2);
    await until(() => {
      scheduler.flush();
      const rows = store.getSnapshot().sessions["/w"];
      return rows?.length === 1 && rows[0]?.id === "new";
    });
    expect(pauses).toEqual([1000]);
    expect(store.getSnapshot().connected).toBe(true);
    expect(store.getSnapshot().error).toBeNull();
    store.stop();
  });

  test("в промежутке разрыва connected=false и текст ошибки", async () => {
    const scheduler = new ManualScheduler();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { client } = fakeClient([{ events: [], end: "throw" }]);
    const store = new ProjectsStore({
      client,
      scheduler,
      delay: async () => gate, // пауза держит хранилище в состоянии «разрыв»
    });
    store.start();
    await until(() => {
      scheduler.flush();
      return store.getSnapshot().error !== null;
    });
    const view = store.getSnapshot();
    expect(view.connected).toBe(false);
    expect(view.error).toContain("Связь с сервером Luna прервалась");
    release();
    store.stop();
  });

  test("паузы переподключения: 1 с, 2 с, 5 с, дальше 5 с", async () => {
    const pauses: number[] = [];
    const { client, calls } = fakeClient([{ events: [], end: "throw" }]);
    const store = new ProjectsStore({
      client,
      scheduler: new ManualScheduler(),
      delay: instantDelay(pauses),
    });
    store.start();
    await until(() => calls.stream >= 6);
    store.stop();
    expect(RECONNECT_DELAYS_MS).toEqual([1000, 2000, 5000]);
    expect(pauses.slice(0, 5)).toEqual([1000, 2000, 5000, 5000, 5000]);
  });

  test("projects_changed — перечитывает listProjects", async () => {
    const scheduler = new ManualScheduler();
    const { client, calls } = fakeClient(
      [
        {
          events: [{ event: "snapshot", sessions: [] }, { event: "projects_changed" }],
          end: "hang",
        },
      ],
      [[project("/a")], [project("/a"), project("/b")]],
    );
    const store = new ProjectsStore({ client, scheduler, delay: instantDelay([]) });
    store.start();
    await until(() => {
      scheduler.flush();
      return store.getSnapshot().projects.length === 2;
    });
    expect(calls.listProjects).toBe(2);
    expect(store.getSnapshot().projects.map((p) => p.workdir)).toEqual(["/a", "/b"]);
    store.stop();
  });

  test("settings_changed — сообщает onSettingsChanged, проекты не перечитывает", async () => {
    let changed = 0;
    const { client, calls } = fakeClient([
      {
        events: [
          { event: "snapshot", sessions: [] },
          { event: "settings_changed" },
          { event: "settings_changed" },
        ],
        end: "hang",
      },
    ]);
    const store = new ProjectsStore({
      client,
      scheduler: new ManualScheduler(),
      delay: instantDelay([]),
      onSettingsChanged: () => {
        changed += 1;
      },
    });
    store.start();
    await until(() => changed === 2);
    expect(calls.listProjects).toBe(1);
    store.stop();
  });

  test("session_status меняет счётчики проекта без нового listProjects", async () => {
    const scheduler = new ManualScheduler();
    const { client, calls } = fakeClient([
      {
        events: [
          { event: "snapshot", sessions: [status("a", "running"), status("b", "done", 2)] },
          { event: "session_status", session: status("a", "waiting", 3) },
          { event: "session_status", session: status("c", "error", 4, "/other") },
        ],
        end: "hang",
      },
    ]);
    const store = new ProjectsStore({ client, scheduler, delay: instantDelay([]) });
    store.start();
    await until(() => {
      scheduler.flush();
      return store.getSnapshot().sessions["/w"]?.[0]?.status === "waiting";
    });
    const counts = store.getSnapshot().projects[0]?.counts;
    expect(counts).toEqual({ running: 0, queued: 0, waiting: 1, done: 1, error: 0 });
    expect(calls.listProjects).toBe(1);
    store.stop();
  });

  test("после снимка проект без строк — нули, а не устаревшие счётчики сервера", async () => {
    const scheduler = new ManualScheduler();
    const stale = {
      ...(project("/w") as object),
      counts: { running: 0, queued: 0, waiting: 0, done: 3, error: 1 },
    };
    const { client } = fakeClient(
      [{ events: [{ event: "snapshot", sessions: [] }], end: "hang" }],
      [[stale]],
    );
    const store = new ProjectsStore({ client, scheduler, delay: instantDelay([]) });
    store.start();
    await until(() => {
      scheduler.flush();
      return store.getSnapshot().projects.length === 1;
    });
    expect(store.getSnapshot().connected).toBe(true);
    expect(store.getSnapshot().projects[0]?.counts).toEqual({
      running: 0,
      queued: 0,
      waiting: 0,
      done: 0,
      error: 0,
    });
    store.stop();
  });

  test("session_removed убирает строку", async () => {
    const scheduler = new ManualScheduler();
    const { client } = fakeClient([
      {
        events: [
          { event: "snapshot", sessions: [status("a", "done"), status("b", "done", 2)] },
          { event: "session_removed", id: "a" },
        ],
        end: "hang",
      },
    ]);
    const store = new ProjectsStore({ client, scheduler, delay: instantDelay([]) });
    store.start();
    await until(() => {
      scheduler.flush();
      return store.getSnapshot().sessions["/w"]?.length === 1;
    });
    expect(store.getSnapshot().sessions["/w"]?.map((r) => r.id)).toEqual(["b"]);
    store.stop();
  });

  test("обновления пакетируются: один кадр — одно уведомление", async () => {
    const scheduler = new ManualScheduler();
    const { client } = fakeClient([
      {
        events: [
          { event: "snapshot", sessions: [status("a", "running")] },
          { event: "session_status", session: status("a", "waiting", 2) },
          { event: "session_status", session: status("a", "done", 3) },
        ],
        end: "hang",
      },
    ]);
    const store = new ProjectsStore({ client, scheduler, delay: instantDelay([]) });
    let notified = 0;
    store.subscribe(() => {
      notified += 1;
    });
    store.start();
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    expect(notified).toBe(0);
    scheduler.flush();
    expect(notified).toBe(1);
    expect(store.getSnapshot().sessions["/w"]?.[0]?.status).toBe("done");
    expect(store.getSnapshot()).toBe(store.getSnapshot());
    store.stop();
  });

  test("stop() прекращает переподключения и уведомления", async () => {
    const scheduler = new ManualScheduler();
    const { client, calls } = fakeClient([{ events: [], end: "throw" }]);
    // пауза висит, пока её не прервёт signal (как настоящая)
    const pending: Delay = (_ms, signal) =>
      new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    const store = new ProjectsStore({ client, scheduler, delay: pending });
    let notified = 0;
    store.subscribe(() => {
      notified += 1;
    });
    store.start();
    await until(() => calls.stream === 1);
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    store.stop();
    scheduler.flush();
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    expect(calls.stream).toBe(1);
    expect(calls.signals[0]?.aborted).toBe(true);
    expect(notified).toBe(0);
  });

  test("stop() прерывает живой поток через signal", async () => {
    const { client, calls } = fakeClient([
      { events: [{ event: "snapshot", sessions: [] }], end: "hang" },
    ]);
    const store = new ProjectsStore({
      client,
      scheduler: new ManualScheduler(),
      delay: instantDelay([]),
    });
    store.start();
    await until(() => calls.stream === 1);
    store.stop();
    expect(calls.signals[0]?.aborted).toBe(true);
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    expect(calls.stream).toBe(1);
  });
});

describe("readable: коды рабочего стола", () => {
  test("confirm_full_required, not_a_directory, invalid_setting", () => {
    const full = new ServerError("HTTP 400: confirm_full_required", {
      status: 400,
      code: "confirm_full_required",
    });
    const dir = new ServerError("HTTP 400: not_a_directory", { status: 400 });
    const bad = new ServerError("HTTP 400: invalid_setting", {
      status: 400,
      code: "invalid_setting",
      detail: "max_cost",
    });
    expect(readable(full)).toBe("Полный доступ нужно подтвердить.");
    expect(readable(dir)).toBe("Это не папка.");
    expect(readable(bad)).toBe("Неверное значение настройки: max_cost");
  });
});
