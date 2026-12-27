import { expect, spyOn, test } from "bun:test";
import type { Button } from "../src/channels/buttons.ts";
import { Downloads } from "../src/channels/downloads.ts";

const chat = { binding: "owner", session: "chat", version: "grant", historyVersion: "history" };
const topic = { ...chat, threadId: 42 };

function downloadKey(buttons: Button[]) {
  expect(buttons).toHaveLength(1);
  const data = buttons[0]?.data ?? "";
  expect(data).toMatch(/^\/download [a-f0-9]{32}$/i);
  return data.slice("/download ".length);
}

test("если доступен только a.csv, упоминание data.csv не предлагает скачать его", () => {
  const downloads = new Downloads();
  const files = new Map([["a.csv", "other"]]);
  expect(downloads.offer(chat, files, "Готов data.csv.")).toEqual([]);
});

for (const [short, full] of [
  ["a.csv", "data.csv"],
  ["мая.csv", "Итоги мая.csv"],
] as const) {
  test(`упоминание «${full}» не создаёт кнопку для «${short}»`, () => {
    const downloads = new Downloads();
    const files = new Map([
      [short, "other"],
      [`out/${full}`, "report"],
    ]);
    const buttons = downloads.offer(chat, files, `Готов файл «${full}».`);
    const key = downloadKey(buttons);
    expect(buttons[0]?.label).toContain(full);
    expect(downloads.take(key, chat.binding, undefined)).toMatchObject({
      path: `out/${full}`,
      revision: "report",
    });
  });
}

test("одно имя файла в разных папках не даёт кнопку скачивания", () => {
  const downloads = new Downloads();
  const files = new Map([
    ["old/data.csv", "before"],
    ["new/data.csv", "after"],
  ]);
  expect(downloads.offer(chat, files, "Готов data.csv.")).toEqual([]);
});

test("кнопка действует один раз только для своей привязки и темы", () => {
  const downloads = new Downloads();
  const files = new Map([["out/data.csv", "report"]]);
  const key = downloadKey(downloads.offer(topic, files, "Готов data.csv."));
  expect(downloads.take(key, "other", topic.threadId)).toBeUndefined();
  expect(downloads.take(key, topic.binding, 43)).toBeUndefined();
  expect(downloads.take(key, topic.binding, undefined)).toBeUndefined();
  expect(downloads.take(key, topic.binding, topic.threadId)).toMatchObject({
    ...topic,
    path: "out/data.csv",
    revision: "report",
  });
  expect(downloads.take(key, topic.binding, topic.threadId)).toBeUndefined();
});

test("кнопку из основного чата нельзя использовать в теме", () => {
  const downloads = new Downloads();
  const files = new Map([["data.csv", "report"]]);
  const key = downloadKey(downloads.offer(chat, files, "Готов data.csv."));
  expect(downloads.take(key, chat.binding, topic.threadId)).toBeUndefined();
  expect(downloads.take(key, chat.binding, undefined)?.path).toBe("data.csv");
});

test("срок кнопки истекает ровно через 15 минут после выдачи", () => {
  const downloads = new Downloads();
  const start = Date.now();
  const expires = start + 15 * 60_000;
  const now = spyOn(Date, "now").mockReturnValue(start);
  try {
    const first = downloadKey(downloads.offer(chat, new Map([["a.csv", "1"]]), "a.csv"));
    const second = downloadKey(downloads.offer(chat, new Map([["b.csv", "2"]]), "b.csv"));
    now.mockReturnValue(expires - 1);
    expect(downloads.take(first, chat.binding, undefined)?.path).toBe("a.csv");
    now.mockReturnValue(expires);
    expect(downloads.take(second, chat.binding, undefined)).toBeUndefined();
  } finally {
    now.mockRestore();
  }
});
