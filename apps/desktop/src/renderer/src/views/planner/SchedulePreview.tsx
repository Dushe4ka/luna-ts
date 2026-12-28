/** @jsxImportSource react */
import { nextSchedule, type ScheduleRule } from "@luna/protocol";
import { clock, dayLabel } from "./agenda.ts";

export function preview(
  rule: Exclude<ScheduleRule, { type: "event" }>,
  zone: string,
  now: number,
  first?: number | null,
) {
  if (rule.type === "repeat" && !rule.days.length) return "Выберите хотя бы один день недели.";
  if (rule.type !== "cron" && !rule.time) return "Укажите время запуска.";
  if (rule.type === "once" && !rule.date) return "Укажите дату запуска.";
  const times: number[] = [];
  try {
    let at = first ?? nextSchedule(rule, zone, now);
    times.push(at);
    while (rule.type !== "once" && times.length < 3) {
      at = nextSchedule(rule, zone, at);
      times.push(at);
    }
  } catch (error) {
    if (!times.length) return error instanceof Error ? error.message : "Проверьте расписание.";
  }
  return times;
}

export function SchedulePreview({
  times,
  zone,
  now,
}: {
  times: number[] | string;
  zone: string;
  now: number;
}) {
  if (typeof times === "string")
    return (
      <p className="planner-error" role="alert">
        {times}
      </p>
    );
  return (
    <div className="planner-preview">
      <strong>
        {times.length === 1 ? "Ближайший запуск" : "Следующие запуски"} · {zone}
      </strong>
      <ul>
        {times.map((at) => {
          const { name, stamp } = dayLabel(at, now, zone);
          return (
            <li key={at}>
              <span>
                {name}, {stamp}
              </span>
              <b>{clock(at, zone)}</b>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
