import { expect, test } from "bun:test";
import {
  MessageQueue,
  parseStreamEvent,
  QueueAction,
  QueueItem,
  SessionStatusRow,
  type StreamEvent,
} from "@luna/protocol";

test("очередь показывает сообщения всех источников, в том числе одни вложения", () => {
  const items: QueueItem[] = [
    { id: 1, content: "  строка\n", source: "desktop", attachments: 0, now: false },
    { id: 2, content: "", source: "telegram", attachments: 2, now: true },
    { id: 3, content: "три", source: "orb", attachments: 1, now: false },
    { id: 4, content: "четыре", source: "tui", attachments: 0, now: false },
  ];
  const queue: MessageQueue = {
    sessionId: "s",
    mode: "interrupt",
    paused: true,
    items,
    reason: "Пауза",
  };
  expect(MessageQueue.parse(queue)).toEqual(queue);
  for (const change of [{ attachments: -1 }, { attachments: 0.5 }, { now: 1 }, { source: "bot" }])
    expect(QueueItem.safeParse({ ...items[0], ...change }).success).toBe(false);
  expect(MessageQueue.safeParse({ ...queue, mode: "steer" }).success).toBe(false);
});

test("действия очереди разделяют отправку, правку, приоритет и смену режима", () => {
  const actions: QueueAction[] = [
    { action: "edit", id: 1, content: "  новый текст\n" },
    { action: "remove", id: 2 },
    { action: "now", id: 3 },
    { action: "pause" },
    { action: "resume" },
    { action: "clear" },
    { action: "mode", mode: "queue" },
    { action: "mode", mode: "interrupt" },
  ];
  for (const action of actions) expect(QueueAction.parse(action)).toEqual(action);
  for (const action of [
    { action: "edit", id: 1 },
    { action: "edit", id: 1, content: "" },
    { action: "edit", id: 1, content: " \n " },
    { action: "edit", id: 1, content: 123 },
    { action: "edit", id: 0, content: "текст" },
    { action: "now", id: 0.5 },
    { action: "remove", id: Number.MAX_SAFE_INTEGER + 1 },
    { action: "now", id: 1, content: "замена" },
    { action: "remove" },
    { action: "pause", id: 1 },
    { action: "mode", mode: "now" },
    { action: "steer", content: "ещё" },
  ])
    expect(QueueAction.safeParse(action).success).toBe(false);
});

test("send принимает сырой JSON /messages только от клиентов Luna", () => {
  const send = {
    action: "send",
    requestId: "req-1",
    source: "desktop",
    body: { workdir: "/a", content: "\n  /команда  ", material_ids: ["file"] },
  } as const;
  for (const source of ["desktop", "orb", "tui"] as const) {
    const action: QueueAction = { ...send, source };
    expect(QueueAction.parse(action)).toEqual(action);
  }
  const fileOnly = { ...send, now: true, body: { ...send.body, content: "" } };
  expect(QueueAction.parse(fileOnly)).toEqual(fileOnly);
  for (const change of [
    { source: "telegram" },
    { requestId: "" },
    { requestId: "x".repeat(257) },
    { requestId: undefined },
    { now: "true" },
    { body: [] },
    { body: null },
    { body: { workdir: "/a", content: 42 } },
    { body: { content: "без папки" } },
  ])
    expect(QueueAction.safeParse({ ...send, ...change }).success).toBe(false);
});

test("ревизия очереди передаётся в снимке и изменениях SSE, старые строки остаются допустимыми", () => {
  const row: SessionStatusRow = {
    id: "s",
    title: "Чат",
    workdir: "/a",
    status: "running",
    updated: 1,
  };
  expect(SessionStatusRow.parse(row)).toEqual(row);
  const snapshot: StreamEvent = { event: "snapshot", sessions: [{ ...row, queueRevision: 0 }] };
  const change: StreamEvent = { event: "session_status", session: { ...row, queueRevision: 2 } };
  expect(parseStreamEvent(snapshot)).toEqual(snapshot);
  expect(parseStreamEvent(change)).toEqual(change);
  expect(SessionStatusRow.safeParse({ ...row, queueRevision: "2" }).success).toBe(false);
});
