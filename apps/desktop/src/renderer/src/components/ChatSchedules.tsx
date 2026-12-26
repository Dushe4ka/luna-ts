/** @jsxImportSource react */
import type { LunaClient } from "@luna/client";
import { type ScheduledTask, scheduleTime } from "@luna/protocol";
import { type ReactNode, useEffect, useState } from "react";
import { accessLabel } from "../lib/access.ts";
import { afterApproval, dateKey, frequency, week } from "../views/planner/agenda.ts";
import { preview } from "../views/planner/SchedulePreview.tsx";
import { Icon } from "./Icon.tsx";
import "./chat-schedules.css";

type Cards = Map<string, ScheduledTask[]>;

export function ScheduleKindField({
  value,
  onChange,
}: {
  value: ScheduledTask["kind"];
  onChange: (kind: NonNullable<ScheduledTask["kind"]>) => void;
}) {
  return (
    <label>
      Тип задачи
      <select
        value={value ?? "agent"}
        onChange={(event) =>
          onChange(event.currentTarget.value === "reminder" ? "reminder" : "agent")
        }
      >
        <option value="agent">Поручение агенту</option>
        <option value="reminder">Напоминание</option>
      </select>
    </label>
  );
}

export function useChatSchedules(
  client: LunaClient | null,
  sessionId: string,
  hasSchedules: boolean,
) {
  const [data, setData] = useState<{ id: string; cards: Cards } | null>(null);
  useEffect(() => {
    setData(null);
    if (!hasSchedules || !client?.sessionSchedules) return;
    let generation = 0;
    const refresh = async () => {
      const request = ++generation;
      try {
        const tasks = await client.sessionSchedules(sessionId);
        if (request !== generation) return;
        const cards: Cards = new Map();
        for (const task of tasks) {
          if (!task.turnId) continue;
          const list = cards.get(task.turnId) ?? [];
          list.push(task);
          cards.set(task.turnId, list);
        }
        setData({ id: sessionId, cards });
      } catch {
        // Потеря соединения не должна скрывать последнюю карточку.
      }
    };
    void refresh();
    window.addEventListener("luna-planner-change", refresh);
    return () => {
      generation++;
      window.removeEventListener("luna-planner-change", refresh);
    };
  }, [client, sessionId, hasSchedules]);
  if (!client || data?.id !== sessionId) return;
  return (turnId: string): ReactNode =>
    data.cards
      .get(turnId)
      ?.map((task) => <ChatSchedule key={task.id} task={task} client={client} />);
}

function formatNext(at: number, rule: ScheduledTask["rule"], zone: string) {
  return new Date(at).toLocaleString("ru", {
    timeZone: zone,
    dateStyle: "medium",
    timeStyle:
      rule.type === "once" && (rule.atMs !== undefined || rule.time.length === 8)
        ? "medium"
        : "short",
  });
}

function label(task: ScheduledTask) {
  if (task.draftDelayMs) return "Изменить время";
  if (task.running) return "Выполняется";
  if (task.state === "done") return "История запуска";
  const { rule } = task;
  const repeat = rule.type === "once" ? rule.date : frequency(rule);
  const time = rule.type === "cron" ? repeat : `${repeat} · ${scheduleTime(rule, task.zone)}`;
  return task.state === "paused" ? `На паузе · ${time}` : time;
}

export function ChatSchedule({
  task,
  client,
}: {
  task: ScheduledTask;
  client: Pick<LunaClient, "changeSchedule">;
}) {
  const [edit, setEdit] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const draft = task.state === "draft";
  const paused = task.state === "paused";
  const next = task.nextAt === null ? "" : formatNext(task.nextAt, task.rule, task.zone);
  async function change(action: "approve" | "delete" | "resume" | "pause") {
    if (pending) return;
    setPending(true);
    setError(false);
    try {
      await client.changeSchedule(task.id, task.revision, action);
    } catch {
      setError(true);
    } finally {
      setPending(false);
      window.dispatchEvent(new Event("luna-planner-change"));
    }
  }
  return (
    <section className="chat-schedule" aria-label={task.title}>
      {!(draft && edit) && (
        <small>
          {task.kind === "reminder" ? "Напоминание · Без обращения к модели" : "Поручение агенту"}
        </small>
      )}
      {draft && (
        <div className="chat-schedule__description">
          <div>{task.text}</div>
          <small>
            {task.draftDelayMs ? afterApproval(task.draftDelayMs) : `${next} · ${task.zone}`}
          </small>
          <details>
            <summary>Условия запуска</summary>
            <small>
              {accessLabel(task.access)} · {task.notify ? "С уведомлением" : "Только чат"} ·{" "}
              {task.miss === "skip" ? "Пропустить при опоздании" : "Выполнить после пробуждения"}
            </small>
          </details>
        </div>
      )}
      {draft && edit ? (
        <QuickTime key={task.revision} task={task} client={client} onClose={() => setEdit(false)} />
      ) : (
        <div className="chat-schedule__actions">
          <button
            type="button"
            className="btn btn--small"
            title={
              draft && task.rule.type !== "cron"
                ? "Изменить время и повтор"
                : `${task.title} · ${next} ${task.zone}. Открыть планировщик`
            }
            onClick={() => (draft && task.rule.type !== "cron" ? setEdit(true) : openDetails(task))}
          >
            <Icon name="calendar" size={16} />
            {label(task)}
          </button>
          {draft ? (
            <span className="chat-schedule__buttons">
              <button
                type="button"
                disabled={pending}
                className="btn btn--primary btn--small"
                onClick={() => void change("approve")}
              >
                Запланировать
              </button>
              <button
                type="button"
                disabled={pending}
                className="btn btn--ghost btn--small"
                title="Отклонить"
                aria-label="Отклонить"
                onClick={() => void change("delete")}
              >
                <Icon name="close" size={16} />
              </button>
            </span>
          ) : (
            task.state !== "done" &&
            !task.running && (
              <button
                type="button"
                disabled={pending}
                className="btn btn--ghost btn--small"
                onClick={() => void change(paused ? "resume" : "pause")}
              >
                {paused ? "Возобновить" : "На паузу"}
              </button>
            )
          )}
        </div>
      )}
      {error && (
        <small role="alert">
          Не удалось изменить расписание. Проверьте время и доступ в планировщике.
        </small>
      )}
    </section>
  );
}

