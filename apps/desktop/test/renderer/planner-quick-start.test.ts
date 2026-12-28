import { expect, test } from "bun:test";
import { nextSchedule, ScheduleInput } from "@luna/protocol";
import {
  parseQuickSchedule,
  quickTemplates,
} from "../../src/renderer/src/views/planner/quick-start.ts";

const zone = "Europe/Moscow";
const now = Date.parse("2026-12-31T22:37:56.123Z"); // В Москве уже пятница, 1 января.
const parse = (phrase: string) => parseQuickSchedule(phrase, now, zone);

test("шаблоны дают самостоятельные локальные черновики без модели и привязки", () => {
  const all = quickTemplates(now, zone);
  expect(all.map((t) => t.id)).toEqual(["frost", "site", "files", "time", "brief", "signal"]);
  expect(all.filter((t) => t.online).map((t) => t.id)).toEqual(["frost", "site"]);
  expect(quickTemplates(now, zone, true).map((t) => t.id)).toEqual([
    "files",
    "time",
    "brief",
    "signal",
  ]);
  for (const { title, description, phrase, input } of all) {
    expect(description.trim()).toBeTruthy();
    expect(phrase.trim()).toBeTruthy();
    expect(ScheduleInput.parse(input)).toEqual(input);
    expect(input).toMatchObject({ title, zone, delivery: "local", notify: true });
    expect(input).not.toHaveProperty("expectedBinding");
    expect(nextSchedule(input.rule, zone, now)).toBeGreaterThan(now);
  }
  const byId = Object.fromEntries(all.map((t) => [t.id, t.input]));
  expect(byId.frost).toMatchObject({
    kind: "agent",
    rule: { type: "repeat", days: [1, 2, 3, 4, 5, 6, 0], time: "07:00" },
  });
  expect(byId.frost?.text).toMatch(/Пскове.*ниже 0/);
  expect(byId.site).toMatchObject({
    kind: "reminder",
    rule: {
      type: "event",
      intervalSeconds: 900,
      source: { type: "web", mode: "posts", url: "https://openai.com/news/rss.xml" },
      condition: { type: "semantic" },
    },
  });
  expect(byId.files).toMatchObject({
    kind: "agent",
    rule: {
      type: "event",
      intervalSeconds: 60,
      source: {
        type: "file",
        event: "created",
        folder: "Входящие",
        pattern: "*.pdf",
        recursive: false,
      },
      condition: { type: "semantic" },
    },
  });
  expect(byId.time).toMatchObject({
    kind: "reminder",
    rule: { type: "once", date: "2027-01-02", time: "11:00" },
  });
  expect(byId.brief).toMatchObject({
    kind: "agent",
    rule: { type: "repeat", days: [1, 2, 3, 4, 5], time: "18:00" },
  });
  expect(byId.signal).toMatchObject({
    kind: "reminder",
    rule: {
      type: "event",
      source: { type: "signal", name: "Новая заявка" },
      condition: { type: "always" },
      intervalSeconds: 60,
    },
  });
});

test("сложные фразы шаблонов не подменяют локальный разбор", () => {
  for (const { id, phrase } of quickTemplates(now, zone)) {
    if (id === "time" || id === "brief") continue;
    expect(parse(phrase), id).toBeNull();
  }
  expect(parse("Напомни завтра в 09:00 забрать заказ")).toMatchObject({
    kind: "reminder",
    text: "Забрать заказ",
    rule: { type: "once", date: "2027-01-02", time: "09:00" },
  });
  expect(parse("по будням в 9:00 собери сводку")).toMatchObject({
    kind: "agent",
    delivery: "local",
    text: "Собери сводку",
    rule: { type: "repeat", days: [1, 2, 3, 4, 5], time: "09:00" },
  });
});

test("содержание и время берутся из фразы, даже если слова совпадают с другими шаблонами", () => {
  expect(parse("Завтра в 11:00 напомни сделать перерыв на кофе")).toMatchObject({
    kind: "reminder",
    delivery: "local",
    zone,
    rule: { type: "once", date: "2027-01-02", time: "11:00" },
  });
  const car = parse("Каждый день в 07:00 напомни прогреть машину");
  expect(car).toMatchObject({
    kind: "reminder",
    rule: { type: "repeat", time: "07:00", days: [1, 2, 3, 4, 5, 6, 0] },
  });
  expect(car?.text).toMatch(/прогреть машину/i);
  expect(car?.text).not.toContain("Псков");
  expect(parse("  по БУДНЯМ в 9:00   собери сводку по PDF за вчера. ")).toMatchObject({
    kind: "agent",
    text: "Собери сводку по PDF за вчера",
    rule: { type: "repeat", time: "09:00", days: [1, 2, 3, 4, 5] },
  });
  const custom = parse("Сегодня в 8:05 напомни купить кофе для Олега");
  expect(custom?.title).toContain("кофе для Олега");
  expect(custom?.text).toContain("кофе для Олега");
  expect(custom?.rule).toEqual({ type: "once", date: "2027-01-01", time: "08:05" });
});

test("разовый день недели отличается от регулярного списка, воскресенье имеет номер 0", () => {
  expect(parse("Во вторник в 13:20 напомни позвонить")?.rule).toEqual({
    type: "once",
    date: "2027-01-05",
    time: "13:20",
  });
  expect(parse("Каждую среду в 10:00 проверь сборку")?.rule).toEqual({
    type: "repeat",
    days: [3],
    time: "10:00",
  });
  expect(
    parse("По понедельникам, пятницам и воскресеньям в 6:30 напомни полить цветы")?.rule,
  ).toEqual({ type: "repeat", days: [1, 5, 0], time: "06:30" });
  expect(parse("По субботам в 9:05 напоминай о зарядке")?.rule).toEqual({
    type: "repeat",
    days: [6],
    time: "09:05",
  });
});

