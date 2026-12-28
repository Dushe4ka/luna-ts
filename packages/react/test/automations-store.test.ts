import { expect, test } from "bun:test";
import { type FetchLike, LunaClient, ServerError } from "@luna/client";
import { AutomationsStore, type Delay, RECONNECT_DELAYS_MS } from "../src/index.ts";

function data(seq: number, sessionId = "s") {
  return {
    seq,
    items: [
      {
        sessionId,
        automationId: "a",
        title: `Пример ${seq}`,
        revision: seq,
        state: "active" as const,
        currentVersion: 1,
        draftId: null,
        createdAt: 1,
        updatedAt: seq,
      },
    ],
  };
}

async function until(done: () => boolean) {
  for (let i = 0; i < 300 && !done(); i++) await Promise.resolve();
  expect(done()).toBe(true);
}

const root = "/sessions/s/automations";
function setup(fetch: FetchLike, delay?: Delay) {
  const paths: string[] = [];
  const client = new LunaClient({
    baseUrl: "http://luna.test",
    token: "test",
    fetch: (url, init) => {
      const path = new URL(url).pathname + new URL(url).search;
      paths.push(path);
      return fetch(path, init);
    },
  });
  return {
    paths,
    store: new AutomationsStore({ client, sessionId: "s", ...(delay ? { delay } : {}) }),
  };
}

/** Поток управляется тестом. Разрыв, EOF и отмена — три разных исхода. */
function channel() {
  let controller: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response(signal?: AbortSignal | null) {
      signal?.addEventListener(
        "abort",
        () => {
          cancelled = true;
          controller.close();
        },
        { once: true },
      );
      return new Response(body);
    },
    send(seq: number, kind = "state") {
      controller.enqueue(
        new TextEncoder().encode(
          `event: automation\ndata: ${JSON.stringify({ seq, kind, automationId: "a" })}\n\n`,
        ),
      );
    },
    close: () => controller.close(),
    drop: () => controller.error(new Error("private")),
    cancelled: () => cancelled,
  };
}

test("двое подписчиков используют одну SSE, снимок меняется атомарно, дубли и уже покрытые события пропускаются", async () => {
  const stream = channel();
  const next = Promise.withResolvers<Response>();
  let reads = 0;
  const { store, paths } = setup(async (path, { signal }) => {
    if (path === root) return ++reads === 1 ? Response.json(data(1)) : next.promise;
    return stream.response(signal);
  });
  const seen: number[] = [];
  const first = store.subscribe(() => {
    const s = store.getSnapshot().snapshot;
    if (s && seen.at(-1) !== s.seq) seen.push(s.seq);
  });
  const second = store.subscribe(() => {});
  try {
    await until(() => paths.includes(`${root}/events?after=1`));
    const original = store.getSnapshot();
    expect(store.getSnapshot()).toBe(original);
    stream.send(3);
    stream.send(3);
    stream.send(4);
    await until(() => reads === 2);
    expect(store.getSnapshot().snapshot).toEqual(data(1));
    next.resolve(Response.json(data(6)));
    await until(() => store.getSnapshot().snapshot?.seq === 6);
    await store.sync(5);
    expect(store.getSnapshot().snapshot).toEqual(data(6));
    expect(seen).toEqual([1, 6]);
    first();
    expect(stream.cancelled()).toBe(false);
    expect(paths.filter((p) => p.includes("/events"))).toEqual([`${root}/events?after=1`]);
    expect(reads).toBe(2);
    second();
    expect(store.getSnapshot().snapshot).toBeNull();
    expect(stream.cancelled()).toBe(true);
  } finally {
    store.dispose();
  }
});

test("reset с меньшим номером закрывает прежний поток и использует номер нового снимка", async () => {
  const first = channel(),
    second = channel();
  let reads = 0;
  const { store, paths } = setup(async (path, { signal }) => {
    if (path === root) return Response.json(data(++reads === 1 ? 90 : 3));
    return path.endsWith("=90") ? first.response(signal) : second.response(signal);
  });
  store.subscribe(() => {});
  try {
    await until(() => paths.includes(`${root}/events?after=90`));
    first.send(2, "reset");
    await until(() => paths.includes(`${root}/events?after=3`));
    expect(first.cancelled()).toBe(true);
    expect(store.getSnapshot().snapshot).toEqual(data(3));
  } finally {
    store.dispose();
  }
});

