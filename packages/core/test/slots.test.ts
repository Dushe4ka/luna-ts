import { describe, expect, test } from "bun:test";
import { FakeProvider, limited, SlotGate } from "../src/index.ts";

const request = (signal = new AbortController().signal) => ({
  model: "fake",
  system: "",
  cache: false,
  messages: [],
  tools: [],
  signal,
});

const drain = async (p: ReturnType<typeof limited>) => {
  for await (const _ of p.stream(request())) {
    /* ничего */
  }
};

describe("SlotGate", () => {
  test("не больше size одновременно, остальные ждут по очереди", async () => {
    const gate = new SlotGate(1);
    const a = await gate.acquire();
    let waited = false;
    const b = gate.acquire(undefined, () => {
      waited = true;
    });
    expect(gate.waiting).toBe(1);
    expect(waited).toBe(true);
    a();
    const releaseB = await b;
    expect(gate.active).toBe(1);
    releaseB();
    expect(gate.active).toBe(0);
  });

  test("пропускает первого доступного, не резервируя общее место для проекта", async () => {
    const gate = new SlotGate(2);
    const a = { project: "A", limit: 1 };
    const first = await gate.acquire(undefined, undefined, a);
    const next = gate.acquire(undefined, undefined, a);
    expect([gate.active, gate.waiting]).toEqual([1, 1]);
    const b = await gate.acquire(undefined, undefined, { project: "B", limit: 1 });
    const background = gate.acquire();
    const last = gate.acquire(undefined, undefined, a);
    b();
    const release = await background;
    expect([gate.active, gate.waiting]).toEqual([2, 2]);
    first();
    first();
    const second = await next;
    expect([gate.active, gate.waiting]).toEqual([2, 1]);
    gate.setSize(1);
    second();
    expect([gate.active, gate.waiting]).toEqual([1, 1]);
    release();
    (await last)();
    expect([gate.active, gate.waiting]).toEqual([0, 0]);
  });

  test("незавершённая сборка и закрытый проект не меняют предел запросов", async () => {
    const gate = new SlotGate(2);
    const scope = { project: "A", limit: 2 };
    const first = await gate.acquire(undefined, undefined, scope);
    const build = gate.trackProject({ project: "A", limit: 1 });
    const second = gate.acquire(undefined, undefined, scope);
    expect([gate.active, gate.waiting]).toEqual([2, 0]);
    (await second)();
    build.commit();
    const failed = gate.trackProject(scope);
    failed.release();
    const ctl = new AbortController();
    const pending = gate.acquire(ctl.signal, undefined, scope);
    expect([gate.active, gate.waiting]).toEqual([1, 1]);
    ctl.abort();
    await expect(pending).rejects.toBeDefined();
    build.release();
    build.release();
    const next = gate.acquire(undefined, undefined, scope);
    expect([gate.active, gate.waiting]).toEqual([2, 0]);
    (await next)();
    first();
    expect([gate.active, gate.waiting]).toEqual([0, 0]);
  });

  test("отмена сразу после выдачи места не запускает провайдера", async () => {
    const gate = new SlotGate(1);
    const release = await gate.acquire();
    const inner = new FakeProvider([FakeProvider.text("no")]);
    const ctl = new AbortController();
    const stream = limited(inner, gate).stream(request(ctl.signal));
    const pending = stream[Symbol.asyncIterator]().next();
    release();
    ctl.abort();
    await expect(pending).rejects.toBeDefined();
    expect(inner.requests).toHaveLength(0);
    expect([gate.active, gate.waiting]).toEqual([0, 0]);
  });

  test("ошибка уведомления об ожидании не оставляет запрос в очереди", async () => {
    const gate = new SlotGate(1);
    const release = await gate.acquire();
    const pending = gate.acquire(undefined, () => {
      throw new Error("listener");
    });
    await expect(pending).rejects.toThrow("listener");
    release();
    expect([gate.active, gate.waiting]).toEqual([0, 0]);
  });

  test("отмена ожидания не занимает слот", async () => {
    const gate = new SlotGate(1);
    const a = await gate.acquire();
    const ctl = new AbortController();
    const b = gate.acquire(ctl.signal);
    ctl.abort();
    await expect(b).rejects.toThrow();
    expect(gate.waiting).toBe(0);
    a();
    expect(gate.active).toBe(0);
  });

  test("повторный release безопасен", async () => {
    const gate = new SlotGate(2);
    const r = await gate.acquire();
    r();
    r();
    expect(gate.active).toBe(0);
  });

  test("setSize увеличивает — ждущие проходят", async () => {
    const gate = new SlotGate(1);
    await gate.acquire();
    const b = gate.acquire();
    gate.setSize(2);
    await b;
    expect(gate.active).toBe(2);
  });
});

