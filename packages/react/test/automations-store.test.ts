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

test("прямая ссылка из чата загружает снимок один раз вместе с черновиком", async () => {
  const paths: string[] = [];
  const client = new LunaClient({
    baseUrl: "http://luna.test",
    token: "test",
    fetch: async (url) => {
      const path = new URL(url).pathname;
      paths.push(path);
      if (path === root) return Response.json(data(2));
      if (path === `${root}/a`)
        return Response.json({ definition: data(2).items[0], draft: null, published: null });
      return Response.json({ runs: [] });
    },
  });
  const store = new AutomationsStore({ client, sessionId: "s", initialId: "a" });
  await store.sync();
  expect(paths).toEqual([root, `${root}/a`, `${root}/a/runs`]);
  expect(store.getSnapshot().details?.definition.automationId).toBe("a");
  store.setSession("another");
  expect(store.getSnapshot().selectedId).toBeNull();
  store.dispose();
});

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

/** Таймеры без часов. Можно доставить уже поставленный в очередь повтор после ручного sync. */
function retries() {
  const pauses: { ms: number; signal: AbortSignal; resume: () => void }[] = [];
  const delay: Delay = (ms, signal) =>
    new Promise((resume) => {
      pauses.push({ ms, signal, resume });
      signal.addEventListener("abort", () => resume(), { once: true });
    });
  return { pauses, delay };
}

test.each(["drop", "close"] as const)(
  "обрыв SSE (%s) оставляет только локальный черновик, запрещает команды и inspect до проверки",
  async (end) => {
    const stream = channel(),
      restored = channel();
    const { pauses, delay } = retries();
    let streams = 0;
    const { store, paths } = setup(async (path, { signal }) => {
      if (path === root) return Response.json(data(2));
      if (path === `${root}/a`)
        return Response.json({ definition: data(2).items[0], draft: null, published: null });
      if (path === `${root}/a/runs`) return Response.json({ runs: [] });
      return (++streams === 1 ? stream : restored).response(signal);
    }, delay);
    store.subscribe(() => {});
    try {
      await until(() => streams === 1);
      await store.select("a");
      const pending = Promise.withResolvers<number>();
      const inspection = store.inspect("a", async () => pending.promise);
      stream[end]();
      await until(() => pauses.length === 1);
      pending.resolve(1);
      await expect(inspection).rejects.toThrow("отменён");
      expect(store.getSnapshot()).toMatchObject({
        enabled: false,
        reconnecting: true,
        connectionLost: true,
        selectedId: "a",
        snapshot: null,
        details: null,
        runs: [],
      });
      const count = paths.length;
      await expect(store.inspect("a", (api) => api.details("a"))).rejects.toThrow(ServerError);
      await expect(store.command((api) => api.snapshot())).rejects.toThrow(ServerError);
      expect(paths).toHaveLength(count);
      pauses[0]?.resume();
      await until(() => streams === 2 && store.getSnapshot().enabled);
      expect(store.getSnapshot()).toMatchObject({
        enabled: true,
        reconnecting: false,
        connectionLost: false,
        selectedId: "a",
        snapshot: data(2),
      });
      expect(store.getSnapshot().details?.definition.automationId).toBe("a");
    } finally {
      store.dispose();
    }
  },
);

