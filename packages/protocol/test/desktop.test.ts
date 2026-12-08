import { expect, test } from "bun:test";
import {
  isKnownStreamEvent,
  ProtocolError,
  parsePermissions,
  parseStreamEvent,
  TASK_STATUSES,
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
