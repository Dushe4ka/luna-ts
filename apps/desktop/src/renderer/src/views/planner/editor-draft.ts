import {
  type EventRule,
  type ScheduleDelivery,
  type ScheduledTask,
  type ScheduleInput,
  type ScheduleRule,
  scheduleTime,
} from "@luna/protocol";
import { week } from "./agenda.ts";
import type { ChatSelection } from "./ChatTarget.tsx";

export function newEvent(type: EventRule["source"]["type"] = "file"): EventRule {
  const source: EventRule["source"] =
    type === "file"
      ? { type, folder: ".", pattern: "*", event: "written", recursive: false }
      : type === "web"
        ? { type, url: "", mode: "posts" }
        : { type, name: "" };
  return {
    type: "event",
    source,
    intervalSeconds: type === "web" ? 900 : 60,
    condition: { type: "always" },
  };
}

export const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

export type EditorDraft = {
  kind: ScheduleInput["kind"];
  title: string;
  text: string;
  zone: string;
  miss: ScheduleInput["miss"];
  notify: boolean;
  selection: ChatSelection | null;
  choice: { delivery: ScheduleDelivery; binding: string | undefined } | null;
  type: ScheduleRule["type"];
  eventRule: EventRule;
  sources: Partial<Record<EventRule["source"]["type"], EventRule>>;
  alternate: EventRule["condition"];
  selected: number[];
  date: string;
  time: string;
  cron: string;
  suggestion: ScheduleInput | null;
  quickDelay: number | undefined;
  needsWeb: boolean;
  touched: boolean;
  phrase: string;
};

// Новый способ ввода меняет весь набор полей сразу. Не переносим привязку или
// скрытое условие из предыдущей задачи. Исходное задание редактируется отдельно.
export function editorDraft(
  now: number,
  task: ScheduledTask | null,
  startWithEvent: boolean,
  suggestion: ScheduleInput | null = null,
): EditorDraft {
  const input = task ?? suggestion;
  const rule = input?.rule;
  const zone = input?.zone ?? localZone;
  const eventRule = rule?.type === "event" ? rule : newEvent();
  return {
    kind: input?.kind,
    title: input?.title ?? "",
    text: input?.text ?? "",
    zone,
    miss: input?.miss ?? "once",
    notify: input?.notify ?? true,
    selection: null,
    choice: suggestion ? { delivery: suggestion.delivery ?? "local", binding: undefined } : null,
    type: rule?.type ?? (startWithEvent ? "event" : "repeat"),
    eventRule,
    sources: {},
    alternate:
      eventRule.condition.type === "semantic" ? { type: "always" } : { type: "semantic", text: "" },
    selected: rule?.type === "repeat" ? rule.days : week.slice(0, 5),
    date:
      rule?.type === "once" && task?.state !== "done"
        ? rule.date
        : Temporal.Instant.fromEpochMilliseconds(now)
            .toZonedDateTimeISO(zone)
            .toPlainDate()
            .add({ days: 1 })
            .toString(),
    time: rule && "time" in rule ? scheduleTime(rule, zone) : "09:00",
    cron: rule?.type === "cron" ? rule.cron : "0 9 * * 1-5",
    phrase: "",
    quickDelay: undefined,
    suggestion,
    needsWeb: false,
    touched: false,
  };
}