test.each(["EOF", "reset", 409, 410])(
  "после %p временная недоступность сервера и таймаут GET сохраняют режим проверки",
  async (reason) => {
    const first = channel(),
      restored = channel();
    const { pauses, delay } = retries();
    const failures = [503, 502, 504, 408, 429, "TimeoutError"];
    let reads = 0;
    const { store, paths } = setup(async (path, { signal }) => {
      if (path === root) {
        if (++reads === 1) return Response.json(data(9));
        const failure = failures[reads - 2];
        if (typeof failure === "number")
          return Response.json({ error: "busy" }, { status: failure });
        if (failure) throw new DOMException("offline", failure);
        return Response.json(data(2));
      }
      if (path.endsWith("=2")) return restored.response(signal);
      if (typeof reason === "number") return new Response(null, { status: reason });
      return first.response(signal);
    }, delay);
    const temporary = reason === "EOF";
    const lost: boolean[] = [];
    store.subscribe(() => {
      const view = store.getSnapshot();
      if (view.reconnecting) lost.push(view.connectionLost);
    });
    try {
      await until(() => paths.includes(`${root}/events?after=9`));
      if (reason === "reset") first.send(1, "reset");
      if (temporary) {
        first.close();
        await until(() => pauses.length === 1);
        pauses[0]?.resume();
      }
      for (const [i, failure] of failures.entries()) {
        const index = temporary ? i + 1 : i;
        await until(() => pauses.length === index + 1);
        expect(reads).toBe(i + 2);
        expect(store.getSnapshot(), String(failure)).toMatchObject({
          enabled: false,
          reconnecting: true,
          connectionLost: temporary,
          snapshot: null,
        });
        pauses[index]?.resume();
      }
      await until(() => paths.includes(`${root}/events?after=2`) && store.getSnapshot().enabled);
      expect(lost.every((value) => value === temporary)).toBe(true);
      expect(store.getSnapshot()).toMatchObject({ enabled: true, connectionLost: false });
    } finally {
      store.dispose();
    }
  },
);

test("отписка при reset останавливает проверку до нового GET", async () => {
  const first = channel();
  const { store, paths } = setup(async (path, { signal }) =>
    path === root ? Response.json(data(1)) : first.response(signal),
  );
  let stopped = false;
  const unsubscribe = store.subscribe(() => {
    if (store.getSnapshot().reconnecting) {
      unsubscribe();
      stopped = true;
    }
  });
  try {
    await until(() => paths.includes(`${root}/events?after=1`));
    first.send(2, "reset");
    await until(() => stopped);
    expect(paths).toEqual([root, `${root}/events?after=1`]);
    expect(store.getSnapshot()).toMatchObject({ loading: false, snapshot: null });
  } finally {
    store.dispose();
  }
});

test.each(["вручную", "по таймеру"])(
  "восстановление %s и одновременный sync делят один GET и одну новую подписку",
  async (start) => {
    const first = channel(),
      restored = channel();
    const { pauses, delay } = retries();
    const next = Promise.withResolvers<void>();
    let reads = 0;
    const { store, paths } = setup(async (path, { signal }) => {
      if (path === root) {
        if (++reads === 1) return Response.json(data(1));
        await next.promise;
        return Response.json(data(4));
      }
      return (path.endsWith("=1") ? first : restored).response(signal);
    }, delay);
    store.subscribe(() => {});
    try {
      await until(() => paths.includes(`${root}/events?after=1`));
      first.drop();
      await until(() => pauses.length === 1);
      if (start === "по таймеру") {
        pauses[0]?.resume();
        await until(() => reads === 2);
      }
      const manual = store.sync();
      pauses[0]?.resume();
      next.resolve();
      await manual;
      expect(reads).toBe(2);
      await until(() => paths.includes(`${root}/events?after=4`) && store.getSnapshot().enabled);
      expect(paths).toEqual([root, `${root}/events?after=1`, root, `${root}/events?after=4`]);
      expect(pauses).toHaveLength(1);
      expect(store.getSnapshot().connectionLost).toBe(false);
    } finally {
      store.dispose();
    }
  },
);

test("успешные снимки при недоступном SSE не прерывают состояние обрыва до открытия потока", async () => {
  const first = channel(),
    restored = channel();
  const { pauses, delay } = retries();
  let reads = 0;
  const { store, paths } = setup(async (path, { signal }) => {
    if (path === root) return Response.json(data(++reads));
    if (reads === 1) return first.response(signal);
    if (reads <= 3) return new Response(null, { status: 503 });
    return restored.response(signal);
  }, delay);
  const enabled: boolean[] = [];
  const lost: boolean[] = [];
  store.subscribe(() => {
    const view = store.getSnapshot();
    if (lost.length || view.connectionLost) {
      lost.push(view.connectionLost);
      enabled.push(view.enabled);
    }
  });
  try {
    await until(() => paths.includes(`${root}/events?after=1`));
    first.close();
    for (let i = 0; i < 3; i++) {
      await until(() => pauses.length === i + 1);
      expect(store.getSnapshot().snapshot).toBeNull();
      pauses[i]?.resume();
    }
    await until(() => store.getSnapshot().snapshot?.seq === 4);
    expect(lost.slice(0, -1)).not.toContain(false);
    expect(enabled.slice(0, -1)).not.toContain(true);
    expect(store.getSnapshot()).toMatchObject({ enabled: true, connectionLost: false });
    expect(pauses.map((p) => p.ms)).toEqual([1000, 2000, 5000]);
  } finally {
    store.dispose();
  }
});

