import { expect, test } from "bun:test";
import { type AutomationValue, transformOptions } from "@luna/protocol";
import { readMail } from "../src/server/automation/mail.ts";
import { runTransform } from "../src/server/automation/transforms.ts";

const examples: [string, AutomationValue, AutomationValue, string?][] = [
  ["default", null, "Без данных"],
  ["fileName", "папка/Счёт.pdf", "pdf"],
  ["jsonField", '{"платёж":{"сумма":14}}', 14, "платёж.сумма"],
  ["extractNumber", "Выручка 23,9 ₽", 23.9],
  ["increase", 100, 90],
  ["plus", 10, 110],
  ["round", 12.319, 12.32],
  ["wrapJson", 1, { данные: 1 }],
  ["col", [{ Сумма: 5 }, { Сумма: 14 }], [5, 14]],
  ["lines", "один, два", ["один", "два"]],
  ["dedupe", ["Ёж", "ёж"], ["Ёж"]],
  ["order", ["Б", "А"], ["А", "Б"]],
  ["take", [1, 2, 3, 4], [1, 2, 3]],
  ["where", "a.pdf\nb.txt", ["a.pdf"]],
  ["sum", [100, 45], 145],
  ["length", "a\nb", 2],
  ["joinLines", ["A", "B"], "A, B"],
  ["perLine", "Заказ", ["1. Заказ"]],
  ["trim", " x  y ", "x y"],
  ["letter", "ёж", "ЁЖ"],
  ["extractContact", "Адрес mail@example.org", "mail@example.org"],
  ["prefix", "Луна", "Привет, Луна", "Привет, "],
  ["cut", "Земля", "Зем", "3"],
  ["replaceText", "отчёт сдан", " сдан"],
  ["checklist", "Тест", "План на день\n- [ ] Тест"],
  ["addDays", "2024-02-22", "2024-02-29"],
];
function run(type: string, value: AutomationValue, arg?: string) {
  return runTransform(
    { type, nodeId: "x", version: 1, inputs: {}, config: arg === undefined ? {} : { arg } },
    { value },
  ).value;
}
test("каждая локальная операция имеет пример и не требует модели", () => {
  expect(transformOptions.map((o) => o.type).sort()).toEqual(examples.map(([id]) => id).sort());
  for (const [id, v, result, arg] of examples)
    expect({ id, value: run(id, v, arg) }).toEqual({ id, value: result });
});
test("ограничение размера, числа и ссылки из JSON", () => {
  expect(() => run("jsonField", '{"a":{"kind":"file","version":1,"ref":"doc"}}', "a")).toThrow();
  expect(() => run("jsonField", "{}", "__proto__")).toThrow();
  expect(() => run("plus", 1e308, "1e308")).toThrow();
  expect(() => run("lines", "a,".repeat(5000))).toThrow();
  expect(() => run("take", "1", "-1")).toThrow();
});
test("письмо из локальной папки · русский заголовок и часть text/plain без вложений", () => {
  const subject = Buffer.from("Новая смета").toString("base64");
  const message = [
    `Subject: =?UTF-8?B?${subject}?=`,
    "From: a@example.org",
    'Content-Type: multipart/mixed; boundary="part"',
    "",
    "--part",
    "Content-Type: text/plain",
    "Content-Disposition: attachment",
    "",
    "omit",
    "--part",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: quoted-printable",
    "",
    "=D0=94=D0=B0",
    "--part--",
  ];
  expect(readMail(Buffer.from(message.join("\r\n")))).toMatchObject({
    text: "Да",
    subject: "Новая смета",
    from: "a@example.org",
  });
  expect(() => readMail(Buffer.from("Content-Type: text/html\n\n<img src=x>"))).toThrow();
});
