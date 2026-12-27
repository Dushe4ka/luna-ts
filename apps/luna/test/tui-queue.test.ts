import { expect, test } from "bun:test";
import { LunaClient, ServerError } from "@luna/client";
import type { MessageQueue, QueueAction } from "@luna/protocol";
import { queueSend, TuiQueue } from "../src/tui/queue.ts";

const empty: MessageQueue = { sessionId: "s", mode: "queue", paused: false, items: [] };
const paused = { ...empty, paused: true };

test("/queue · исходный JSON включает вложения и профиль, но не сигнал", () => {
  const images = [{ media_type: "image/png", data: "AQI=" }];
  const options = {
    workdir: "/w",
    images,
    materialIds: ["m"],
    ocrIds: ["o"],
    expectedProfile: null,
    signal: new AbortController().signal,
  };
  const text = "  привет\n уточни  @a.jpg  ";
  const action = queueSend(text, options, true);
  expect(action.body).toEqual({
    workdir: "/w",
    content: text,
    images,
    material_ids: ["m"],
    ocr_ids: ["o"],
    expected_profile: null,
  });
  expect(action.source).toBe("tui");
  expect(action.now).toBe(true);
  expect(action.requestId).not.toBe("");
  const next = queueSend(text, options, true);
  expect(next.requestId).not.toBe(action.requestId);
});

test("/queue · потерянный ответ, повтор черновика с тем же ключом без автоматической отправки", async () => {
  const ids: string[] = [];
  const store = new TuiQueue(
    {
      stream: async function* () {
        yield { event: "settings_changed" as const };
      },
      messageQueue: async () => empty,
      queueAction: async (_, action) => {
        if (action.action !== "send") throw Error("send");
        ids.push(action.requestId);
        if (ids.length === 1) throw new ServerError("lost");
        return empty;
      },
    },
    "s",
  );
  const options = { workdir: "/w", expectedProfile: null };
  const action = queueSend("ещё", options, true);
  await expect(store.change(action)).rejects.toThrow("lost");
  expect(ids).toEqual([action.requestId]);
  const retry = store.retry("ещё", options, true);
  if (!retry) throw Error("нет повтора");
  await store.change(retry);
  expect(ids).toEqual([action.requestId, action.requestId]);
  expect(store.retry("ещё", options, true)).toBeNull();
});

test("/queue · повреждённый HTTP 200 сохраняет requestId для явного повтора", async () => {
  const ids: string[] = [];
  const client = new LunaClient({
    baseUrl: "http://localhost",
    token: "mock",
    fetch: async (_url, init) => {
      if (init.method === "POST") {
        ids.push(JSON.parse(String(init.body)).requestId);
        if (ids.length === 1) return new Response('{"items":', { status: 200 });
      }
      return Response.json(empty);
    },
  });
  try {
    const store = new TuiQueue(client, "s");
    const options = { workdir: "/w" };
    const send = () =>
      store.change(store.retry("текст", options, false) ?? queueSend("текст", options));
    await expect(send()).rejects.toMatchObject({ status: 200 });
    expect(ids).toHaveLength(1);
    await send();
    expect(ids[1]).toBe(ids[0]);
    await send();
    expect(ids).toHaveLength(3);
    expect(ids[2]).not.toBe(ids[0]);
  } finally {
    await client.close();
  }
});

test("/queue · быстрый idle → done без прежнего noticeRunId обновляет историю один раз", async () => {
  const abort = new AbortController();
  const runs: boolean[][] = [];
  const idle = { id: "s", workdir: "/w", title: "x", updated: 1, status: "idle" as const };
  const done = { ...idle, status: "done" as const, noticeRunId: "new" };
  const store = new TuiQueue(
    {
      stream: async function* () {
        yield { event: "snapshot" as const, sessions: [idle] };
        yield { event: "session_status" as const, session: done };
        yield { event: "snapshot" as const, sessions: [done] };
        abort.abort();
      },
      messageQueue: async () => empty,
      queueAction: async () => empty,
    },
    "s",
  );
  await store.watch(abort.signal, (run, missed) => runs.push([run, missed]));
  expect(runs).toEqual([[false, true]]);
});

test("/queue · два running подряд с новым noticeRunId и одна ревизия для чтения", async () => {
  const abort = new AbortController();
  const runs: boolean[][] = [];
  let reads = 0;
  const store = new TuiQueue(
    {
      stream: async function* () {
        const row = {
          id: "s",
          workdir: "/w",
          title: "x",
          updated: 1,
          status: "running" as const,
          queueRevision: 1,
        };
        // Итог из начального снимка уже загружен при открытии чата.
        yield {
          event: "snapshot" as const,
          sessions: [{ ...row, status: "done" as const, noticeRunId: "old" }],
        };
        for (const noticeRunId of ["r1", "r1", "r2"])
          yield { event: "session_status" as const, session: { ...row, noticeRunId } };
        yield {
          event: "session_status" as const,
          session: { ...row, noticeRunId: "r2", status: "done" as const },
        };
        yield {
          event: "snapshot" as const,
          sessions: [{ ...row, noticeRunId: "r3", status: "done" as const }],
        };
        abort.abort();
      },
      messageQueue: async () => {
        reads++;
        return empty;
      },
      queueAction: async () => empty,
    },
    "s",
  );
  await store.watch(abort.signal, (run, missed) => runs.push([run, missed]));
  expect(runs).toEqual([
    [true, false],
    [true, false],
    [false, false],
    [false, true],
  ]);
  expect(reads).toBe(2);
});

test("/queue · позднее чтение и быстрые pause/resume не теряют серверную ревизию", async () => {
  const stale = Promise.withResolvers<MessageQueue>();
  const gate = Promise.withResolvers<MessageQueue>();
  const calls: QueueAction[] = [];
  const store = new TuiQueue(
    {
      stream: async function* () {
        yield { event: "settings_changed" as const };
      },
      messageQueue: async () => stale.promise,
      queueAction: async (_id, action) => {
        calls.push(action);
        return action.action === "pause" ? gate.promise : empty;
      },
    },
    "s",
  );
  const old = store.refresh();
  const first = store.change({ action: "pause" });
  const second = store.change({ action: "resume" });
  await Promise.resolve();
  expect(calls).toEqual([{ action: "pause" }]);
  gate.resolve(paused);
  await Promise.all([first, second]);
  stale.resolve(paused);
  await old;
  expect(calls).toEqual([{ action: "pause" }, { action: "resume" }]);
  expect(store.getSnapshot().queue).toEqual(empty);
});

test("/queue · 409 обновляет состояние и не повторяет удаление", async () => {
  let calls = 0;
  const store = new TuiQueue(
    {
      stream: async function* () {
        yield { event: "settings_changed" as const };
      },
      messageQueue: async () => paused,
      queueAction: async () => {
        calls++;
        throw new ServerError("queue_changed", { status: 409, code: "queue_changed" });
      },
    },
    "s",
  );
  await expect(store.change({ action: "remove", id: 5 })).rejects.toThrow("queue_changed");
  expect(calls).toBe(1);
  expect(store.getSnapshot().queue).toEqual(paused);
});