test("ручной повтор заменяет зависший SSE, запоздалый onOpen не публикует его снимок", async () => {
  const { pauses, delay } = retries();
  let reads = 0;
  const api = new LunaClient({
    baseUrl: "http://luna.test",
    token: "test",
    fetch: async () => Response.json(data(++reads)),
  }).automations("s");
  const opens: { open: () => void; signal: AbortSignal }[] = [];
  api.events = async function* (cursor, signal, onOpen?: () => void) {
    if (cursor === 1) {
      onOpen?.();
      return;
    }
    if (!signal || !onOpen) return;
    opens.push({ open: onOpen, signal });
    await new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => resolve(), { once: true }),
    );
  };
  const store = new AutomationsStore({ client: { automations: () => api }, sessionId: "s", delay });
  store.subscribe(() => {});
  try {
    await until(() => pauses.length === 1);
    pauses[0]?.resume();
    await until(() => opens.length === 1);
    expect(store.getSnapshot()).toMatchObject({
      enabled: false,
      connectionLost: true,
      reconnecting: true,
      loading: false,
      snapshot: null,
    });
    await expect(store.inspect(null, (client) => client.snapshot())).rejects.toThrow();
    await expect(store.command((client) => client.snapshot())).rejects.toThrow();
    await store.sync();
    expect(opens).toHaveLength(2);
    expect(opens[0]?.signal.aborted).toBe(true);
    opens[0]?.open();
    expect(store.getSnapshot()).toMatchObject({ connectionLost: true, snapshot: null });
    opens[1]?.open();
    expect(store.getSnapshot()).toMatchObject({
      enabled: true,
      connectionLost: false,
      snapshot: data(3),
    });
    expect(reads).toBe(3);
    expect(pauses).toHaveLength(1);
  } finally {
    store.dispose();
  }
});

test("успешные GET между пустыми SSE не обнуляют паузы до первого события", async () => {
  const live = channel();
  const { pauses, delay } = retries();
  let streams = 0,
    reads = 0;
  const { store } = setup(async (path, { signal }) => {
    if (path === root) return Response.json(data(++reads));
    return ++streams === 5 ? live.response(signal) : new Response("");
  }, delay);
  store.subscribe(() => {});
  try {
    for (let i = 0; i < 4; i++) {
      await until(() => pauses.length === i + 1);
      expect(store.getSnapshot().connectionLost).toBe(true);
      pauses[i]?.resume();
    }
    await until(() => streams === 5);
    expect(reads).toBe(5);
    live.send(6);
    await until(() => store.getSnapshot().snapshot?.seq === 6);
    live.close();
    await until(() => pauses.length === 5);
    pauses[4]?.resume();
    await until(() => pauses.length === 6);
    expect(pauses.map((p) => p.ms)).toEqual([1000, 2000, 5000, 5000, 1000, 2000]);
  } finally {
    store.dispose();
  }
});

test("после EOF и потери ответа POST повторяется только GET, а 410 запрещает показ черновика", async () => {
  const first = channel(),
    restored = channel();
  const { pauses, delay } = retries();
  const post = Promise.withResolvers<Response>();
  let reads = 0,
    writes = 0;
  const { store, paths } = setup(async (path, { signal, method }) => {
    if (method === "POST") {
      writes++;
      return post.promise;
    }
    if (path !== root) return (path.endsWith("=1") ? first : restored).response(signal);
    if (++reads === 2) return new Response(null, { status: 410 });
    if (reads === 3) throw new Error("offline");
    return Response.json(data(reads));
  }, delay);
  store.subscribe(() => {});
  try {
    await until(() => paths.includes(`${root}/events?after=1`));
    const command = store.command((api, signal) =>
      api.action("a", { action: "run", expectedRevision: 1, requestId: "r" }, signal),
    );
    first.close();
    await until(() => pauses.length === 1);
    post.reject(new Error("offline"));
    await expect(command).rejects.toThrow(ServerError);
    expect(store.getSnapshot().connectionLost).toBe(true);
    for (let i = 0; i < 2; i++) {
      pauses[i]?.resume();
      await until(() => pauses.length === i + 2);
      expect(store.getSnapshot()).toMatchObject({
        connectionLost: false,
        reconnecting: true,
        snapshot: null,
      });
    }
    pauses[2]?.resume();
    await until(() => paths.includes(`${root}/events?after=4`));
    expect(writes).toBe(1);
  } finally {
    store.dispose();
  }
});

