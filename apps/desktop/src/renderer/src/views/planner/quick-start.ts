import { type ScheduleInput, type ScheduleRule, scheduleLocal } from "@luna/protocol";
import { days, week } from "./agenda.ts";

type QuickTemplate = {
  id: string;
  title: string;
  description: string;
  phrase: string;
  online: boolean;
  input: ScheduleInput;
};

type Task = Pick<ScheduleInput, "title" | "text" | "rule"> & {
  kind: NonNullable<ScheduleInput["kind"]>;
};

function draft(zone: string, task: Task, telegram = false): ScheduleInput {
  return {
    ...task,
    zone,
    miss: task.rule.type === "event" ? "skip" : "once",
    notify: !telegram,
    delivery: telegram ? "telegram" : "local",
  };
}

function today(now: number, zone: string) {
  return Temporal.PlainDate.from(scheduleLocal(now, zone).date);
}

/** Выбор шаблона отдаёт готовый черновик. Фраза нужна лишь для редактирования. */
export function quickTemplates(now: number, zone: string, offline = false): QuickTemplate[] {
  const tomorrow = today(now, zone).add({ days: 1 }).toString();
  const feed = "https://openai.com/news/rss.xml";
  const templates: Array<Omit<QuickTemplate, "input"> & Task> = [
    {
      id: "frost",
      title: "Прогрев машины",
      description: "Если ночью в Пскове были заморозки",
      phrase:
        "Каждый день в 07:00 проверяй погоду в Пскове. Если ночью было ниже 0 °C, напомни выйти пораньше и прогреть машину.",
      online: true,
      kind: "agent",
      text: "Проверь ночную температуру в Пскове по данным Гидрометцентра России. Только если она опускалась ниже 0 °C, напомни выйти пораньше и прогреть машину.",
      rule: { type: "repeat", days: [...week], time: "07:00" },
    },
    {
      id: "site",
      title: "Новые модели OpenAI",
      description: "Узнать о релизе из официальной ленты",
      phrase: `Каждые 15 минут проверяй ленту OpenAI ${feed}. Когда выйдет новая модель, пришли её название и ссылку на публикацию.`,
      online: true,
      kind: "reminder",
      text: "Вышла новая модель OpenAI.",
      rule: {
        type: "event",
        intervalSeconds: 900,
        source: { type: "web", mode: "posts", url: feed },
        condition: {
          type: "semantic",
          text: "Новая модель OpenAI уже доступна пользователям или через API. Пропускай слухи, планы и обзоры старых моделей.",
        },
      },
    },
    {
      id: "files",
      title: "Новые договоры",
      description: "Найти срок оплаты в PDF",
      phrase:
        "Если в папке проекта «Входящие» появится PDF с договором, найди срок оплаты и укажи страницу.",
      online: false,
      kind: "agent",
      text: "Найди срок оплаты в новом договоре и укажи страницу документа.",
      rule: {
        type: "event",
        intervalSeconds: 60,
        source: {
          type: "file",
          folder: "Входящие",
          pattern: "*.pdf",
          event: "created",
          recursive: false,
        },
        condition: { type: "semantic", text: "В документе есть договор со сроком оплаты." },
      },
    },
    {
      id: "time",
      title: "Перерыв на кофе",
      description: "Разовое напоминание",
      phrase: "Завтра в 11:00 напомни сделать перерыв на кофе.",
      online: false,
      kind: "reminder",
      text: "Пора сделать перерыв на кофе.",
      rule: { type: "once", date: tomorrow, time: "11:00" },
    },
    {
      id: "brief",
      title: "Сводка по проекту",
      description: "Отчёт каждый будний день",
      phrase: "По будням в 18:00 собери краткий отчёт по проекту за день.",
      online: false,
      kind: "agent",
      text: "Собери краткий отчёт о работе над проектом за день.",
      rule: { type: "repeat", days: week.slice(0, 5), time: "18:00" },
    },
    {
      id: "signal",
      title: "Новая заявка",
      description: "Уведомление по сигналу",
      phrase: "Когда поступит сигнал «Новая заявка», сообщи мне в чат Luna.",
      online: false,
      kind: "reminder",
      text: "Поступила новая заявка.",
      rule: {
        type: "event",
        intervalSeconds: 60,
        source: { type: "signal", name: "Новая заявка" },
        condition: { type: "always" },
      },
    },
  ];
  return templates
    .filter(({ online }) => !offline || !online)
    .map(({ id, description, phrase, online, ...task }) => ({
      id,
      title: task.title,
      description,
      phrase,
      online,
      input: draft(zone, task),
    }));
}

const weekday = ["воскресенье", "понедельник", "вторник", "среду", "четверг", "пятницу", "субботу"];
const weekly = [
  "воскресеньям",
  "понедельникам",
  "вторникам",
  "средам",
  "четвергам",
  "пятницам",
  "субботам",
];
const short = days.map((day) => day.toLowerCase());

function repeatDays(when: string): number[] | null {
  if (when === "каждый день" || when === "ежедневно") return [...week];
  if (when === "по будням") return week.slice(0, 5);
  if (when === "по выходным") return week.slice(5);
  const match = /^(по|каждый|каждую|каждое) (.+)$/u.exec(when);
  if (!match?.[2]) return null;
  const forms = match[1] === "по" ? weekly : weekday;
  const selected = match[2]
    .split(/(?:, *| и )(?:по )?/u)
    .map((word) => (word.length === 2 ? short.indexOf(word) : forms.indexOf(word)));
  if (selected.includes(-1) || new Set(selected).size !== selected.length) return null;
  return week.filter((day) => selected.includes(day));
}

