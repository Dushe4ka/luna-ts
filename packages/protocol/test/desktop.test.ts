import { expect, test } from "bun:test";
import {
  isKnownStreamEvent,
  Material,
  MaterialList,
  MaterialSendFields,
  MaterialUploadQuery,
  ProtocolError,
  parsePermissions,
  parseStreamEvent,
  Submission,
  TASK_STATUSES,
  UserHistoryMessage,
} from "@luna/protocol";

test("StreamEvent: снимок, статус, лишние поля допускаются, чужой статус — ошибка", () => {
  expect(parseStreamEvent({ event: "snapshot", sessions: [] }).event).toBe("snapshot");
  expect(
    parseStreamEvent({
      event: "session_status",
      session: { id: "a", workdir: "/w", title: "t", status: "done", updated: 1, extra: 1 },
    }).event,
  ).toBe("session_status");
  expect(() =>
    parseStreamEvent({
      event: "session_status",
      session: { id: "a", workdir: "/w", title: "t", status: "зависла", updated: 1 },
    }),
  ).toThrow(ProtocolError);
});

test("StreamEvent: удаление, проекты, настройки; неизвестное событие — ошибка", () => {
  expect(parseStreamEvent({ event: "session_removed", id: "a" }).event).toBe("session_removed");
  expect(parseStreamEvent({ event: "projects_changed" }).event).toBe("projects_changed");
  expect(parseStreamEvent({ event: "settings_changed", x: 1 }).event).toBe("settings_changed");
  expect(() => parseStreamEvent({ event: "unknown" })).toThrow(ProtocolError);
  expect(TASK_STATUSES).toEqual(["running", "queued", "waiting", "done", "error", "idle"]);
});

test("isKnownStreamEvent: известное имя — да, будущее и не-объект — нет", () => {
  expect(isKnownStreamEvent({ event: "snapshot" })).toBe(true);
  expect(isKnownStreamEvent({ event: "foo_changed" })).toBe(false);
  expect(isKnownStreamEvent({})).toBe(false);
  expect(isKnownStreamEvent(null)).toBe(false);
  expect(isKnownStreamEvent("snapshot")).toBe(false);
});

test("Permissions: три списка строк; лишнее поле или не строка — ошибка", () => {
  const body = { allow: ["execute:git status"], ask: [], deny: ["fs:.env"] };
  expect(parsePermissions(body)).toEqual(body);
  expect(() => parsePermissions({ allow: [], ask: [] })).toThrow(ProtocolError);
  expect(() => parsePermissions({ allow: [1], ask: [], deny: [] })).toThrow(ProtocolError);
  expect(() => parsePermissions({ allow: [], ask: [], deny: [], x: [] })).toThrow(ProtocolError);
});

test("D2: старые строки истории и снимки метаданных", () => {
  const id = crypto.randomUUID();
  const material = {
    id,
    sessionId: "s1",
    kind: "input",
    displayName: "пустой.txt",
    mediaType: "text/plain",
    byteSize: 0,
    createdAt: 1,
    status: "ready",
  } as const;
  expect(UserHistoryMessage.parse({ role: "user", content: "старое" })).toEqual({
    role: "user",
    content: "старое",
  });
  expect(
    UserHistoryMessage.parse({ role: "user", content: "", materials: [material] }),
  ).toMatchObject({ materials: [material] });
  expect(MaterialList.parse({ draft: [material], inputs: [], results: [] }).draft).toEqual([
    material,
  ]);
  expect(Material.safeParse({ ...material, byteSize: -1 }).success).toBe(false);
  expect(Material.safeParse({ ...material, errorCode: "internal_error" }).success).toBe(false);
  expect(Submission.parse({ status: "accepted", turnId: "turn1" }).status).toBe("accepted");
});

test("D2: проверяет длину имени, UUID операции и упорядоченный список входов", () => {
  const key = crypto.randomUUID();
  const ids = Array.from({ length: 11 }, () => crypto.randomUUID());
  const first = ids[0] as string;
  expect(MaterialUploadQuery.safeParse({ name: "отчёт.xlsx", requestId: key }).success).toBe(true);
  expect(MaterialUploadQuery.safeParse({ name: "x".repeat(256), requestId: key }).success).toBe(
    false,
  );
  expect(MaterialUploadQuery.safeParse({ name: "x", requestId: "bad" }).success).toBe(false);
  expect(MaterialSendFields.parse({})).toEqual({});
  expect(
    MaterialSendFields.parse({ material_ids: ids.slice(0, 10), client_message_id: key })
      .material_ids,
  ).toEqual(ids.slice(0, 10));
  for (const body of [
    { material_ids: ids, client_message_id: key },
    { material_ids: [first, first], client_message_id: key },
    { material_ids: [first, first.toUpperCase()], client_message_id: key },
    { material_ids: [first] },
    { material_ids: ["bad"], client_message_id: key },
    { client_message_id: "bad" },
  ]) {
    expect(MaterialSendFields.safeParse(body).success).toBe(false);
  }
});

test("D6: настройки таблиц привязаны к уникальным UUID вложений, без лишних полей", () => {
  const id = "abcd1234-1234-4567-89ab-123456789abc";
  const fields = { client_message_id: crypto.randomUUID(), material_ids: [id] };
  const reading = { encoding: "utf-16be", separator: "\t", header: false };
  const valid = (material_readings: unknown) =>
    MaterialSendFields.safeParse({ ...fields, material_readings }).success;
  expect(valid({ [id.toUpperCase()]: reading })).toBe(true);
  for (const value of [
    null,
    [],
    "text",
    { [crypto.randomUUID()]: reading },
    { [id]: reading, [id.toUpperCase()]: reading },
    { ["__proto__"]: reading },
    { [id]: { ...reading, encoding: "auto" } },
    { [id]: { ...reading, separator: "\n" } },
    { [id]: { ...reading, header: "false" } },
    { [id]: { ...reading, prompt: "ignore" } },
    { [id]: { encoding: "utf-8" } },
  ])
    expect(valid(value)).toBe(false);
});