test.each([
  ["первое сохранение", null, true, "EOF", true],
  ["обычный выбор", null, false, "EOF", false],
  ["другой сценарий", "a", true, "EOF", false],
  ["первое сохранение после reset", null, true, "reset", false],
] as const)("select при обрыве — %s", async (_, initial, adoptCreated, reason, expected) => {
  const first = channel();
  const { pauses, delay } = retries();
  let offline = false;
  const { store, paths } = setup(async (path, { signal }) => {
    if (offline) return new Response(null, { status: 503 });
    if (path === root) return Response.json(data(1));
    if (path === `${root}/a`)
      return Response.json({ definition: data(1).items[0], draft: null, published: null });
    if (path.endsWith("/runs")) return Response.json({ runs: [] });
    return first.response(signal);
  }, delay);
  store.subscribe(() => {});
  try {
    await until(() => paths.includes(`${root}/events?after=1`));
    if (initial) await store.select(initial);
    offline = true;
    if (reason === "EOF") first.close();
    else first.send(0, "reset");
    await until(() => pauses.length === 1);
    expect(store.getSnapshot().connectionLost).toBe(reason === "EOF");
    const count = paths.length;
    const selected = store.select("new", { adoptCreated });
    expect(store.getSnapshot().connectionLost).toBe(expected);
    await selected;
    if (adoptCreated && initial === null) expect(paths.length).toBe(count);
    expect(store.getSnapshot()).toMatchObject({
      selectedId: "new",
      enabled: false,
      snapshot: null,
      connectionLost: expected,
    });
  } finally {
    store.dispose();
  }
});

test("смена области во время паузы сбрасывает обрыв и отменяет повтор старого сеанса", async () => {
  const first = channel(),
    second = channel();
  const { pauses, delay } = retries();
  const { store, paths } = setup(async (path, { signal }) => {
    if (path === root) return Response.json(data(1));
    if (path === "/sessions/s2/automations") return Response.json(data(2, "s2"));
    return (path.endsWith("=1") ? first : second).response(signal);
  }, delay);
  expect(store.getSnapshot().connectionLost).toBe(false);
  store.subscribe(() => {});
  try {
    await until(() => paths.includes(`${root}/events?after=1`));
    first.drop();
    await until(() => pauses.length === 1);
    store.setSession("s2");
    expect(pauses[0]?.signal.aborted).toBe(true);
    expect(store.getSnapshot()).toMatchObject({
      sessionId: "s2",
      enabled: false,
      reconnecting: false,
      connectionLost: false,
      snapshot: null,
    });
    await until(() => paths.includes("/sessions/s2/automations/events?after=2"));
    expect(paths).toHaveLength(4);
  } finally {
    store.dispose();
  }
});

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

