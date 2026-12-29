import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { LunaClient } from "@luna/client";
import { AutomationsStore } from "@luna/react";
import { AutomationEvents } from "../src/server/automation/events.ts";

function fixture() {
  const db = new Database(":memory:");
  db.run("CREATE TABLE sessions(id TEXT PRIMARY KEY)");
  const ticks = new Set<() => void>();
  const events = new AutomationEvents(db, (tick: () => void) => {
    ticks.add(tick);
    return () => ticks.delete(tick);
  });
  return {
    db,
    events,
    ticks,
    beat: () => {
      for (const tick of ticks) tick();
    },
  };
}

test("отзыв в тишине отправляет reset до EOF, общий таймер живёт до последней подписки", async () => {
  const { db, events, ticks, beat } = fixture();
  const scope = new AbortController();
  let allowed = true;
  try {
    const first = events.subscribe("s", 0, () => allowed, scope.signal).getReader();
    const second = events.subscribe("s", 0, () => true, scope.signal);
    await first.read();
    expect(ticks.size).toBe(1);
    beat();
    allowed = false;
    beat();
    expect(new TextDecoder().decode((await first.read()).value)).toContain(
      'data: {"seq":0,"automationId":"all","kind":"reset"}\n\n',
    );
    expect((await first.read()).done).toBe(true);
    expect(ticks.size).toBe(1);
    await second.cancel();
    expect(ticks.size).toBe(0);
  } finally {
    scope.abort();
    db.close();
  }
});

test("первая запись после подписки на пустую область не сбрасывает открытый редактор", async () => {
  const { db, events } = fixture();
  const scope = new AbortController();
  try {
    const reader = events.subscribe("s", 0, () => true, scope.signal).getReader();
    await reader.read();
    events.append("s", "a", "draft");
    const frame = new TextDecoder().decode((await reader.read()).value);
    expect(frame).toContain('data: {"seq":1,"automationId":"a","kind":"draft"}');

    // Новый клиент без курсора, напротив, должен перечитать уже непустую область.
    const late = events.subscribe("s", 0, () => true, scope.signal).getReader();
    await late.read();
    expect(new TextDecoder().decode((await late.read()).value)).toContain('"kind":"reset"');
  } finally {
    scope.abort();
    db.close();
  }
});

test("отзыв при записи не раскрывает новое событие или номер, abort снимает таймер", async () => {
  const { db, events, ticks } = fixture();
  const scope = new AbortController();
  let allowed = true;
  try {
    const reader = events.subscribe("s", 0, () => allowed, scope.signal).getReader();
    await reader.read();
    allowed = false;
    events.append("s", "secret", "run");
    const frame = new TextDecoder().decode((await reader.read()).value);
    expect(frame).toContain('"kind":"reset"');
    expect(frame).not.toContain("secret");
    expect(frame).toContain("id: 0\n");
    expect((await reader.read()).done).toBe(true);
    expect(ticks.size).toBe(0);
    events.subscribe("s", 1, () => true, scope.signal);
    expect(ticks.size).toBe(1);
    scope.abort();
    expect(ticks.size).toBe(0);
  } finally {
    scope.abort();
    db.close();
  }
});

test("reset с прежним seq очищает React до повторного GET и останавливает подписку при 404", async () => {
  const { db, events, ticks, beat } = fixture();
  let allowed = true;
  let reads = 0;
  let cleared = false;
  const client = new LunaClient({
    baseUrl: "http://luna.test",
    token: "test",
    async fetch(url, init) {
      if (new URL(url).pathname.endsWith("/events")) {
        return new Response(
          events.subscribe("s", 0, () => allowed, init.signal ?? new AbortController().signal),
          {
            headers: { "Content-Type": "text/event-stream" },
          },
        );
      }
      reads++;
      if (allowed) return Response.json({ seq: 0, items: [] });
      cleared = store.getSnapshot().snapshot === null && !store.getSnapshot().enabled;
      return Response.json({ error: "not_found" }, { status: 404 });
    },
  });
  const store = new AutomationsStore({ client, sessionId: "s" });
  try {
    store.subscribe(() => {});
    for (let i = 0; i < 300 && !ticks.size; i++) await Promise.resolve();
    expect(store.getSnapshot().enabled).toBe(true);
    expect(ticks.size).toBe(1);
    allowed = false;
    beat();
    for (let i = 0; i < 300 && !store.getSnapshot().error; i++) await Promise.resolve();
    expect(cleared).toBe(true);
    expect(reads).toBe(2);
    expect(store.getSnapshot()).toMatchObject({
      enabled: false,
      snapshot: null,
      reconnecting: false,
      loading: false,
    });
    expect(ticks.size).toBe(0);
  } finally {
    store.dispose();
    db.close();
  }
});
