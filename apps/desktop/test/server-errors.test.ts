import { describe, expect, test } from "bun:test";
import { INTERRUPTED } from "../../luna/src/server/status.ts";
import { titleFrom } from "../src/renderer/src/state/pending-titles.ts";
import { SERVER_INTERRUPTED, taskErrorText } from "../src/shared/server-errors.ts";

describe("тексты ошибок задач", () => {
  test("константа совпадает с сервером", () => {
    expect(SERVER_INTERRUPTED).toBe(INTERRUPTED);
  });

  test("известная — по-русски, по точному совпадению; остальные — как есть", () => {
    expect(taskErrorText(INTERRUPTED)).toBe("Прервано перезапуском Luna");
    expect(taskErrorText(`${INTERRUPTED}!`)).toBe(`${INTERRUPTED}!`);
    expect(taskErrorText("fake: HTTP 400")).toBe("fake: HTTP 400");
    expect(taskErrorText("toString")).toBe("toString");
  });
});

describe("название безымянной задачи", () => {
  test("пробелы схлопнуты, длина — как у сервера", () => {
    expect(titleFrom("  a \n b ")).toBe("a b");
    expect(titleFrom("я".repeat(61))).toBe(`${"я".repeat(60)}…`);
  });
});
