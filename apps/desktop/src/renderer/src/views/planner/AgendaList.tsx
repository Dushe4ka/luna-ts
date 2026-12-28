/** @jsxImportSource react */
import type { PlannerData, ScheduledTask } from "@luna/protocol";
import { useMemo } from "react";
import { Icon } from "../../components/Icon.tsx";
import {
  agenda,
  clock,
  dayLabel,
  type Entry,
  eventStatus,
  type Tab,
  tabs,
  webEvent,
} from "./agenda.ts";
import { type Recipient, recipientLabel, runDelivery } from "./delivery.ts";
import { EventHint, type WebAccess } from "./EventView.tsx";

const paths = {
  pause: "M8 5v14m8-14v14",
  event: "M14 2 4 14h7l-1 8 10-12h-7l1-8Z",
  play: "M6 4v16l14-8z",
  next: "m9 5 7 7-7 7",
  repeat: "m16 2 4 4-4 4M20 6H9a5 5 0 0 0-5 5m4 11-4-4 4-4m-4 4h11a5 5 0 0 0 5-5",
  timer: "M9 2h6m3 5 2-2M12 9v4l2 1M20 13a8 8 0 1 1-16 0 8 8 0 1 1 16 0",
  history: "M3 4v5h5m-5 0a9 9 0 1 1 1 8m8-10v5l3 2",
};
export function PlanIcon({ name }: { name: keyof typeof paths }) {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  );
}

function mark(item: Entry["item"]) {
  if ("status" in item) {
    if (item.status === "ok") return <Icon name="check" />;
    if (item.status === "running") return <PlanIcon name="play" />;
    return <Icon name="alert" />;
  }
  if (item.state === "paused") return <PlanIcon name="pause" />;
  if (item.rule.type === "event") return <PlanIcon name="event" />;
  return <PlanIcon name={item.rule.type === "once" ? "timer" : "repeat"} />;
}

type Props = {
  data: PlannerData;
  tab: Tab;
  query: string;
  recipient: Recipient;
  visible: boolean;
  webAccess: WebAccess;
  now: number;
  selected: string | undefined;
  busy: boolean;
  onTab: (tab: Tab) => void;
  onClear: () => void;
  onSelect: (item: Entry["item"]) => void;
  onToggle: (task: ScheduledTask) => void;
};

export function AgendaList({
  data,
  tab,
  query,
  recipient,
  visible,
  webAccess,
  now,
  selected,
  busy,
  onTab,
  onClear,
  onSelect,
  onToggle,
}: Props) {
  const { counts, groups, total } = useMemo(
    () => agenda(data, tab, query, recipient),
    [data, tab, query, recipient],
  );
  return (
    <>
      <nav className="planner-tabs" aria-label="Группы задач">
        {(Object.keys(tabs) as Tab[]).map((key) => (
          <button
            type="button"
            key={key}
            aria-pressed={tab === key}
            onClick={() => onTab(key)}
            aria-label={key === "history" ? "История запусков" : undefined}
          >
            {key === "history" ? (
              <>
                <PlanIcon name="history" />
                <span>{tabs[key]}</span>
              </>
            ) : (
              <>
                {tabs[key]} <span>{counts[key]}</span>
              </>
            )}
          </button>
        ))}
      </nav>
      <span className="visually-hidden" role="status">
        {query.trim() || recipient !== "all" ? `Найдено — ${total}` : ""}
      </span>
      {Array.from(groups, ([key, rows]) => {
        const at = rows[0]?.at;
        const date = at == null ? null : dayLabel(at, now);
        return (
          <section key={key}>
            <h2 className="planner-day">
              {date ? (
                <>
                  {date.name}
                  <span> · {date.stamp}</span>
                </>
              ) : (
                key
              )}
            </h2>
            {rows.map(({ item, at, label }) => {
              const task = "state" in item ? item : null;
              const paused = task?.state === "paused";
              const resumeHint =
                paused && task.rule.type === "event" && task.rule.condition.type === "semantic"
                  ? `resume-event-${task.id}`
                  : undefined;
              const access = task && webEvent(task.rule) ? webAccess : "allowed";
              const toggle = `${paused ? "Возобновить" : "Приостановить"} · ${item.title}`;
              const tone = "status" in item ? item.status : paused ? "paused" : item.rule.type;
              return (
                <div key={item.id} className="planner-row" data-selected={item.id === selected}>
                  <button className="planner-open" type="button" onClick={() => onSelect(item)}>
                    <span className="planner-mark" data-tone={tone}>
                      {mark(item)}
                    </span>
                    <span className="planner-name">
                      <strong>{item.title}</strong>
                      <small>
                        {item.project} · {label} ·{" "}
                        {recipientLabel(
                          "state" in item ? item.delivery : runDelivery(item),
                          visible,
                        )}
                        {task?.deliveryIssue === "revoked" && " · Выберите получателя"}
                        {access === "blocked" && " · Веб недоступен"}
                      </small>
                      {resumeHint && task?.rule.type === "event" && (
                        <EventHint
                          rule={task.rule}
                          reminder={task.kind === "reminder"}
                          id={resumeHint}
                        />
                      )}
                    </span>
                    <span className="planner-time">
                      {task?.rule.type === "event"
                        ? eventStatus(task)
                        : at !== null
                          ? clock(at)
                          : paused
                            ? "На паузе"
                            : task?.state === "draft"
                              ? "Черновик"
                              : ""}
                    </span>
                  </button>
                  {task && (paused || task.state === "active") && (
                    <button
                      type="button"
                      disabled={
                        busy ||
                        task.running ||
                        (paused && (!!task.deliveryIssue || access !== "allowed"))
                      }
                      className="planner-button"
                      title={toggle}
                      aria-label={toggle}
                      aria-describedby={resumeHint}
                      onClick={() => onToggle(task)}
                    >
                      <PlanIcon name={paused ? "play" : "pause"} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="planner-button planner-next"
                    onClick={() => onSelect(item)}
                    aria-label={`Подробнее · ${item.title}`}
                  >
                    <PlanIcon name="next" />
                  </button>
                </div>
              );
            })}
          </section>
        );
      })}
      {!total && (
        <div className="planner-empty">
          {query.trim() || recipient !== "all" ? (
            <>
              <Icon name="search" />
              Совпадений нет. Измените фильтры или выберите другую вкладку.
              <button type="button" className="link" onClick={onClear}>
                {recipient === "all" ? "Очистить поиск" : "Сбросить фильтры"}
              </button>
            </>
          ) : (
            <>
              <Icon name="calendar" />
              {tab === "history"
                ? "Здесь появятся результаты запусков."
                : tab === "event"
                  ? "Создайте задачу, чтобы реагировать на изменения файлов или сигналы."
                  : tab === "paused"
                    ? "Нет задач на паузе."
                    : "В этом разделе пока нет задач."}
            </>
          )}
        </div>
      )}
    </>
  );
}
