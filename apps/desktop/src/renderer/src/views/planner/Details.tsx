/** @jsxImportSource react */
import { type ScheduledTask, type ScheduleRun, scheduleTime } from "@luna/protocol";
import { Icon } from "../../components/Icon.tsx";
import { accessLabel } from "../../lib/access.ts";
import { PlanIcon } from "./AgendaList.tsx";
import { afterApproval, clock, dayLabel, frequency, results } from "./agenda.ts";
import { preview, SchedulePreview } from "./SchedulePreview.tsx";

export function Details({
  task,
  now,
  busy,
  launch,
  change,
  remove,
  onOpenChat,
  edit,
}: {
  task: ScheduledTask;
  now: number;
  busy: boolean;
  launch: ScheduleRun | "accepted" | null;
  change: (action: "pause" | "resume" | "approve" | "run") => void;
  remove: () => void;
  edit: () => void;
  onOpenChat: (id: string) => void;
}) {
  const { rule, state, zone } = task;
  const disabled = busy || task.running;
  const reminder = task.kind === "reminder";
  const time = rule.type === "cron" ? null : scheduleTime(rule, zone);
  const times =
    (state === "active" && task.nextAt !== null) || state === "draft"
      ? preview(rule, zone, now, state === "draft" ? null : task.nextAt)
      : null;
  return (
    <div className="planner-body">
      <div>
        <p className="planner-muted">
          {reminder ? "Напоминание" : "Поручение агенту"} ·{" "}
          {task.running
            ? "Выполняется…"
            : state === "draft"
              ? "Ждёт подтверждения"
              : state === "paused"
                ? "На паузе"
                : state === "done"
                  ? "Завершено"
                  : "По расписанию"}
        </p>
        <h3>{task.title}</h3>
        <p className="planner-text">{task.text}</p>
      </div>
      <p className="planner-muted">
        {task.profile} · {task.project}
        <br />
        {reminder ? "Без обращения к модели" : accessLabel(task.access)} ·{" "}
        {task.notify ? "Чат и уведомление" : "Только чат"}
      </p>
      {task.draftDelayMs ? (
        <p>{afterApproval(task.draftDelayMs)}</p>
      ) : (
        <>
          <p>
            {rule.type === "once" ? rule.date : frequency(rule)}
            {time && ` · ${time}`} · {zone}
          </p>
          {times && <SchedulePreview times={times} zone={zone} now={now} />}
        </>
      )}
      <p className="planner-muted">
        Если компьютер спал,{" "}
        {task.miss === "skip" ? "пропущу запуск." : "выполню один раз после пробуждения."}
      </p>
      {launch && (
        <p role="status" data-tone={launch === "accepted" ? "running" : launch.status}>
          Задача запущена.{" "}
          {launch !== "accepted" && (
            <>
              {results[launch.status]} · {clock(launch.at)}
              {launch.detail && (
                <>
                  <br />
                  {launch.detail}
                </>
              )}
            </>
          )}
        </p>
      )}
      {(state === "active" || state === "paused") && (
        <button
          type="button"
          className="btn btn--primary"
          disabled={disabled}
          onClick={() => change("run")}
        >
          <PlanIcon name="play" />
          {task.running ? "Выполняю…" : "Запустить сейчас"}
        </button>
      )}
      <div className="planner-actions">
        {state === "draft" ? (
          <button
            type="button"
            disabled={disabled || typeof times === "string"}
            className="btn btn--primary"
            onClick={() => change("approve")}
          >
            Подтвердить
          </button>
        ) : state === "done" ? (
          <button type="button" disabled={disabled} className="btn" onClick={edit}>
            Запланировать снова
          </button>
        ) : (
          <button
            type="button"
            disabled={disabled}
            className="btn"
            onClick={() => change(state === "paused" ? "resume" : "pause")}
          >
            <PlanIcon name={state === "paused" ? "play" : "pause"} />
            {state === "paused" ? "Возобновить" : "На паузу"}
          </button>
        )}
        <button
          type="button"
          className="planner-button planner-error"
          aria-label="Удалить расписание"
          title="Удалить расписание"
          disabled={disabled}
          onClick={remove}
        >
          <Icon name="trash" />
        </button>
      </div>
      <button
        type="button"
        className="planner-button planner-chat"
        onClick={() => onOpenChat(task.sessionId)}
      >
        <Icon name="chat" />
        Открыть чат
      </button>
    </div>
  );
}

export function Result({
  run,
  now,
  onOpenChat,
  openTask,
}: {
  run: ScheduleRun;
  now: number;
  onOpenChat: (id: string) => void;
  openTask: (() => void) | undefined;
}) {
  const date = dayLabel(run.at, now);
  return (
    <div className="planner-body">
      <div>
        <strong data-tone={run.status}>{results[run.status]}</strong>
        <h3>{run.title}</h3>
        <p className="planner-muted">
          {date.name}, {date.stamp} · {clock(run.at)}
          <br />
          {run.profile} · {run.project}
        </p>
      </div>
      <p className="planner-text">{run.detail}</p>
      <button type="button" className="btn" onClick={() => onOpenChat(run.sessionId)}>
        <Icon name="chat" />
        Перейти в чат
      </button>
      {openTask && (
        <button type="button" className="planner-button" onClick={openTask}>
          Показать поручение
        </button>
      )}
    </div>
  );
}
