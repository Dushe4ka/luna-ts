import { expect, test } from "bun:test";
import { builtinSkills } from "../src/extensions/builtin-skills.ts";

test("каталог содержит от 9 до 12 разных скилов", () => {
  expect(builtinSkills.length).toBeGreaterThanOrEqual(9);
  expect(builtinSkills.length).toBeLessThanOrEqual(12);
  for (const key of ["name", "title", "description", "body"] as const) {
    expect(new Set(builtinSkills.map((skill) => skill[key])).size).toBe(builtinSkills.length);
  }
});

for (const { name, title, description, body } of builtinSkills) {
  test(`${name} — имя совместимо с core, метаданные однострочные, инструкция автономна`, () => {
    expect(name).toMatch(/^luna-[a-z0-9]+(?:-[a-z0-9]+)*$/);
    expect(name.length).toBeLessThanOrEqual(64);
    for (const field of [title, description]) {
      expect(field).toBe(field.trim());
      expect(field).toMatch(/[а-яё]/i);
      expect(field).not.toMatch(/[\p{Cc}\p{Zl}\p{Zp}]/u);
    }
    expect(body).toMatch(/офлайн/i);
    expect(body).not.toMatch(/https?:\/\//i);
    expect(body).toMatch(/^1\. .+\n2\. .+\n3\. .+/m);
    expect(body.length).toBeLessThanOrEqual(100_000);
  });
}

test("ключевые сценарии включают предметные проверки", () => {
  const checks = {
    analysis: /нулевой базе/,
    evidence: /недостаточно данных/,
    pdf: /номер страницы/,
    excel: /сохранённые значения/,
    csv: /переносы внутри поля/,
    "data-quality": /размер группы/,
    reconcile: /повторяющихся ключей/,
    "compare-docs": /перекрёстные ссылки/,
    report: /каждое число из резюме/,
    slides: /между слайдами/,
    logs: /повторные попытки/,
  };
  for (const [suffix, check] of Object.entries(checks)) {
    const skill = builtinSkills.find(({ name }) => name === `luna-${suffix}`);
    expect(skill?.body).toMatch(check);
  }
});