describe("limited", () => {
  test("слот отпускается после потока, после ошибки и после прерывания", async () => {
    const gate = new SlotGate(1);
    const scope = { project: "A", limit: 1 };
    const ok = limited(new FakeProvider([FakeProvider.text("a")]), gate, { scope });
    await drain(ok);
    expect(gate.active).toBe(0);
    const bad = limited(new FakeProvider([[new Error("сбой")]]), gate, { scope });
    await expect(drain(bad)).rejects.toThrow("сбой");
    expect(gate.active).toBe(0);
    const gen = limited(new FakeProvider([FakeProvider.text("длинный ответ")]), gate, {
      scope,
    }).stream(request()) as AsyncGenerator;
    await gen.next();
    expect(gate.active).toBe(1);
    await gen.return(undefined);
    (await gate.acquire(undefined, undefined, scope))();
    expect([gate.active, gate.waiting]).toEqual([0, 0]);
  });

  test("onWait: true при ожидании, false после получения слота", async () => {
    const gate = new SlotGate(1);
    const hold = await gate.acquire();
    const seen: boolean[] = [];
    const p = drain(
      limited(new FakeProvider([FakeProvider.text("x")]), gate, { onWait: (w) => seen.push(w) }),
    );
    await Bun.sleep(0);
    expect(seen).toEqual([true]);
    hold();
    await p;
    expect(seen).toEqual([true, false]);
  });

  test("withRetry внутреннего провайдера сохраняет слот", async () => {
    const gate = new SlotGate(1);
    const seen: unknown[] = [];
    const inner = new FakeProvider([FakeProvider.text("a")]);
    const retried = new FakeProvider([FakeProvider.text("b")]);
    (inner as { withRetry?: unknown }).withRetry = (policy: unknown) => {
      seen.push(policy);
      return retried;
    };
    const p = limited(inner, gate).withRetry?.({ rateLimit: false } as never) as never;
    await drain(p);
    expect(seen).toHaveLength(1);
    expect(retried.requests).toHaveLength(1);
    expect(gate.active).toBe(0);
  });

  test("отмена в очереди: onWait(false) приходит, слот не занят", async () => {
    const gate = new SlotGate(1);
    const hold = await gate.acquire();
    const ctl = new AbortController();
    const seen: boolean[] = [];
    const p = limited(new FakeProvider([FakeProvider.text("x")]), gate, {
      onWait: (w) => seen.push(w),
    });
    const run = (async () => {
      for await (const _ of p.stream({ messages: [], tools: [], signal: ctl.signal } as never)) {
        /* ничего */
      }
    })();
    await Bun.sleep(0);
    ctl.abort();
    await expect(run).rejects.toBeDefined();
    expect(seen).toEqual([true, false]);
    expect(gate.waiting).toBe(0);
    hold();
    expect(gate.active).toBe(0);
  });

  test("acquire с уже отменённым сигналом — отклонённый промис, не синхронное исключение", async () => {
    const ctl = new AbortController();
    ctl.abort();
    const pending = new SlotGate(1).acquire(ctl.signal);
    await expect(pending).rejects.toBeDefined();
  });
});
