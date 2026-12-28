import {
  describeEvent,
  type PlannerData,
  type ScheduledTask,
  type ScheduleRule,
  type ScheduleRun,
} from "@luna/protocol";
import { matchesRecipient, type Recipient, runDelivery } from "./delivery.ts";

export const week = [1, 2, 3, 4, 5, 6, 0];
export const days = ["Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"];
const weekly = [
  "По воскресеньям",
  "По понедельникам",
  "По вторникам",
  "По средам",
  "По четвергам",
  "По пятницам",
  "По субботам",
];

export const results = {
  running: "Выполняется…",
  ok: "Выполнено",
  skipped: "Пропущено",
  error: "Ошибка",
};

export function webEvent(rule: ScheduleRule) {
  return rule.type === "event" && rule.source.type === "web";
}

export function eventStatus(task: ScheduledTask) {
  if (task.running) return results.running;
  if (task.state === "draft") return "Черновик";
  if (task.state === "paused") return "На паузе";
  if (task.state === "done") return "Завершено";
  return task.rule.type === "event" && task.rule.source.type === "signal"
    ? "Ожидает сигнала"
    : "Активно";
}

export function frequency(rule: ScheduleRule): string {
  if (rule.type === "event") {
    const label = describeEvent(rule);
    return rule.condition.type === "csv" ? label.replace(/(\d)\.(\d+%)$/, "$1,$2") : label;
  }
  if (rule.type === "once") return "Один раз";
  if (rule.type === "cron") return `Cron · ${rule.cron}`;
  const selected = week.filter((day) => rule.days.includes(day));
  if (selected.length === 7) return "Каждый день";
  if (selected.join() === "1,2,3,4,5") return "По будням";
  if (selected.join() === "6,0") return "По выходным";
  if (selected.length === 1) return weekly[selected[0] as number] ?? "";
  return selected.map((day) => days[day]).join(", ");
}

export function afterApproval(ms: number) {
  const delay = ms % 60000 === 0 ? `${ms / 60000} мин` : `${(ms / 1000).toLocaleString("ru")} с`;
  return `Через ${delay} после подтверждения`;
}

export function clock(at: number, timeZone?: string) {
  return new Date(at).toLocaleTimeString("ru", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    ...(new Date(at).getUTCSeconds() && { second: "2-digit" }),
  });
}

export function dateKey(at: number, timeZone?: string) {
  return new Date(at).toLocaleDateString("sv-SE", { timeZone });
}

export function dayLabel(at: number, now: number, timeZone?: string) {
  const day = dateKey(at, timeZone);
  const distance = (Date.parse(day) - Date.parse(dateKey(now, timeZone))) / 86400000;
  const date = new Date(at);
  const name =
    distance === 0
      ? "Сегодня"
      : distance === 1
        ? "Завтра"
        : distance === -1
          ? "Вчера"
          : date.toLocaleDateString("ru", { timeZone, weekday: "long" });
  const stamp = date.toLocaleDateString("ru", {
    timeZone,
    day: "numeric",
    month: "long",
    year: day.slice(0, 4) === dateKey(now, timeZone).slice(0, 4) ? undefined : "numeric",
  });
  return { name: name.charAt(0).toUpperCase() + name.slice(1), stamp };
}

export const tabs = {
  all: "Все",
  event: "События",
  repeat: "Периодические",
  once: "Отложенные",
  paused: "На паузе",
  history: "История",
};
export type Tab = keyof typeof tabs;

export type Entry = {
  item: ScheduledTask | ScheduleRun;
  at: number | null;
  label: string;
};

function fold(text: string) {
  return text.toLocaleLowerCase("ru").replaceAll("ё", "е");
}

// Даты списка — в одном локальном поясе. В карточке и редакторе — в поясе правила.
export function agenda(data: PlannerData, tab: Tab, query: string, recipient: Recipient = "all") {
  const words = fold(query).trim().split(/\s+/).filter(Boolean);
  function matches(...fields: (string | undefined)[]) {
    if (!words.length) return true;
    const index = fold(fields.join(" "));
    return words.every((word) => index.includes(word));
  }
  const counts = { all: 0, event: 0, repeat: 0, once: 0, paused: 0 };
  const rows: Entry[] = [];
  for (const task of data.tasks) {
    if (task.state === "done" || !matchesRecipient(recipient, task.delivery)) continue;
    const { rule, state } = task;
    // У события nextAt — момент проверки источника, а не время запуска поручения.
    const at = state === "active" && rule.type !== "event" ? task.nextAt : null;
    const label = frequency(rule);
    if (
      !matches(
        task.title,
        task.project,
        task.profile,
        task.text,
        label,
        "time" in rule ? rule.time : undefined,
        rule.type === "event" && rule.source.type === "web" ? rule.source.url : undefined,
        rule.type === "event" && rule.condition.type === "csv"
          ? `${rule.condition.threshold}%`
          : undefined,
        at === null ? undefined : clock(at),
      )
    )
      continue;
    const group = rule.type === "event" ? "event" : rule.type === "once" ? "once" : "repeat";
    counts.all++;
    if (state === "paused") counts.paused++;
    const grouped = state === "active" || group === "event";
    if (grouped) counts[group]++;
    if (tab === "all" || (tab === "paused" && state === "paused") || (grouped && tab === group))
      rows.push({
        item: task,
        at,
        label: task.running && group !== "event" ? results.running : label,
      });
  }
  if (tab === "history") {
    const tasks = new Map(data.tasks.map((task) => [task.id, task]));
    for (const item of data.history) {
      if (!matchesRecipient(recipient, runDelivery(item))) continue;
      const label = results[item.status];
      if (
        matches(
          item.title,
          item.project,
          item.profile,
          item.detail,
          label,
          clock(item.at),
          tasks.get(item.taskId)?.text,
        )
      )
        rows.push({ item, at: item.at, label });
    }
  }
  function order(row: Entry) {
    if ("state" in row.item && row.item.state === "draft") return -Infinity;
    if ("state" in row.item && row.item.state === "active" && row.item.rule.type === "event")
      return -1;
    return row.at ?? Infinity;
  }
  rows.sort((a, b) => (tab === "history" ? order(b) - order(a) : order(a) - order(b)));
  const groups = new Map<string, Entry[]>();
  for (const row of rows) {
    const key =
      row.at !== null
        ? dateKey(row.at)
        : "state" in row.item && row.item.state === "paused"
          ? "На паузе"
          : "state" in row.item && row.item.state === "draft"
            ? "Ждут подтверждения"
            : "state" in row.item && row.item.rule.type === "event"
              ? "По событию"
              : "Без даты";
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return { counts, groups, total: rows.length };
}
