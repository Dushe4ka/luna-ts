import { describe, expect, test } from "bun:test";
import { INTERRUPTED } from "../../luna/src/server/status.ts";
import { modelErrorText } from "../src/renderer/src/lib/model-error.ts";
import { titleFrom } from "../src/renderer/src/state/pending-titles.ts";
import { SERVER_INTERRUPTED, taskErrorText } from "../src/shared/server-errors.ts";

describe("тексты ошибок задач", () => {
  test("константа совпадает с сервером", () => {
    expect(SERVER_INTERRUPTED).toBe(INTERRUPTED);
  });

  test("только точный сигнал перезапуска предупреждает о возможных изменениях", () => {
    const text = taskErrorText(INTERRUPTED);
    expect(text).toContain("перезапустилась");
    expect(text).toContain("могла сохраниться");
    expect(text).toContain("проверьте файлы");
    expect(text).not.toContain("вкладке");
    expect(taskErrorText(`${INTERRUPTED}!`)).not.toContain("перезапустилась");
    expect(taskErrorText("Модель недоступна")).toBe("Модель недоступна");
    expect(modelErrorText("toString")).toBeNull();
  });

  test("ошибка модели и системное уведомление не цитируют ответ сервера", () => {
    const raw = "MARKER https://login:password@internal.test/v1?token=QUERY";
    for (const text of [
      raw,
      `fake: HTTP 400: ${raw}`,
      `network problem talking to work: ${raw}`,
      `work rejected the API key (${raw})`,
      `work is rate limiting requests (${raw})`,
      `the conversation no longer fits the model's context window (${raw})`,
    ]) {
      expect(taskErrorText(text)).not.toMatch(/MARKER|QUERY|password|internal\.test/);
      expect(modelErrorText(text) ?? "").not.toMatch(/MARKER|QUERY|password|internal\.test/);
    }
  });

  test("перенаправление заблокировано, адрес не показываем", () => {
    for (const code of [301, 307, 308]) {
      const error = `work: HTTP ${code}: redirect blocked`;
      expect(modelErrorText(error)).toContain("конечный адрес");
      expect(taskErrorText(error)).toMatch(/перенаправление/i);
    }
  });

  test("ошибки Luna сохраняют понятную причину", () => {
    const message = "Сессия принадлежит другой папке.";
    expect(taskErrorText(message)).toBe(message);
    expect(taskErrorText("session_busy")).toContain("Дождитесь окончания ответа");
    expect(taskErrorText("budget reached: max_cost=$1")).toContain("лимит стоимости");
  });

  test("для переполнения контекста и HTTP 413 есть следующий шаг", () => {
    expect(
      modelErrorText("the conversation no longer fits the model's context window (102010 / 88832)"),
    ).toContain("сократите запрос");
    expect(modelErrorText("work: HTTP 413: payload too large")).toMatch(/сократите запрос/i);
  });
});

describe("название безымянной задачи", () => {
  test("пробелы схлопнуты, длина — как у сервера", () => {
    expect(titleFrom("  a \n b ")).toBe("a b");
    expect(titleFrom("я".repeat(61))).toBe(`${"я".repeat(60)}…`);
  });
});
