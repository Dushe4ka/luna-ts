import { expect, test } from "bun:test";
import {
  LunaClient,
  type MessageQueue,
  type QueueAction,
  type QueueItem,
  ServerError,
} from "@luna/client";

function setup(reply: (body: unknown) => unknown) {
  const calls: { method: string | undefined; url: string; body: unknown }[] = [];
  const client = new LunaClient({
    baseUrl: "http://localhost",
    token: "mock",
    fetch: async (url, init) => {
      const body: unknown = init.body === undefined ? undefined : JSON.parse(String(init.body));
      calls.push({ method: init.method, url, body });
      return Response.json(reply(body));
    },
  });
  return { client, calls };
}

test("очередь · GET и POST сохраняют сессию, текст, вложения и порядок, now передаёт только id", async () => {
  const sessionId = "s/a ?";
  const url = "http://localhost/sessions/s%2Fa%20%3F/queue";
  const text = "  /stop\n\tне заменять  ";
  const file = crypto.randomUUID();
  const item: QueueItem = { id: 5, content: text, source: "orb", attachments: 2, now: false };
  const queue: MessageQueue = {
    sessionId,
    mode: "queue",
    paused: false,
    items: [{ id: 4, content: "первое", source: "telegram", attachments: 0, now: false }],
  };
  const send: QueueAction = {
    action: "send",
    requestId: "request-1",
    source: "orb",
    now: false,
    body: {
      workdir: "/work",
      content: text,
      images: [{ media_type: "image/png", data: "AA==" }],
      material_ids: [file],
      material_readings: { [file]: { encoding: "utf-8", separator: ",", header: true } },
      client_message_id: crypto.randomUUID(),
      expected_profile: null,
    },
  };
  const updated = { ...queue, items: [...queue.items, item] };
  const { client, calls } = setup((body) => (body ? updated : queue));
  try {
    expect(await client.messageQueue(sessionId)).toEqual(queue);
    expect(await client.queueAction(sessionId, send)).toEqual(updated);
    await client.queueAction(sessionId, { action: "now", id: 5 });
    expect(calls).toEqual([
      { method: "GET", url, body: undefined },
      { method: "POST", url, body: send },
      { method: "POST", url, body: { action: "now", id: 5 } },
    ]);
  } finally {
    await client.close();
  }
});

test("очередь · без сессии можно прочитать и поменять только глобальный режим", async () => {
  const url = "http://localhost/sessions/_/queue";
  const { client, calls } = setup((body) => ({
    sessionId: "_",
    mode: body ? "interrupt" : "queue",
    items: [],
    paused: false,
  }));
  try {
    expect((await client.messageQueue("_")).mode).toBe("queue");
    const change = { action: "mode", mode: "interrupt" } as const;
    expect((await client.queueAction("_", change)).mode).toBe("interrupt");
    await expect(client.queueAction("_", { action: "clear" })).rejects.toThrow(ServerError);
    expect(calls).toEqual([
      { method: "GET", url, body: undefined },
      { method: "POST", url, body: change },
    ]);
  } finally {
    await client.close();
  }
});

test("очередь · неверное действие не отправляется, повреждённый или чужой снимок отклоняется", async () => {
  const { client, calls } = setup((body) => ({
    sessionId: body ? "another" : "s",
    mode: "queue",
    paused: false,
    items: body ? [] : [{}],
  }));
  try {
    await expect(client.queueAction("s", { action: "remove", id: -1 })).rejects.toThrow(
      ServerError,
    );
    expect(calls).toHaveLength(0);
    await expect(client.messageQueue("s")).rejects.toThrow(ServerError);
    await expect(client.queueAction("s", { action: "pause" })).rejects.toThrow(ServerError);
    await expect(client.messageQueue("_")).rejects.toThrow(ServerError);
    expect(calls).toHaveLength(3);
  } finally {
    await client.close();
  }
});

test("ревизия в SSE не переключает обычный send на маршрут очереди", async () => {
  const session = {
    id: "s",
    workdir: "/a",
    title: "Тест",
    updated: 1,
    status: "idle",
    queueRevision: 3,
  };
  const paths: string[] = [];
  const client = new LunaClient({
    baseUrl: "http://localhost",
    token: "mock",
    fetch: async (url) => {
      const path = new URL(url).pathname;
      paths.push(path);
      const payload =
        path === "/stream"
          ? { event: "session_status", session }
          : { event: "text_delta", text: "ok" };
      return new Response(`data: ${JSON.stringify(payload)}\n\n`, {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });
  try {
    for await (const event of client.stream()) {
      expect(event.event === "session_status" && event.session.queueRevision).toBe(3);
    }
    for await (const event of client.send("s", "текст", { workdir: "/a" })) {
      expect(event).toEqual({ event: "text_delta", text: "ok" });
    }
    expect(paths).toEqual(["/stream", "/sessions/s/messages"]);
  } finally {
    await client.close();
  }
});
