/** @jsxImportSource react */
import { type ScheduledTask, type ScheduleRun, scheduleTime } from "@luna/protocol";
import { useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog.tsx";
import { Icon } from "../../components/Icon.tsx";
import { PlanIcon } from "./AgendaList.tsx";
import { afterApproval, clock, dayLabel, frequency, results } from "./agenda.ts";
import {
  deliveryReport,
  external,
  local,
  recipientLabel,
  scheduleAccess,
  scheduleProfile,
} from "./delivery.ts";
import { preview, SchedulePreview } from "./SchedulePreview.tsx";

export function Details({
  task,
  visible,
  recipient,
  now,
  busy,
  launch,
  change,
  remove,
  onOpenChat,
  edit,
}: {
  task: ScheduledTask;
  recipient: string | undefined;
  visible: boolean;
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
  const needsRecipient = task.origin === "telegram" || (reminder && task.delivery === "telegram");
  const unavailable = !!task.deliveryIssue || (external(task.delivery) && !recipient);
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
        {scheduleProfile(task.profile, visible)} · {task.project}
        <br />
        {reminder ? "Без обращения к модели" : scheduleAccess(task.access, visible)} · Куда ·{" "}
        {recipientLabel(task.delivery, visible)}
        {recipient && ` · ${recipient}`}
        {local(task.delivery) && task.notify && " · С уведомлением"}
      </p>
      {task.deliveryIssue === "revoked" && (
        <p className="planner-error" role="status">
          Доступ отозван. Выберите получателя в настройках поручения.
        </p>
      )}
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
              {launch.deliveries && (
                <>
                  <br />
                  {deliveryReport(launch, visible)}
                </>
              )}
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
          disabled={disabled || (needsRecipient && unavailable)}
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
            disabled={disabled || unavailable || typeof times === "string"}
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
            disabled={disabled || (state === "paused" && unavailable)}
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
  visible,
  recipient,
  busy,
  retry,
  now,
  onOpenChat,
  openTask,
}: {
  run: ScheduleRun;
  visible: boolean;
  recipient: string | undefined;
  busy: boolean;
  retry: ((attempt: number) => void) | undefined;
  now: number;
  onOpenChat: (id: string) => void;
  openTask: (() => void) | undefined;
}) {
  const date = dayLabel(run.at, now);
  const [asking, setAsking] = useState(false);
  const { telegram, attempt } = run.deliveries ?? {};
  return (
    <div className="planner-body">
      <div>
        <strong data-tone={run.status}>{results[run.status]}</strong>
        <h3>{run.title}</h3>
        <p className="planner-muted">
          {date.name}, {date.stamp} · {clock(run.at)}
          <br />
          {scheduleProfile(run.profile, visible)} · {run.project}
        </p>
      </div>
      <p className="planner-text">{run.detail}</p>
      {run.deliveries && <p>{deliveryReport(run, visible)}</p>}
      {retry &&
        recipient &&
        run.status === "ok" &&
        (telegram === "failed" || telegram === "unknown") &&
        attempt !== undefined &&
        attempt > 0 && (
          <>
            <button type="button" className="btn" disabled={busy} onClick={() => setAsking(true)}>
              Повторить доставку в Telegram
            </button>
            {asking && (
              <ConfirmDialog
                title="Отправить результат ещё раз?"
                message={
                  <>
                    <strong style={{ overflowWrap: "anywhere" }}>Telegram · {recipient}</strong>
                    <p>
                      {telegram === "unknown"
                        ? "Telegram уже мог принять сообщение. При повторной отправке возможен дубликат. Задача заново не запустится."
                        : "Луна отправит сохранённый результат в тот же чат без повторного запуска задачи."}
                    </p>
                  </>
                }
                confirmDisabled={busy}
                confirmLabel="Отправить ещё раз"
                onCancel={() => setAsking(false)}
                onConfirm={() => {
                  setAsking(false);
                  retry(attempt);
                }}
              />
            )}
          </>
        )}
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
