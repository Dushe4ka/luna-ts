import { expect, test } from "bun:test";
import { decisionText, literalAttachment, receiptOnly } from "../src/channels/answers.ts";

test("D9.2 · только прямое поручение и целиком указанный текст разрешают отправку", () => {
  const args = { filename: "test.txt", content: "Привет, я Луна" };
  const yes = "Создай текстовый файл с текстом «Привет, я Луна» и отправь мне";
  for (const no of [
    "Не отправляй файл. Привет, я Луна",
    `${yes} не отправляй`,
    `${yes} и посчитай буквы`,
    yes.replace("Привет", "Привет Привет"),
    yes.replace("файл", "файл other.txt"),
    `Не ${yes}`,
  ])
    expect(literalAttachment(no, args)).toBe(false);
  expect(literalAttachment(yes, args)).toBe(true);
  expect(
    literalAttachment(
      "Можешь создать текстовый файл текстовый написать там привет я луна и отправить мне ?",
      args,
    ),
  ).toBe(true);
  expect(literalAttachment(yes, { ...args, content: "Привет" })).toBe(false);
  expect(literalAttachment(yes, { ...args, content: "!" })).toBe(false);
  expect(literalAttachment(yes.replace("Привет, я Луна", "привет я луна"), args)).toBe(true);
});
test("D9.2 · без повторения содержимого и с сохранением полезных пояснений", () => {
  const file = { name: "test.txt", text: "Привет, я Луна" };
  expect(
    receiptOnly("Отправила файл `test.txt` с текстом\n```text\nПривет, я Луна\n```", file),
  ).toBe(true);
  expect(receiptOnly("В файле 11 букв.", file)).toBe(false);
  expect(receiptOnly("Файл не отправлен.", file)).toBe(false);
  expect(
    decisionText({ name: "delete", args: { file_path: "orders.log" }, description: "orders.log" }),
  ).toContain("Удалить файл или папку «orders.log»?");
});