test("только явный получатель даёт Telegram, адрес выбирает пользователь", () => {
  for (const phrase of [
    "Завтра в 11:00 напомни мне в Telegram сделать перерыв",
    "Напомни в Telegram через 5 минут выключить чайник",
    "По будням в 9:00 собери сводку и отправь её в Телеграм",
  ]) {
    const input = parse(phrase);
    expect(input).toMatchObject({ delivery: "telegram", notify: false });
    expect(input).not.toHaveProperty("expectedBinding");
    expect(input?.text).not.toMatch(/telegram|телеграм/i);
  }
});

test("дополнительные ограничения, чужой адресат и неполное поручение требуют уточнения", () => {
  const phrases = [
    "Завтра в 09:00 напомни позвонить по времени Москвы",
    "Каждый день в 09:00 напомни выпить кофе за исключением выходных",
    "Завтра в 09:00 напомни про воду ежечасно",
    "Завтра в 09:00 напомни Ивану о встрече",
    "По будням в 9:00 собери и отправь в Telegram",
    "Через 5 минут напомни коллеге проверить почту",
    "Завтра в 09:00 проверь сборку еженедельно",
    "Завтра в 09:00 подготовь и пришли мне в Телеграм",
  ];
  expect(phrases.filter((phrase) => parse(phrase) !== null)).toEqual([]);
  expect(parse("Завтра в 09:00 напомни мне о встрече")?.text).toBe("О встрече");
  expect(parse("Завтра в 09:00 напомни позвонить Ивану")?.text).toBe("Позвонить Ивану");
});

test("относительный срок сохраняет миллисекунды и второе вхождение часа", () => {
  const ny = "America/New_York";
  const before = Date.parse("2026-11-01T05:59:55.456Z");
  for (const [phrase, seconds] of [
    ["Через 10 секунд напомни проверить чайник", 10],
    ["Напомни мне через 2 минуты выключить плиту", 120],
    ["Через 1 минуту собери сводку", 60],
  ] as const) {
    const input = parseQuickSchedule(phrase, before, ny);
    if (!input) throw new Error(phrase);
    const atMs = before + seconds * 1000;
    expect(input.rule).toMatchObject({ type: "once", date: "2026-11-01", atMs });
    expect(nextSchedule(input.rule, ny, before)).toBe(atMs);
  }
});

test("завтра идёт по календарю, двусмысленное и пропущенное местное время не угадываются", () => {
  const ny = "America/New_York";
  const spring = Date.parse("2026-03-08T04:30:00Z"); // 7 марта 23:30
  const autumn = Date.parse("2026-10-31T18:00:00Z");
  expect(parseQuickSchedule("Завтра в 2:30 напомни позвонить", spring, ny)).toBeNull();
  expect(parseQuickSchedule("Завтра в 1:30 напомни позвонить", autumn, ny)).toBeNull();
  const rule = { type: "once", date: "2026-03-08", time: "11:00" } as const;
  expect(parseQuickSchedule("Завтра в 11:00 напомни позвонить", spring, ny)?.rule).toEqual(rule);
  expect(quickTemplates(spring, ny).find((t) => t.id === "time")?.input.rule).toEqual(rule);
});

test("без одного точного срока и ясного действия черновика нет", () => {
  for (const phrase of [
    "",
    "кофе",
    "Когда выйдет модель OpenAI, сообщи",
    "В 11:00 напомни про кофе",
    "Завтра напомни выпить воды",
    "Завтра в 11:00 напомни",
    "Завтра в 11:00 кофе",
    "Сегодня в 1:37 напомни позвонить",
    "Завтра в 24:00 напомни позвонить",
    "Каждый день в 7:60 напомни про кофе",
    "Через 0 секунд напомни проверить почту",
    "Через 999999999999999 минут напомни проверить отчёт",
    "Через 2 минуты и 10 секунд напомни выпить воды",
    "Напомни через 2 минуты и 10 секунд выпить воды",
    "Напомни через 10 секунд напомни про воду",
    "Завтра в 11:00 напомни выпить кофе за 5 минут до встречи",
    "Завтра в 11:00 напомни забрать отчёт по московскому времени",
    "Завтра в 11:00 напомни про обед и в полдень про кофе",
    "Завтра в 11:00 напомни сдать отчёт к пятнице",
    "Завтра в 11:00 напомни зайти в Telegram",
    "Напомни через 10 секунд проверить почту спустя час",
    "Завтра в 11:00 напомни выпить кофе раз в час",
    "По будням в 9:00 собери сводку и пришли её на почту",
    "Каждую пятницу в 9:00 проверь погоду и сообщи о заморозках",
    "Если завтра будет мороз, в 7:00 напомни прогреть машину",
    "Каждый день в 07:00 напомни прогреть машину, если холодно",
    "Завтра в 11:00 напомни позвонить когда выйдет модель",
    "Завтра в 11:00 напомни через 5 минут проверить письмо",
    "Через 5 минут напомни завтра в 11:00 позвонить",
    "Каждый день в 07:00 проверь погоду и если мороз напомни про машину",
    "По будням в 9:00 собери сводку до 12:00",
    "Завтра в 8:00 напомни про встречу в пятницу",
    "По пятницам в 9:00 напомни про обед кроме праздников",
    "Завтра в 10:00 напомни позвонить не в Telegram",
    "Завтра в 11:00 напомни написать в Telegram и в Luna",
    "Завтра в 11:00 напомни в 12:00 или в 15:00 позвонить",
  ]) {
    expect(parse(phrase), phrase).toBeNull();
  }
  expect(parseQuickSchedule("Завтра в 9:00 напомни позвонить", now, "Bad/Zone")).toBeNull();
});