test("обрыв и EOF перепроверяют доступ, отзыв очищает детали, историю и снимок без новых попыток", async () => {
  const first = channel(),
    second = channel();
  const pauses: number[] = [];
  let streams = 0,
    denied = false;
  const { store, paths } = setup(
    async (path, { signal }) => {
      if (denied) return Response.json({ error: "not_found", detail: "private" }, { status: 404 });
      if (path === root) return Response.json(data(2));
      if (path === `${root}/a`)
        return Response.json({ definition: data(2).items[0], draft: null, published: null });
      if (path === `${root}/a/runs`)
        return Response.json({
          runs: [
            {
              runId: "r",
              automationId: "a",
              version: 1,
              status: "done",
              startedAt: 1,
              finishedAt: 2,
            },
          ],
        });
      return (++streams === 1 ? first : second).response(signal);
    },
    async (ms) => {
      pauses.push(ms);
    },
  );
  store.subscribe(() => {});
  try {
    await until(() => streams === 1);
    first.drop();
    await until(() => streams === 2);
    expect(paths.filter((p) => p.includes("/events"))).toEqual([
      `${root}/events?after=2`,
      `${root}/events?after=2`,
    ]);
    expect(pauses).toEqual(RECONNECT_DELAYS_MS.slice(0, 1));
    await store.select("a");
    expect(store.getSnapshot().details?.definition.automationId).toBe("a");
    expect(store.getSnapshot().runs[0]?.runId).toBe("r");
    denied = true;
    second.close();
    await until(() => paths.filter((p) => p === root).length >= 4 && !store.getSnapshot().loading);
    expect(store.getSnapshot()).toMatchObject({
      snapshot: null,
      details: null,
      runs: [],
      selectedId: null,
      enabled: false,
    });
    expect(JSON.stringify(store.getSnapshot())).not.toContain("private");
    expect(streams).toBe(2);
  } finally {
    store.dispose();
  }
});

test("смена сессии прерывает запросы, поздний снимок и команда из прошлого чата отбрасываются", async () => {
  const slow = Promise.withResolvers<Response>(),
    post = Promise.withResolvers<Response>();
  const signals: AbortSignal[] = [];
  let reads = 0;
  const { store } = setup(async (path, { signal, method }) => {
    if (path === root && ++reads === 1) return Response.json(data(1));
    if (signal) signals.push(signal);
    if (method === "POST") return post.promise;
    if (path === root) return slow.promise;
    return Response.json(data(7, "s2"));
  });
  await store.sync();
  const write = store.command((api, signal) =>
    api.action("a", { action: "pause", requestId: "p", expectedRevision: 1 }, signal),
  );
  const stale = store.sync();
  await until(() => signals.length === 2);
  store.setSession("s2");
  expect(signals.every((s) => s.aborted)).toBe(true);
  expect(store.getSnapshot().snapshot).toBeNull();
  await store.sync();
  post.resolve(Response.json({ ok: true }));
  slow.resolve(Response.json(data(12)));
  await stale;
  await expect(write).rejects.toThrow(ServerError);
  expect(store.getSnapshot().snapshot).toEqual(data(7, "s2"));
  store.dispose();
});

test("конфликт перечитывает состояние, не применяет подтверждение к новой ревизии", async () => {
  let revision = 1,
    writes = 0;
  const { store } = setup(async (_path, { method }) => {
    if (method === "GET") return Response.json(data(revision));
    writes++;
    revision = 4;
    return Response.json({ error: "changed", detail: "private" }, { status: 409 });
  });
  await store.sync();
  const operation = store.command((api, signal) =>
    api.publish(
      "d",
      {
        automationId: "a",
        expectedRevision: 1,
        expectedDraftRevision: 1,
        baseVersion: 1,
        confirmed: true,
        requestId: "p",
      },
      signal,
    ),
  );
  await expect(operation).rejects.toMatchObject({ status: 409, code: "changed" });
  expect(store.getSnapshot().snapshot).toEqual(data(4));
  expect(store.getSnapshot().error).toContain("изменились");
  expect(writes).toBe(1);
  store.dispose();
});

