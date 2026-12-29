import type { ScheduleRule } from "./planner.ts";

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const START = Date.parse("0001-01-01T00:00Z");
const END = Date.UTC(10000, 0, 1);
// Даты и дни недели григорианского календаря повторяются через 400 лет.
const CALENDAR_CYCLE = (400 * 365 + 97) * DAY;

function checkInstant(at: number): void {
  if (!Number.isSafeInteger(at) || at < START || at >= END) {
    throw new Error("Укажите время в миллисекундах для года от 0001 до 9999.");
  }
}

function zoned(value: number | Temporal.PlainDateTime, zone: string): Temporal.ZonedDateTime {
  // Temporal принимает также смещения и строки ISO с поясом. Здесь нужно имя IANA.
  if (typeof zone !== "string" || zone.length > 80 || !/^[a-z][a-z0-9._+/-]*$/i.test(zone)) {
    throw new Error("Укажите часовой пояс IANA, например Europe/Moscow.");
  }
  try {
    return typeof value === "number"
      ? Temporal.Instant.fromEpochMilliseconds(value).toZonedDateTimeISO(zone)
      : value.toZonedDateTime(zone, { disambiguation: "earlier" });
  } catch {
    throw new Error("Неизвестный часовой пояс IANA.");
  }
}

/** Дата и время в указанном поясе без округления. Прежние точные сроки хранят только минуту и atMs. */
export function scheduleLocal(
  at: number,
  zone: string,
  seconds = false,
): { date: string; time: string } {
  checkInstant(at);
  const local = zoned(at, zone);
  if (local.year < 1 || local.year > 9999) throw new Error("Местная дата вне диапазона.");
  return {
    date: local.toPlainDate().toString(),
    time: local.toPlainTime().toString({ smallestUnit: seconds ? "second" : "minute" }),
  };
}

/** Часы для карточек и правок, включая секунды старых точных напоминаний. */
export function scheduleTime(
  rule: Exclude<ScheduleRule, { type: "cron" | "event" }>,
  zone: string,
): string {
  if (rule.type !== "once" || rule.atMs === undefined) return rule.time;
  return scheduleLocal(rule.atMs, zone, true).time;
}

function parseTime(time: string): { hour: number; minute: number } {
  if (typeof time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    throw new Error("Укажите время в формате ЧЧ:ММ от 00:00 до 23:59.");
  }
  return { hour: Number(time.slice(0, 2)), minute: Number(time.slice(3)) };
}

/** При повторе часа разовое поручение запускается в первое вхождение. */
export function scheduleOnceAt(date: string, time: string, zone: string): number {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith("0000")) {
    throw new Error("Укажите дату в формате ГГГГ-ММ-ДД.");
  }
  let day: Temporal.PlainDate;
  try {
    day = Temporal.PlainDate.from(date);
  } catch {
    throw new Error("Такой даты нет в календаре.");
  }
  const withSeconds = typeof time === "string" && /^\d\d:\d\d:[0-5]\d$/.test(time);
  const requested = day.toPlainDateTime({
    ...parseTime(withSeconds ? time.slice(0, 5) : time),
    second: withSeconds ? Number(time.slice(6)) : 0,
  });
  const local = zoned(requested, zone);
  if (!local.toPlainDateTime().equals(requested)) {
    throw new Error("Это время не существует в выбранном часовом поясе. Выберите другое время.");
  }
  checkInstant(local.epochMilliseconds);
  return local.epochMilliseconds;
}

interface Recurrence {
  hours: number[];
  minutes: number[];
  matches: (day: Date) => boolean;
}

function field(expr: string, name: string, low: number, high: number): number[] {
  const values = new Set<number>();
  for (const item of expr.split(",")) {
    const match = /^(\*|\d{1,2})(?:-(\d{1,2}))?(?:\/(\d{1,2}))?$/.exec(item);
    if (!match || (match[1] === "*" && match[2])) {
      throw new Error(`Проверьте поле «${name}» в cron.`);
    }
    const [, start, end, stride] = match;
    const first = start === "*" ? low : Number(start);
    const last = end ? Number(end) : start === "*" || stride ? high : first;
    const step = Number(stride ?? 1);
    if (first < low || first > last || last > high) {
      throw new Error(
        `В поле «${name}» cron допустимы значения от ${low} до ${high} по возрастанию.`,
      );
    }
    if (step < 1 || step > high - low + 1) {
      throw new Error(`Шаг поля «${name}» cron должен быть от 1 до ${high - low + 1}.`);
    }
    for (let i = first; i <= last; i += step) values.add(i);
  }
  return [...values].sort((a, b) => a - b);
}

