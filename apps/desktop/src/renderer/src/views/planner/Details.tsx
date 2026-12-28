/** @jsxImportSource react */
import type { LunaClient } from "@luna/client";
import { type ScheduledTask, type ScheduleRun, scheduleTime } from "@luna/protocol";
import { useEffect, useId, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog.tsx";
import { Icon } from "../../components/Icon.tsx";
import { PlanIcon } from "./AgendaList.tsx";
import {
  afterApproval,
  clock,
  dayLabel,
  eventStatus,
  frequency,
  results,
  webEvent,
} from "./agenda.ts";
import {
  deliveryReport,
  external,
  local,
  recipientLabel,
  scheduleAccess,
  scheduleProfile,
} from "./delivery.ts";
import {
  EventHint,
  EventProbe,
  EventSummary,
  noWeb,
  type RuleField,
  type WebAccess,
} from "./EventView.tsx";
import { preview, SchedulePreview } from "./SchedulePreview.tsx";

// Пустая проверка сдвигает срок без SSE. После него в «Когда» остаётся интервал.
function NextEventCheck({ at, now }: { at: number; now: number }) {
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    // Для далёких сроков достаточно общих часов планировщика с шагом 30 с.
    if (at <= now || at - now > 60_000) return;
    const timer = window.setTimeout(() => setExpired(true), at - Date.now());
    return () => window.clearTimeout(timer);
  }, [at, now]);
  if (expired || at <= now) return null;
  return (
    <p>
      Следующая проверка · {dayLabel(at, now).name}, {clock(at)}
    </p>
  );
}

export function Details({
  openWorkflow,
  client,
  task,
  visible,
  webAccess,
  recipient,
  now,
  busy,
  launch,
  change,
  remove,
  onOpenChat,
  edit,
}: {
  openWorkflow?: (() => void) | undefined;
  client: LunaClient;
  task: ScheduledTask;
  recipient: string | undefined;
  visible: boolean;
  webAccess: WebAccess;
  now: number;
  busy: boolean;
  launch: ScheduleRun | "accepted" | null;
  change: (action: "pause" | "resume" | "approve" | "run") => void;
  remove: () => void;
  edit: (field?: RuleField) => void;
  onOpenChat: (id: string) => void;
}) {
  const { rule, state, zone } = task;
  const disabled = busy || task.running;
  const reminder = task.kind === "reminder";
  const hintId = useId();
  const modelHint =
    rule.type === "event" && rule.condition.type === "semantic" ? hintId : undefined;
  const needsRecipient = task.origin === "telegram" || (reminder && task.delivery === "telegram");
  const unavailable = !!task.deliveryIssue || (external(task.delivery) && !recipient);
  const access = webEvent(rule) ? webAccess : "allowed";
  const blocked = access !== "allowed";
  const time = "time" in rule ? scheduleTime(rule, zone) : null;
  const times =
    rule.type !== "event" && ((state === "active" && task.nextAt !== null) || state === "draft")
      ? preview(rule, zone, now, state === "draft" ? null : task.nextAt)
      : null;
  return (
    <div className="planner-body">
      <div>
        <p className="planner-muted">
          {reminder ? "Напоминание" : "Поручение агенту"} ·{" "}
          {rule.type === "event"
            ? eventStatus(task)
            : task.running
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
        {rule.type === "event" ? (
          <EventSummary
            rule={rule}
            text={task.text}
            edit={disabled || state === "done" ? undefined : edit}
          />
        ) : (
          <p className="planner-text">{task.text}</p>
        )}
      </div>
      <p className="planner-muted">
        {scheduleProfile(task.profile, visible)} · {task.project}
        <br />
        {(!reminder || rule.type !== "event") && (
          <>{reminder ? "Без обращения к модели" : scheduleAccess(task.access, visible)} · </>
        )}
        {recipientLabel(task.delivery, visible)}
        {recipient && ` · ${recipient}`}
        {local(task.delivery) && task.notify && " · С уведомлением"}
      </p>
      {rule.type === "event" && <EventHint rule={rule} reminder={reminder} id={hintId} />}
      {task.deliveryIssue === "revoked" && (
        <p className="planner-error" role="status">
          Доступ отозван. Выберите получателя в настройках поручения.
        </p>
      )}
      {rule.type === "event" ? (
        access === "blocked" ? (
          <p role="status" className="planner-error">
            {noWeb}
          </p>
        ) : (
          <>
            {rule.source.type !== "signal" && state === "active" && task.nextAt !== null && (
              <NextEventCheck key={task.nextAt} at={task.nextAt} now={now} />
            )}
            <EventProbe
              client={client}
              sessionId={task.sessionId}
              rule={rule}
              hintId={hintId}
              disabled={busy || blocked}
            />
          </>
        )
      ) : task.draftDelayMs ? (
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
      {rule.type !== "event" && (
        <p className="planner-muted">
          Если компьютер спал,{" "}
          {task.miss === "skip" ? "пропущу запуск." : "выполню один раз после пробуждения."}
        </p>
      )}
      {launch && (
        <p role="status" data-tone={launch === "accepted" ? "running" : launch.status}>
          {rule.type === "event" ? "Проверка запрошена. " : "Задача запущена. "}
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
      {(state === "active" || state === "paused") &&
        access !== "blocked" &&
        (rule.type !== "event" || rule.source.type !== "signal") && (
          <>
            {rule.type === "event" && (
              <p className="planner-muted">
                Проверить сейчас — найти изменения с прошлой проверки. При совпадении правило
                сработает.
              </p>
            )}
            <button
              type="button"
              className="btn btn--primary"
              disabled={disabled || blocked || (needsRecipient && unavailable)}
              aria-describedby={modelHint}
              onClick={() => change("run")}
            >
              <PlanIcon name="play" />
              {task.running
                ? "Выполняю…"
                : rule.type === "event"
                  ? "Проверить сейчас"
                  : "Запустить сейчас"}
            </button>
          </>
        )}
      {openWorkflow && (
        <button className="btn" type="button" disabled={busy} onClick={openWorkflow}>
          Открыть схему
        </button>
      )}
      <div className="planner-actions">
        {state === "draft" ? (
          <button
            type="button"
            disabled={disabled || blocked || unavailable || typeof times === "string"}
            aria-describedby={modelHint}
            className="btn btn--primary"
            onClick={() => change("approve")}
          >
            Подтвердить
          </button>
        ) : state === "done" ? (
          <button type="button" disabled={disabled} className="btn" onClick={() => edit()}>
            Запланировать снова
          </button>
        ) : (
          <button
            type="button"
            disabled={disabled || (state === "paused" && (blocked || unavailable))}
            aria-describedby={state === "paused" ? modelHint : undefined}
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
