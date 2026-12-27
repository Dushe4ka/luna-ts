import { expect, test } from "bun:test";
import { ServerError } from "@luna/client";
import type { MessageQueue, QueueAction } from "@luna/protocol";
import { MessageQueueStore, SessionStore } from "../src/index.ts";

const empty: MessageQueue = { sessionId: "chat", mode: "queue", paused: false, items: [] };
const queued: MessageQueue = {
  ...empty,
  items: [{ id: 1, source: "desktop", content: "первый", attachments: 0, now: false }],
};

test("ошибка обновления режима сохраняет список, но не разрешает отправку по старому снимку", async () => {
  const actions: QueueAction[] = [];
  const refresh = Promise.withResolvers<MessageQueue>();
  let read = 0;
  const store = new MessageQueueStore(
    {
      messageQueue: async () => {
        if (++read === 1) return queued;
        if (read === 2) return refresh.promise;
        return { ...queued, mode: "interrupt" };
      },
      queueAction: async (_, action) => {
        actions.push(action);
        return queued;
      },
    },
    "chat",
  );
  await store.refresh();
  const submit = () =>
    store.send({
      source: "desktop",
      text: "В очередь",
      workdir: "/p",
      busy: true,
      direct: async () => {
        throw Error("unexpected direct");
      },
    });
  const loading = store.refreshMode();
  expect((await submit())?.status).toBe("rejected");
  refresh.reject(new Error("offline"));
  await loading;
  expect(store.getSnapshot()).toMatchObject({ queue: queued, stale: true });
  expect((await submit())?.status).toBe("rejected");
  expect(actions).toEqual([]);
  await store.refresh();
  expect(store.getSnapshot()).toMatchObject({
    stale: false,
    error: null,
    queue: { mode: "interrupt" },
  });
  expect(actions).toEqual([]);
  expect((await submit())?.status).toBe("accepted");
  expect(actions).toHaveLength(1);
});

test("409 во время смены режима не превращает обычную отправку в прерывание", async () => {
  const actions: QueueAction[] = [];
  let mode: MessageQueue["mode"] = "queue";
  const store = new MessageQueueStore(
    {
      messageQueue: async () => ({ ...empty, mode }),
      queueAction: async (_, action) => {
        actions.push(action);
        return queued;
      },
    },
    "chat",
  );
  await store.refresh();
  const result = await store.send({
    source: "orb",
    text: "Добавить",
    workdir: "/p",
    busy: false,
    direct: async () => {
      mode = "interrupt";
      await store.refresh();
      throw new ServerError("busy", { status: 409, code: "session_busy" });
    },
  });
  expect(result?.status).toBe("rejected");
  expect(actions).toEqual([]);
});

test("устаревшее чтение не отменяет правку, смена ревизии во время записи не теряется", async () => {
  const old = Promise.withResolvers<MessageQueue>();
  const write = Promise.withResolvers<MessageQueue>();
  let reads = 0;
  const queue = new MessageQueueStore(
    {
      messageQueue: async () => (++reads === 1 ? old.promise : { ...queued, paused: true }),
      queueAction: () => write.promise,
    },
    "chat",
  );
  const first = queue.refresh();
  const change = queue.act({ action: "resume" });
  await queue.refresh();
  write.resolve(queued);
  await change;
  old.resolve(empty);
  await first;
  expect(queue.getSnapshot().queue).toEqual({ ...queued, paused: true });
  expect(reads).toBe(2);
});

test("409 session_busy убирает эхо и передаёт ровно один исходный запрос в очередь", async () => {
  const actions: QueueAction[] = [];
  const queue = new MessageQueueStore(
    {
      messageQueue: async () => empty,
      queueAction: async (_id, action) => {
        actions.push(action);
        return queued;
      },
    },
    "chat",
  );
  const store = new SessionStore({
    sessionId: "chat",
    workdir: "/w",
    client: {
      send() {
        throw new ServerError("busy", { status: 409, code: "session_busy" });
      },
      async *attach() {},
      history: async () => [],
      decide: async () => {},
      cancel: async () => true,
      runCommand: async () => {
        throw new Error("unexpected");
      },
    },
  });
  try {
    const text = "  без подстановок\n@файлы  ";
    const result = await queue.send({
      source: "desktop",
      workdir: "/w",
      text,
      options: {
        clientMessageId: "d2",
        materialIds: ["m"],
        ocrIds: ["o"],
        expectedProfile: null,
        literalSummary: true,
      },
      busy: false,
      direct: (text, opts) => store.send(text, opts),
    });
    expect(result?.status).toBe("accepted");
    expect(actions).toEqual([
      {
        action: "send",
        source: "desktop",
        requestId: "d2",
        expectedMode: "queue",
        body: {
          workdir: "/w",
          content: text,
          material_ids: ["m"],
          ocr_ids: ["o"],
          literal_summary: true,
          expected_profile: null,
          client_message_id: "d2",
        },
      },
    ]);
    expect(store.getSnapshot()).toMatchObject({ busy: false, items: [], error: null });
  } finally {
    store.dispose();
  }
});

test("обычный путь при простое, 409 профиля не повторяется, now и пауза идут через очередь", async () => {
  const actions: QueueAction[] = [];
  const queue = new MessageQueueStore(
    {
      messageQueue: async () => ({ ...empty, paused: true }),
      queueAction: async (_id, a) => {
        actions.push(a);
        return queued;
      },
    },
    "chat",
  );
  let direct = 0;
  const send = async () => {
    direct++;
    return {
      status: "rejected" as const,
      error: new ServerError("profile", { status: 409, code: "profile_conflict" }),
    };
  };
  expect(
    (
      await queue.send({
        source: "orb",
        workdir: "/p",
        text: "один",
        busy: false,
        now: false,
        direct: send,
      })
    )?.status,
  ).toBe("rejected");
  expect(actions).toEqual([]);
  await queue.refresh();
  await queue.send({
    source: "orb",
    workdir: "/p",
    text: "  два ",
    busy: false,
    now: false,
    direct: send,
  });
  await queue.send({
    source: "orb",
    workdir: "/p",
    text: "  три ",
    busy: true,
    now: true,
    direct: send,
  });
  expect(direct).toBe(1);
  expect(actions).toMatchObject([
    { source: "orb", body: { content: "  два " } },
    { source: "orb", now: true, body: { content: "  три " } },
  ]);
});
