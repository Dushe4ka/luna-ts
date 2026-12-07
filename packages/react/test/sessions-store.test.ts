import { describe, expect, test } from "bun:test";
import { ServerError } from "@luna/client";
import { GROUP_LABELS, type Scheduler, type SessionsClient, SessionsStore } from "../src/index.ts";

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

/** Строка `GET /sessions`, как её отдаёт `apps/luna/src/server/sessions.ts`. */
const row = (id: string, group: string, extra: Record<string, unknown> = {}) => ({
  id,
  title: `title ${id}`,
  created: 1,
  updated: 2,
  group,
  relative_time: `${id}-время`,
  running: false,
  background: false,
  ...extra,
});

function fakeClient(sessions: Record<string, unknown>[] = []) {
  const calls = {
    list: [] as string[],
    create: [] as { workdir: string; options: unknown }[],
    remove: [] as string[],
  };
  const client: SessionsClient = {
    async listSessions(workdir) {
      calls.list.push(workdir);
      return sessions as never;
    },
    async createSession(workdir, options) {
      calls.create.push({ workdir, options });
      return "new-id";
    },
    async deleteSession(sessionId) {
      calls.remove.push(sessionId);
    },
  };
  return { client, calls };
}

function makeStore(sessions: Record<string, unknown>[] = []) {
  const { client, calls } = fakeClient(sessions);
  const scheduler = new ManualScheduler();
  const store = new SessionsStore({ client, workdir: "/w", scheduler });
  return { store, client, calls, scheduler };
}

describe("SessionsStore: loaded", () => {
  test("до первого refresh список не считается загруженным (пустое состояние не мелькает)", async () => {
    const { store, scheduler } = makeStore([]);
    expect(store.getSnapshot().loaded).toBe(false);
    await store.refresh();
    scheduler.flush();
    expect(store.getSnapshot().loaded).toBe(true);
    expect(store.getSnapshot().groups).toHaveLength(0);
  });
});

describe("SessionsStore: группы (перенос test_tui_sidebars.py)", () => {
  test("подписи групп как в Python", () => {
    expect(GROUP_LABELS).toEqual({
      today: "Сегодня",
      yesterday: "Вчера",
      week: "На этой неделе",
      older: "Ранее",
    });
  });

  test("сессии группируются по дням, пустые группы пропускаются", async () => {
    const { store, calls } = makeStore([row("t1", "today"), row("t2", "older")]);
    await store.refresh();
    const view = store.getSnapshot();
    expect(calls.list).toEqual(["/w"]);
    expect(view.groups.map((g) => g.label)).toEqual(["Сегодня", "Ранее"]);
    expect(view.groups.flatMap((g) => g.rows.map((r) => r.id))).toEqual(["t1", "t2"]);
    expect(view.loading).toBe(false);
    expect(view.error).toBeNull();
  });

  test("порядок групп today, yesterday, week, older; внутри — порядок сервера", async () => {
    const { store } = makeStore([
      row("w1", "week"),
      row("o1", "older"),
      row("t1", "today"),
      row("y1", "yesterday"),
      row("t2", "today"),
      row("x1", "someday"),
    ]);
    await store.refresh();
    const groups = store.getSnapshot().groups;
    expect(groups.map((g) => [g.label, g.rows.map((r) => r.id)])).toEqual([
      ["Сегодня", ["t1", "t2"]],
      ["Вчера", ["y1"]],
      ["На этой неделе", ["w1"]],
      ["Ранее", ["o1", "x1"]],
    ]);
  });

  test("строка: заголовок, время relative_time, running, исходная запись", async () => {
    const source = row("t1", "today", { running: true, background: true });
    const { store } = makeStore([source]);
    await store.refresh();
    const first = store.getSnapshot().groups[0]?.rows[0];
    expect(first).toEqual({
      id: "t1",
      title: "title t1",
      group: "today",
      time: "t1-время",
      running: true,
      raw: source,
    });
  });

  test("anyRunning — хотя бы одна бегущая сессия", async () => {
    const idle = makeStore([row("a", "today"), row("b", "older")]);
    await idle.store.refresh();
    expect(idle.store.getSnapshot().anyRunning).toBe(false);
    const busy = makeStore([row("a", "today"), row("b", "older", { running: true })]);
    await busy.store.refresh();
    expect(busy.store.getSnapshot().anyRunning).toBe(true);
  });
});