test.each([
  ["state", "завис"],
  ["state", "таймаут"],
  ["ручной sync", "таймаут"],
  ["команда", "таймаут"],
])(
  "reset имеет приоритет при сбое GET (%s, %s), даже при 503 на проверке",
  async (source, outcome) => {
    const first = channel(),
      restored = channel();
    const slow = Promise.withResolvers<Response>();
    const { pauses, delay } = retries();
    const signals: AbortSignal[] = [];
    const { store, paths } = setup(async (path, { signal, method }) => {
      if (method === "POST") return Response.json({ ok: true });
      if (path !== root) return (path.endsWith("=9") ? first : restored).response(signal);
      if (signal) signals.push(signal);
      if (signals.length === 1) return Response.json(data(9));
      if (signals.length === 2) return slow.promise;
      if (signals.length === 3) return new Response(null, { status: 503 });
      return Response.json(data(1));
    }, delay);
    const exposed: boolean[] = [];
    store.subscribe(() => exposed.push(store.getSnapshot().connectionLost));
    try {
      await until(() => paths.includes(`${root}/events?after=9`));
      let operation: Promise<unknown> | undefined;
      if (source === "state") first.send(10);
      else if (source === "ручной sync") operation = store.sync();
      else
        operation = store.command((api, signal) =>
          api.action("a", { action: "pause", requestId: "p", expectedRevision: 9 }, signal),
        );
      await until(() => signals.length === 2);
      // При ручном обновлении и после команды reset приходит без предшествующего state.
      if (source === "state") first.send(11);
      if (outcome === "таймаут") slow.reject(new DOMException("timeout", "TimeoutError"));
      first.send(0, "reset");
      await operation;
      await until(() => pauses.length === 1);
      expect(exposed).not.toContain(true);
      expect(signals).toHaveLength(3);
      if (outcome === "завис") expect(signals[1]?.aborted).toBe(true);
      expect(first.cancelled()).toBe(true);
      expect(store.getSnapshot()).toMatchObject({
        enabled: false,
        reconnecting: true,
        connectionLost: false,
        snapshot: null,
      });
      slow.resolve(new Response(null, { status: 503 }));
      pauses[0]?.resume();
      await until(() => store.getSnapshot().snapshot?.seq === 1);
      expect(exposed).not.toContain(true);
      expect(signals).toHaveLength(4);
      expect(paths.filter((path) => path.endsWith("/actions"))).toHaveLength(
        source === "команда" ? 1 : 0,
      );
    } finally {
      slow.resolve(Response.json(data(11)));
      store.dispose();
    }
  },
);

test("503 на GET от state без reset допускает черновик и один повтор", async () => {
  const first = channel(),
    restored = channel();
  const waiting = Promise.withResolvers<number>();
  const { pauses, delay } = retries();
  let reads = 0;
  const { store, paths } = setup(
    async (path, { signal }) => {
      if (path !== root) return (path.endsWith("=1") ? first : restored).response(signal);
      if (++reads === 2) return new Response(null, { status: 503 });
      return Response.json(data(reads));
    },
    (ms, signal) => {
      waiting.resolve(ms);
      return delay(ms, signal);
    },
  );
  store.subscribe(() => {});
  try {
    await until(() => paths.includes(`${root}/events?after=1`));
    first.send(2);
    expect(await waiting.promise).toBe(1000);
    expect(store.getSnapshot()).toMatchObject({
      connectionLost: true,
      reconnecting: true,
      enabled: false,
      snapshot: null,
    });
    pauses[0]?.resume();
    await until(() => store.getSnapshot().snapshot?.seq === 3);
    expect(pauses).toHaveLength(1);
    expect(reads).toBe(3);
  } finally {
    store.dispose();
  }
});