function recurrence(rule: Exclude<ScheduleRule, { type: "once" | "event" }>): Recurrence {
  if (rule.type === "repeat") {
    const { days } = rule;
    if (
      !Array.isArray(days) ||
      !days.length ||
      days.length > 7 ||
      days.some((day) => !Number.isInteger(day) || day < 0 || day > 6)
    ) {
      throw new Error("Выберите дни недели от 0 (воскресенье) до 6 (суббота).");
    }
    const { hour, minute } = parseTime(rule.time);
    return { hours: [hour], minutes: [minute], matches: (day) => days.includes(day.getUTCDay()) };
  }

  if (typeof rule.cron !== "string" || rule.cron.length > 100) {
    throw new Error("Выражение cron должно содержать не более 100 символов.");
  }
  const [min, hour, dom, month, dow, extra] = rule.cron.trim().split(/[ \t]+/);
  if (!min || !hour || !dom || !month || !dow || extra !== undefined) {
    throw new Error("Для cron нужно 5 полей, например 0 9 * * 1-5.");
  }
  const minutes = field(min, "минута", 0, 59);
  const hours = field(hour, "час", 0, 23);
  const dates = field(dom, "день месяца", 1, 31);
  const months = field(month, "месяц", 1, 12);
  const weekdays = field(dow, "день недели", 0, 7).map((day) => day % 7);
  const eitherDay = !dom.startsWith("*") && !dow.startsWith("*");
  // Если день недели сам по себе достаточен, даже «31 февраля или понедельник» допустимо.
  const monthLengths = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (!eitherDay && !months.some((m) => dates.some((d) => d <= (monthLengths[m - 1] ?? 0)))) {
    throw new Error("В выбранных месяцах нет такой даты. Проверьте cron.");
  }
  return {
    hours,
    minutes,
    matches(day) {
      if (!months.includes(day.getUTCMonth() + 1)) return false;
      const date = dates.includes(day.getUTCDate());
      const weekday = weekdays.includes(day.getUTCDay());
      return eitherDay ? date || weekday : date && weekday;
    },
  };
}

/** Ищем по местному календарю в полуинтервале с постоянным смещением. */
function firstLocal({ hours, minutes, matches }: Recurrence, start: number, stop: number) {
  // UTC-геттеры читают календарные поля независимо от TZ процесса.
  const date = new Date(0);
  for (let day = Math.floor(start / DAY) * DAY; day < stop; day += DAY) {
    date.setTime(day);
    if (!matches(date)) continue;
    const from = Math.ceil((start - day) / MINUTE);
    for (const hour of hours) {
      if (hour * 60 + 59 < from) continue;
      const minute = minutes.find((m) => hour * 60 + m >= from);
      if (minute === undefined) continue;
      const local = day + (hour * 60 + minute) * MINUTE;
      return local < stop ? local : undefined;
    }
  }
  return undefined;
}

/** Первый запуск строго после after (Unix ms). */
export function nextSchedule(rule: ScheduleRule, zone: string, after: number): number {
  checkInstant(after);
  if (rule?.type === "event") {
    const at = after + rule.intervalSeconds * 1000;
    checkInstant(at);
    return at;
  }
  if (!rule || !["once", "repeat", "cron"].includes(rule.type)) {
    throw new Error("Укажите тип расписания.");
  }
  if (rule.type === "once") {
    let at: number;
    if (!("atMs" in rule) || rule.atMs === undefined) {
      at = scheduleOnceAt(rule.date, rule.time, zone);
    } else {
      if (typeof rule.atMs !== "number") {
        throw new Error("Укажите точное время запуска числом в миллисекундах.");
      }
      at = rule.atMs;
      // Точность поля может отличаться у старых карточек. atMs сохраняет и повторное вхождение часа.
      const local = scheduleLocal(at, zone, rule.time.length === 8);
      if (local.date !== rule.date || local.time !== rule.time) {
        throw new Error(
          "Точный момент запуска не совпадает с датой и временем в выбранном часовом поясе.",
        );
      }
    }
    if (at <= after) throw new Error("Выберите время в будущем.");
    return at;
  }

  const schedule = recurrence(rule);
  // Два дня покрывают разницу смещений на границах календарного цикла.
  const limit = Math.min(END, after + CALENDAR_CYCLE + 2 * DAY);
  let cursor = zoned(after + 1, zone);
  // Между сменами смещения местное время линейно. Обходим интервалы по UTC:
  // пропуск часа не создаёт запуск, а повтор часа даёт два разных момента.
  while (cursor.epochMilliseconds < limit) {
    const transition = cursor.getTimeZoneTransition("next");
    const offset = cursor.offsetNanoseconds / 1_000_000;
    const start = Math.max(START, cursor.epochMilliseconds + offset);
    const stop = Math.min(END, Math.min(limit, transition?.epochMilliseconds ?? limit) + offset);
    const local = firstLocal(schedule, start, stop);
    if (local !== undefined) return local - offset;
    if (!transition) break;
    cursor = transition;
  }
  throw new Error("Нет подходящей даты и времени для следующего запуска. Проверьте расписание.");
}

/** Первый срок «Каждые» строго после after. Точка отсчёта может быть предыдущим плановым сроком. */
export function nextInterval(anchor: number, seconds: number, after = anchor): number {
  checkInstant(anchor);
  checkInstant(after);
  if (!Number.isSafeInteger(seconds) || seconds < 1) {
    throw new Error("Укажите интервал в целых положительных секундах.");
  }
  const period = seconds * 1000;
  const elapsed = Math.max(0, after - anchor);
  const at = anchor + (Math.floor(elapsed / period) + 1) * period;
  checkInstant(at);
  return at;
}