test("выключенный флаг хоста и старый сервер не открывают SSE и не разрешают команду", async () => {
  for (const flags of [{}, { automationsV1: false }]) {
    const paths: string[] = [];
    const client = new LunaClient({
      baseUrl: "http://luna.test",
      token: "test",
      fetch: async (url) => {
        paths.push(new URL(url).pathname);
        return new Response("Not Found", { status: 404 });
      },
    });
    const store = new AutomationsStore({ client, sessionId: "s", ...flags });
    await store.sync();
    expect(store.getSnapshot().enabled).toBe(false);
    await expect(
      store.command((api, signal) =>
        api.action("a", { action: "resume", requestId: "r", expectedRevision: 1 }, signal),
      ),
    ).rejects.toThrow(ServerError);
    expect(paths).toEqual(flags.automationsV1 === false ? [] : [root]);
    store.dispose();
  }
});

test("явный флаг тестового хоста требует успешного GET, без подписки SSE не открывается", async () => {
  const paths: string[] = [];
  const client = new LunaClient({
    baseUrl: "http://luna.test",
    token: "test",
    fetch: async (url) => {
      const path = new URL(url).pathname;
      paths.push(path);
      return path === root ? Response.json(data(5)) : new Response("private", { status: 404 });
    },
  });
  const store = new AutomationsStore({ client, sessionId: "s", automationsV1: true });
  await store.sync();
  expect(store.getSnapshot().enabled).toBe(true);
  expect(store.getSnapshot().snapshot).toEqual(data(5));
  store.setSession("other");
  await store.sync();
  expect(store.getSnapshot().enabled).toBe(false);
  expect(paths).toEqual([root, "/sessions/other/automations"]);
  store.dispose();
});

test("при отставшем чтении после события снимок с меньшим seq не заменяет уже показанный", async () => {
  let current = 8;
  const { store } = setup(async () => Response.json(data(current)));
  await store.sync();
  current = 7;
  const first = store.getSnapshot().snapshot;
  await store.sync(9);
  expect(store.getSnapshot().snapshot).toBe(first);
  expect(store.getSnapshot().error).toBeTruthy();
  current = 10;
  await store.sync(9);
  expect(store.getSnapshot().snapshot).toEqual(data(10));
  expect(store.getSnapshot().error).toBeNull();
  store.dispose();
});

test("ошибка команды и покрытое снимком событие не разрывают живой поток", async () => {
  const stream = channel();
  let reads = 0;
  const { store, paths } = setup(async (path, { signal, method }) => {
    if (method === "POST") return Response.json({ error: "invalid_graph" }, { status: 422 });
    if (path === root) return Response.json(data([1, 5, 6][reads++] ?? 7));
    return stream.response(signal);
  });
  store.subscribe(() => {});
  try {
    await until(() => paths.includes(`${root}/events?after=1`));
    await store.sync();
    await expect(
      store.command((api, signal) =>
        api.action("a", { action: "run", requestId: "k", expectedRevision: 5 }, signal),
      ),
    ).rejects.toMatchObject({ status: 422 });
    stream.send(3);
    stream.send(5);
    stream.send(6);
    await until(() => store.getSnapshot().snapshot?.seq === 6);
    expect(stream.cancelled()).toBe(false);
    expect(reads).toBe(3);
  } finally {
    store.dispose();
  }
});