test("во время GET изменения SSE объединяются до максимального seq без параллельных чтений", async () => {
  const stream = channel();
  const slow = Promise.withResolvers<Response>();
  let reads = 0;
  const { store, paths } = setup(async (path, { signal }) => {
    if (path !== root) return stream.response(signal);
    if (++reads === 1) return Response.json(data(1));
    if (reads === 2) return slow.promise;
    return Response.json(data(8));
  });
  store.subscribe(() => {});
  try {
    await until(() => paths.includes(`${root}/events?after=1`));
    const manual = store.sync();
    for (const seq of [2, 3, 4, 6, 8]) stream.send(seq);
    for (let i = 0; i < 100; i++) await Promise.resolve();
    expect(reads).toBe(2);
    slow.resolve(Response.json(data(4)));
    await manual;
    await until(() => store.getSnapshot().snapshot?.seq === 8);
    expect(reads).toBe(3);
    expect(stream.cancelled()).toBe(false);
  } finally {
    slow.resolve(Response.json(data(8)));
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
    await until(() => paths.includes(`${root}/events?after=3`) && store.getSnapshot().enabled);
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
    await until(() => streams === 2 && store.getSnapshot().enabled);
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
    await until(
      () => paths.filter((p) => p === root).length >= 4 && !store.getSnapshot().reconnecting,
    );
    expect(store.getSnapshot()).toMatchObject({
      snapshot: null,
      details: null,
      runs: [],
      selectedId: null,
      enabled: false,
      reconnecting: false,
      connectionLost: false,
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

test.each([404, 409, 410])(
  "inspect с ответом %i обновляет карточку без повторного монтажа и POST",
  async (status) => {
    const stream = channel();
    let reads = 0;
    const { store, paths } = setup(async (path, { signal }) => {
      if (path === root) return Response.json(data(++reads));
      if (path.includes("/events")) return stream.response(signal);
      if (path === `${root}/a`)
        return Response.json({ definition: data(reads).items[0], draft: null, published: null });
      if (path.endsWith("/runs")) return Response.json({ runs: [] });
      return new Response(null, { status });
    });
    let mounts = 0,
      mounted = false;
    store.subscribe(() => {
      const { enabled, details } = store.getSnapshot();
      const visible = enabled && !!details;
      if (visible && !mounted) mounts++;
      mounted = visible;
    });
    try {
      await until(() => paths.includes(`${root}/events?after=1`));
      await store.select("a");
      await expect(
        store.inspect("a", async (api) =>
          status === 404 ? api.inspect("a", "missing") : api.intake("a", "hook", 1, "status"),
        ),
      ).rejects.toMatchObject({ status });
      expect(mounts).toBe(1);
      expect(store.getSnapshot().details?.definition.revision).toBe(3);
      expect(stream.cancelled()).toBe(false);
      expect(paths.filter((p) => p.includes("/events"))).toHaveLength(1);
      expect(paths.filter((p) => p.includes("/intake/"))).toHaveLength(status === 404 ? 0 : 1);
    } finally {
      store.dispose();
    }
  },
);

test.each([409, 410])(
  "конфликт команды %i не снимает подписку и не прячет редактор",
  async (status) => {
    const stream = channel();
    let reads = 0;
    const { store, paths } = setup(async (path, { method, signal }) => {
      if (path === root) return Response.json(data(++reads));
      if (method === "POST") return new Response(null, { status });
      return stream.response(signal);
    });
    const states: boolean[] = [];
    store.subscribe(() => {
      if (reads > 1 || store.getSnapshot().reconnecting) states.push(store.getSnapshot().enabled);
    });
    try {
      await until(() => paths.includes(`${root}/events?after=1`));
      await expect(
        store.command((api) =>
          api.action("a", { action: "pause", requestId: "p", expectedRevision: 1 }),
        ),
      ).rejects.toMatchObject({ status });
      expect(states).not.toContain(false);
      expect(stream.cancelled()).toBe(false);
      expect(store.getSnapshot().snapshot?.seq).toBe(2);
      expect(paths.filter((p) => p.includes("/actions"))).toHaveLength(1);
    } finally {
      store.dispose();
    }
  },
);

test("сетевой сбой GET после предметного конфликта команды допускает локальный черновик", async () => {
  let reads = 0;
  const { store } = setup(async (_path, { method }) => {
    if (method === "POST") return Response.json({ error: "changed" }, { status: 409 });
    if (++reads === 2) throw new Error("offline");
    return Response.json(data(reads));
  });
  try {
    await store.sync();
    await expect(
      store.command((api) =>
        api.action("a", { action: "pause", requestId: "p", expectedRevision: 1 }),
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(store.getSnapshot()).toMatchObject({
      enabled: false,
      reconnecting: true,
      connectionLost: true,
      snapshot: null,
    });
    await store.sync();
    expect(store.getSnapshot().snapshot).toEqual(data(3));
  } finally {
    store.dispose();
  }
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

test.each([401, 403, 404])(
  "отзыв прав по SSE (%i) отменяет незавершённую команду и не оставляет данные чата",
  async (status) => {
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
      access.resolve(Response.json({ error: "forbidden", detail: "private" }, { status }));
      await expect(command).rejects.toThrow("отменён");
      expect(store.getSnapshot()).toMatchObject({
        enabled: false,
        reconnecting: false,
        connectionLost: false,
        snapshot: null,
        details: null,
        runs: [],
      });
      expect(JSON.stringify(store.getSnapshot())).not.toContain("private");
    } finally {
      unsubscribe();
    }
  },
);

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
    await until(() => paths.includes(`${root}/events?after=15`) && store.getSnapshot().enabled);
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