function openDetails(task: ScheduledTask) {
  window.dispatchEvent(new CustomEvent("luna-open-planner", { detail: task.id }));
}

function QuickTime({
  task,
  client,
  onClose,
}: {
  task: ScheduledTask;
  client: Pick<LunaClient, "changeSchedule">;
  onClose: () => void;
}) {
  const [kind, setKind] = useState(task.kind);
  const [rule, setRule] = useState(task.rule);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (rule.type === "cron") return null;
  const displayTime = scheduleTime(rule, task.zone);
  const now = Date.now();
  const delay = rule === task.rule && task.draftDelayMs;
  const times = delay ? [now + delay] : preview(rule, task.zone, now);
  const first = typeof times === "string" ? null : times[0];
  const choice =
    rule.type === "once"
      ? "once"
      : rule.days.length === 7
        ? "daily"
        : rule.days.join() === "1,2,3,4,5"
          ? "work"
          : "custom";
  async function save() {
    if (!first || busy) return;
    setBusy(true);
    try {
      const { title, text, zone, miss, notify } = task;
      await client.changeSchedule(task.id, task.revision, "edit", {
        ...(kind && { kind }),
        title,
        text,
        zone,
        miss,
        notify,
        rule,
      });
      window.dispatchEvent(new Event("luna-planner-change"));
      onClose();
    } catch {
      setError("Не удалось сохранить изменения. Проверьте задачу в планировщике.");
      setBusy(false);
    }
  }
  return (
    <div className="chat-schedule__quick">
      <ScheduleKindField value={kind} onChange={setKind} />
      <label>
        Повтор
        <select
          value={choice}
          onChange={(event) => {
            const value = event.target.value;
            if (value === "custom") {
              openDetails(task);
              onClose();
              return;
            }
            if (value === "once")
              setRule({ type: "once", date: dateKey(first ?? now, task.zone), time: rule.time });
            else
              setRule({
                type: "repeat",
                days: value === "daily" ? week : [1, 2, 3, 4, 5],
                time: displayTime.slice(0, 5),
              });
          }}
        >
          <option value="once">Один раз</option>
          <option value="daily">Каждый день</option>
          <option value="work">По будням</option>
          <option value="custom">{choice === "custom" ? frequency(rule) : "Выбрать дни…"}</option>
        </select>
      </label>
      <label>
        Время
        <input
          type="time"
          step={rule.type === "once" ? 1 : 60}
          value={displayTime}
          onInput={(event) => {
            const time = event.currentTarget.value;
            if (time !== displayTime)
              setRule(
                rule.type === "once" ? { type: "once", date: rule.date, time } : { ...rule, time },
              );
          }}
        />
      </label>
      {rule.type === "once" && (
        <label>
          Дата
          <input
            type="date"
            min={dateKey(now, task.zone)}
            value={rule.date}
            onInput={(event) => {
              const date = event.currentTarget.value;
              if (date !== rule.date) setRule({ type: "once", date, time: displayTime });
            }}
          />
        </label>
      )}
      {kind === "reminder" && <small>Луна покажет текст в чате без обращения к модели.</small>}
      <small aria-live="polite">
        {error ||
          (delay && afterApproval(delay)) ||
          (first ? `${formatNext(first, rule, task.zone)} · ${task.zone}` : times)}
      </small>
      <div className="chat-schedule__actions">
        <button
          type="button"
          className="btn btn--small btn--ghost"
          onClick={() => {
            onClose();
            openDetails(task);
          }}
        >
          Все настройки
        </button>
        <button
          type="button"
          className="btn btn--small btn--ghost"
          disabled={busy}
          onClick={onClose}
        >
          Отмена
        </button>
        <button
          type="button"
          className="btn btn--small btn--primary"
          disabled={!first || busy}
          onClick={() => void save()}
        >
          Готово
        </button>
      </div>
    </div>
  );
}