describe("SessionsStore: ошибки, загрузка, подписка", () => {
  test("ServerError — текст readable, прежний список остаётся", async () => {
    const { store, client } = makeStore([row("t1", "today")]);
    await store.refresh();
    client.listSessions = async () => {
      throw new ServerError("HTTP 403: workdir_not_trusted");
    };
    await store.refresh();
    const view = store.getSnapshot();
    expect(view.error).toBe(
      "Папка не отмечена как доверенная. Перезапустите luna в ней и подтвердите доверие.",
    );
    expect(view.groups.map((g) => g.label)).toEqual(["Сегодня"]);
    expect(view.loading).toBe(false);
  });

  test("успешное обновление снимает прежнюю ошибку", async () => {
    const { store, client } = makeStore([row("t1", "today")]);
    const list = client.listSessions;
    client.listSessions = async () => {
      throw new ServerError("cannot reach the Luna server: ConnectError");
    };
    await store.refresh();
    expect(store.getSnapshot().error).toBe("Нет связи с сервером Luna: ConnectError");
    client.listSessions = list;
    await store.refresh();
    expect(store.getSnapshot().error).toBeNull();
  });

  test("loading на время запроса; снимок стабилен без изменений", async () => {
    const { store } = makeStore([row("t1", "today")]);
    const first = store.getSnapshot();
    expect(first.loading).toBe(false);
    expect(store.getSnapshot()).toBe(first);
    const pending = store.refresh();
    expect(store.getSnapshot().loading).toBe(true);
    await pending;
    const done = store.getSnapshot();
    expect(done.loading).toBe(false);
    expect(store.getSnapshot()).toBe(done);
    expect(Object.isFrozen(done)).toBe(true);
  });

  test("уведомления пакетируются по кадру; отписка и dispose их прекращают", async () => {
    const { store, scheduler } = makeStore([row("t1", "today")]);
    let notified = 0;
    const off = store.subscribe(() => {
      notified += 1;
    });
    await store.refresh();
    scheduler.flush();
    expect(notified).toBe(1);
    off();
    await store.refresh();
    scheduler.flush();
    expect(notified).toBe(1);
    store.subscribe(() => {
      notified += 1;
    });
    store.dispose();
    await store.refresh();
    scheduler.flush();
    expect(notified).toBe(1);
  });

  test("ответ устаревшего refresh отбрасывается", async () => {
    const { store, client } = makeStore();
    let release = () => {};
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    let call = 0;
    client.listSessions = async () => {
      call += 1;
      if (call === 1) {
        await slow;
        return [row("old", "today")] as never;
      }
      return [row("new", "today")] as never;
    };
    const first = store.refresh();
    await store.refresh();
    release();
    await first;
    const view = store.getSnapshot();
    expect(view.groups[0]?.rows.map((r) => r.id)).toEqual(["new"]);
    expect(view.loading).toBe(false);
  });
});

describe("SessionsStore: создание и удаление", () => {
  test("create передаёт workdir и настройки, отдаёт id", async () => {
    const { store, calls } = makeStore();
    expect(await store.create({ provider: "p", model: "m" })).toBe("new-id");
    expect(calls.create).toEqual([{ workdir: "/w", options: { provider: "p", model: "m" } }]);
  });

  test("ошибка create — readable в error и исключение вызывающему", async () => {
    const { store, client } = makeStore();
    client.createSession = async () => {
      throw new ServerError("HTTP 400: bad_request");
    };
    await expect(store.create()).rejects.toBeInstanceOf(ServerError);
    expect(store.getSnapshot().error).toBe("Сервер не понял запрос.");
  });

  test("remove удаляет и перечитывает список", async () => {
    const sessions = [row("a", "today"), row("b", "today")];
    const { store, client, calls } = makeStore(sessions);
    await store.refresh();
    client.deleteSession = async (id) => {
      calls.remove.push(id);
      sessions.splice(
        sessions.findIndex((s) => s.id === id),
        1,
      );
    };
    await store.remove("a");
    expect(calls.remove).toEqual(["a"]);
    expect(store.getSnapshot().groups[0]?.rows.map((r) => r.id)).toEqual(["b"]);
  });

  test("отказ remove (сессия идёт) — readable в error, список не тронут", async () => {
    const { store, client } = makeStore([row("a", "today", { running: true })]);
    await store.refresh();
    client.deleteSession = async () => {
      throw new ServerError("HTTP 409: session_busy");
    };
    await store.remove("a");
    const view = store.getSnapshot();
    expect(view.error).toBe("Дождитесь окончания ответа, затем повторите.");
    expect(view.groups[0]?.rows.map((r) => r.id)).toEqual(["a"]);
  });
});

describe("SessionsStore: правки финального ревью", () => {
  test("успешный refresh не снимает ошибку remove, закончившегося после его начала", async () => {
    const { store, client } = makeStore([row("a", "today")]);
    let release = () => {};
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    client.listSessions = async () => {
      await slow;
      return [row("a", "today")] as never;
    };
    client.deleteSession = async () => {
      throw new ServerError("HTTP 409: session_busy");
    };
    const refreshing = store.refresh();
    await store.remove("a");
    expect(store.getSnapshot().error).toBe("Дождитесь окончания ответа, затем повторите.");
    release();
    await refreshing;
    const view = store.getSnapshot();
    expect(view.error).toBe("Дождитесь окончания ответа, затем повторите.");
    expect(view.groups[0]?.rows.map((r) => r.id)).toEqual(["a"]);
  });

  test("то же для create; а refresh, начатый после ошибки, её снимает", async () => {
    const { store, client } = makeStore([row("a", "today")]);
    let release = () => {};
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    const list = client.listSessions;
    client.listSessions = async (workdir) => {
      await slow;
      return list(workdir);
    };
    client.createSession = async () => {
      throw new ServerError("HTTP 400: bad_request");
    };
    const refreshing = store.refresh();
    await expect(store.create()).rejects.toBeInstanceOf(ServerError);
    release();
    await refreshing;
    expect(store.getSnapshot().error).toBe("Сервер не понял запрос.");
    await store.refresh();
    expect(store.getSnapshot().error).toBeNull();
  });

  test("массивы строк и сами строки в снимке заморожены", async () => {
    const { store } = makeStore([row("a", "today")]);
    await store.refresh();
    const group = store.getSnapshot().groups[0];
    expect(Object.isFrozen(group)).toBe(true);
    expect(Object.isFrozen(group?.rows)).toBe(true);
    expect(Object.isFrozen(group?.rows[0])).toBe(true);
  });
});