function calendarRule(when: string, time: string, now: number, zone: string): ScheduleRule | null {
  const date = today(now, zone);
  const selected = repeatDays(when);
  if (selected) return { type: "repeat", days: selected, time };

  let offset = ["сегодня", "завтра", "послезавтра"].indexOf(when);
  if (offset < 0) {
    const name = /^во? (.+)$/u.exec(when)?.[1];
    if (!name) return null;
    const day = weekday.indexOf(name);
    if (day < 0) return null;
    offset = (day + 7 - date.dayOfWeek) % 7;
  }
  const target = date.add({ days: offset });
  // Для разовой фразы не выбираем за пользователя одно из двух вхождений часа.
  const instant = target.toPlainDateTime(time).toZonedDateTime(zone, { disambiguation: "reject" });
  if (instant.epochMilliseconds <= now || target.year > 9999) return null;
  return { type: "once", date: target.toString(), time };
}

const reminder = /^(?:напомни(?:те)?|напоминай)(?: мне)? /iu;
// После «напомни [мне]» принимаем тему или действие, не угадывая адресата по имени.
const reminderBody = /^(?:(?:о|об|обо|про) .+|(?:не )?[а-яё]+(?:ть|ти|чь)(?:ся)?(?: |$))/iu;
const agent = /^(?:собери|подготовь|составь|сделай|проверь|проанализируй|найди|изучи) /iu;
const recipient = /^в (?:telegram|телеграмм?|тг) /iu;
const send = / и (?:отправь|пришли)(?: (?:его|её|ее))?(?: мне)? в (?:telegram|телеграмм?|тг)$/iu;

// Допускаем только одну часть фразы без второго срока, условий и других адресатов.
const extraClause =
  /(?:^| )(?:и|или|а|но|если|когда|при|как только|пока|кроме|за исключением|исключая|иначе|напомни\p{L}*|напоминай)(?: |$)/iu;
const timing =
  /(?:^| )(?:через|спустя|до|после|к|в течение|сегодня|(?:после)?завтра|кажд\p{L}*|еже\p{L}+но|по будням|по выходным|раз в|утром|вечером|дн[её]м|ночью|полдень|полночь|по (?:\p{L}+ )?времени|мск|utc|gmt)(?: |$)/iu;
const destination =
  /(?:^| )(?:telegram|телеграм\p{L}*|тг|в чат|в luna|на почту|по почте|отправь|пришли)(?: |$)/iu;

function action(body: string, rule: ScheduleRule, zone: string): ScheduleInput | null {
  const remind = reminder.test(body);
  const task = body.replace(reminder, "");
  const route = remind ? recipient : send;
  const content = task.replace(route, "");
  if (!(remind ? reminderBody : agent).test(content)) return null;
  if (
    !/^\p{L}[\p{L} «»"'-]*$/u.test(content) ||
    extraClause.test(content) ||
    timing.test(content) ||
    destination.test(content)
  )
    return null;
  const words = content.toLowerCase().split(" ");
  if (words.some((word) => weekday.includes(word) || weekly.includes(word) || short.includes(word)))
    return null;

  const text = content.charAt(0).toUpperCase() + content.slice(1);
  const kind = remind ? "reminder" : "agent";
  return draft(zone, { kind, title: text.slice(0, 100).trimEnd(), text, rule }, content !== task);
}

/** Узкая грамматика с одним сроком. Не обращается к провайдеру и не подбирает шаблон. */
export function parseQuickSchedule(
  phrase: string,
  now: number,
  zone: string,
): ScheduleInput | null {
  if (phrase.length > 1000 || /[\r\n]/u.test(phrase)) return null;
  const line = phrase.trim().replace(/\s+/gu, " ").replace(/[.!]$/u, "");
  // «Напомни [мне] [в Telegram] через …» и «Через … напомни …» дают одно действие.
  let prefix = line.match(reminder)?.[0] ?? "";
  if (prefix) prefix += line.slice(prefix.length).match(recipient)?.[0] ?? "";
  const rest = line.slice(prefix.length);
  const delay = /^через ([1-9]\d*) (минут(?:у|ы)?|секунд(?:у|ы)?),? (.+)$/iu.exec(rest);
  try {
    if (delay?.[2] && delay[3]) {
      const atMs = now + Number(delay[1]) * (/^мин/iu.test(delay[2]) ? 60_000 : 1000);
      if (atMs <= 0) return null;
      const rule = { type: "once", atMs, ...scheduleLocal(atMs, zone, true) } as const;
      return action(prefix + delay[3], rule, zone);
    }
    const clock = /^(.+?) в ((?:[01]?\d|2[0-3]):[0-5]\d),? (.+)$/iu.exec(rest);
    if (!clock?.[1] || !clock[2] || !clock[3]) return null;
    const rule = calendarRule(clock[1].toLowerCase(), clock[2].padStart(5, "0"), now, zone);
    return rule && action(prefix + clock[3], rule, zone);
  } catch {
    // Неизвестный пояс, несуществующее время или выход за пределы календаря.
    return null;
  }
}