test("обновление после команды может опередить незавершённое чтение SSE без потери подписки", async () => {
  const stream = channel();
  const next = Promise.withResolvers<Response>();
  let reads = 0;
  const { store, paths } = setup(async (path, { signal, method }) => {
    if (method === "POST") return Response.json({ ok: true });
    if (path !== root) return stream.response(signal);
    if (++reads === 1) return Response.json(data(1));
    if (reads === 2)
      return new Promise<Response>((_, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    return next.promise;
  });
  store.subscribe(() => {});
  try {
    await until(() => paths.includes(`${root}/events?after=1`));
    stream.send(2);
    await until(() => reads === 2);
    const command = store.command((api, signal) =>
      api.action("a", { action: "pause", expectedRevision: 2, requestId: "p" }, signal),
    );
    await until(() => reads === 3);
    // Транспорт уже прервал запрос от события. Ответ на новый GET придёт позже.
    for (let i = 0; i < 50; i++) await Promise.resolve();
    next.resolve(Response.json(data(3)));
    await command;
    expect(store.getSnapshot().snapshot?.seq).toBe(3);
    expect(stream.cancelled()).toBe(false);
  } finally {
    store.dispose();
  }
});

test("отзыв прав по SSE отменяет незавершённую команду и не оставляет данные чата", async () => {
  const access = Promise.withResolvers<Response>();
  const write = Promise.withResolvers<Response>();
  const { store, paths } = setup(async (path, { method, signal }) => {
    if (path === root) return Response.json(data(3));
    if (method === "POST") {
      signal?.addEventListener("abort", () => write.reject(new Error("private")), { once: true });
      return write.promise;
    }
    return access.promise;
  });
  const unsubscribe = store.subscribe(() => {});
  try {
    await until(() => paths.includes(`${root}/events?after=3`));
    const command = store.command((api, signal) =>
      api.action("a", { action: "run", expectedRevision: 3, requestId: "r" }, signal),
    );
    access.resolve(Response.json({ error: "forbidden", detail: "private" }, { status: 403 }));
    await expect(command).rejects.toThrow("отменён");
    expect(store.getSnapshot()).toMatchObject({
      enabled: false,
      snapshot: null,
      details: null,
      runs: [],
    });
    expect(JSON.stringify(store.getSnapshot())).not.toContain("private");
  } finally {
    unsubscribe();
  }
});

test("истёкший курсор обновляется через GET, отписка прерывает ожидание переподключения", async () => {
  const stream = channel();
  let current = 8;
  const wait = Promise.withResolvers<AbortSignal>();
  const { store, paths } = setup(
    async (path, { signal }) => {
      if (path === root) return Response.json(data(current));
      if (path.endsWith("=8")) {
        current = 15;
        return Response.json({ error: "cursor_expired" }, { status: 410 });
      }
      return stream.response(signal);
    },
    (_ms, signal) =>
      new Promise<void>((resolve) => {
        wait.resolve(signal);
        signal.addEventListener("abort", () => resolve(), { once: true });
      }),
  );
  const unsubscribe = store.subscribe(() => {});
  try {
    await until(() => paths.includes(`${root}/events?after=15`));
    expect(store.getSnapshot().snapshot?.seq).toBe(15);
    stream.drop();
    const signal = await wait.promise;
    unsubscribe();
    expect(signal.aborted).toBe(true);
    expect(paths.filter((p) => p.includes("/events"))).toHaveLength(2);
  } finally {
    store.dispose();
  }
});

test("новый сервер отдаёт снимок и seq при обычном /health без флага. Старый сервер даёт 404", async () => {
  const paths: string[] = [];
  const client = new LunaClient({
    baseUrl: "http://luna.test",
    token: "test",
    fetch: async (url) => {
      const path = new URL(url).pathname;
      paths.push(path);
      if (path === "/health") return Response.json({ ok: true, protocol: 1, version: "1.0" });
      if (path === root) return Response.json(data(5));
      return new Response("Not Found", { status: 404 });
    },
  });
  const store = new AutomationsStore({ client, sessionId: "s" });
  await store.sync();
  expect(store.getSnapshot().snapshot).toEqual(data(5));
  expect(paths.filter((p) => p === root)).toHaveLength(1);
  store.setSession("old");
  await store.sync();
  expect(store.getSnapshot()).toMatchObject({ enabled: false, snapshot: null });
  store.dispose();
});

test("чтение истории не обновляет снимок и отменяется при смене сценария", async () => {
  const { store, paths } = setup(async (path) => {
    if (path === root) return Response.json(data(1));
    if (path.endsWith("/runs")) return Response.json({ runs: [] });
    return Response.json({ definition: data(1).items[0], draft: null, published: null });
  });
  await store.select("a");
  const gate = Promise.withResolvers<number>();
  const reads = paths.length;
  const result = store.inspect("a", async () => gate.promise);
  expect(await store.inspect("a", async () => 7)).toBe(7);
  expect(paths.length).toBe(reads);
  await store.select(null);
  gate.resolve(8);
  await expect(result).rejects.toThrow();
  store.dispose();
});

test("inspect отклоняет чужой выбор и скрывает снимок при подтверждённом отзыве", async () => {
  const { store } = setup(async () => Response.json(data(1)));
  await store.sync();
  let reads = 0;
  await expect(store.inspect("other", async () => ++reads)).rejects.toThrow();
  expect(reads).toBe(0);
  await expect(
    store.inspect(null, async () => {
      throw new ServerError("forbidden", { status: 403 });
    }),
  ).rejects.toThrow();
  expect(store.getSnapshot()).toMatchObject({
    enabled: false,
    reconnecting: false,
    snapshot: null,
    details: null,
  });
  store.dispose();
});
