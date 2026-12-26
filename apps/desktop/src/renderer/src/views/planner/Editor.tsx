/** @jsxImportSource react */
import type { LunaClient } from "@luna/client";
import { type ScheduledTask, ScheduleInput, type ScheduleRule, scheduleTime } from "@luna/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import { ScheduleKindField } from "../../components/ChatSchedules.tsx";
import { accessLabel } from "../../lib/access.ts";
import { afterApproval, dateKey, days, week } from "./agenda.ts";
import { ChatTarget, type Target } from "./ChatTarget.tsx";
import { preview, SchedulePreview } from "./SchedulePreview.tsx";

const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const zones = Intl.supportedValuesOf("timeZone");

type Props = {
  client: LunaClient;
  sessionId: string | null;
  task: ScheduledTask | null;
  now: number;
  busy: boolean;
  error: string;
  cancel: () => void;
  save: (input: ScheduleInput, resolveSession: () => Promise<string>) => void;
};

export function Editor({ client, sessionId, task, now, busy, error, cancel, save }: Props) {
  const titleField = useRef<HTMLInputElement>(null);
  useEffect(() => {
    titleField.current?.focus();
  }, []);
  const [kind, setKind] = useState(task?.kind);
  const reminder = kind === "reminder";
  const [title, setTitle] = useState(task?.title ?? "");
  const [text, setText] = useState(task?.text ?? "");
  const [zone, setZone] = useState(task?.zone ?? localZone);
  const [miss, setMiss] = useState(task?.miss ?? "once");
  const [notify, setNotify] = useState(task?.notify ?? true);
  const [target, setTarget] = useState<Target | null>(null);
  const [type, setType] = useState(task?.rule.type ?? "repeat");
  const [selected, setSelected] = useState(
    task?.rule.type === "repeat" ? task.rule.days : week.slice(0, 5),
  );
  const [date, setDate] = useState(() =>
    task?.rule.type === "once" && task.state !== "done"
      ? task.rule.date
      : dateKey(now + 86400000, zone),
  );
  const initialTime =
    task && task.rule.type !== "cron" ? scheduleTime(task.rule, task.zone) : "09:00";
  const [time, setTime] = useState(initialTime);
  const [cron, setCron] = useState(task?.rule.type === "cron" ? task.rule.cron : "0 9 * * 1-5");

  const rule = useMemo<ScheduleRule>(() => {
    if (type === "cron") return { type, cron: cron.trim() };
    if (type === "repeat") return { type, time, days: selected };
    // Без изменения времени сохраняем исходные миллисекунды и вхождение повторного часа.
    if (
      task?.rule.type === "once" &&
      task.state !== "done" &&
      task.rule.date === date &&
      initialTime === time &&
      task.zone === zone
    ) {
      return task.rule;
    }
    return { type, date, time };
  }, [type, date, time, selected, cron, zone, task, initialTime]);
  const delay = rule === task?.rule && task.draftDelayMs;
  const times = useMemo(
    () => (delay ? [now + delay] : preview(rule, zone, now)),
    [rule, zone, now, delay],
  );
  const input = ScheduleInput.safeParse({
    ...(kind && { kind }),
    title,
    text,
    rule,
    zone,
    miss,
    notify,
  });
  const zoneOptions = useMemo(
    () => Array.from(new Set([localZone, "UTC", task?.zone ?? localZone, ...zones])),
    [task?.zone],
  );

  // После сбоя записи расписания повторно используем уже созданный чат.
  const created = useRef(new Map<string | null, string>());
  async function resolveSession() {
    if (task) return task.sessionId;
    if (!target) throw new Error("Выберите чат.");
    if ("sessionId" in target) return target.sessionId;
    const existing = created.current.get(target.workdir);
    if (existing) return existing;
    const options = { access: "ask" };
    const id =
      target.workdir === null
        ? (await client.createPersonalSession(options)).id
        : await client.createSession(target.workdir, options);
    created.current.set(target.workdir, id);
    return id;
  }

  return (
    <form
      className="planner-body planner-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy && input.success && typeof times !== "string" && (task || target))
          save(input.data, resolveSession);
      }}
    >
      <fieldset disabled={busy}>
        <label>
          Название
          <input
            required
            ref={titleField}
            name="title"
            maxLength={100}
            placeholder="Название задачи"
            value={title}
            onInput={(event) => setTitle(event.currentTarget.value)}
          />
        </label>
        <ScheduleKindField value={kind} onChange={setKind} />
        <label>
          {reminder ? "Текст напоминания" : "Что сделать"}
          <textarea
            required
            name="text"
            rows={2}
            maxLength={4000}
            placeholder={reminder ? "Что вам напомнить?" : "Опишите поручение"}
            value={text}
            onInput={(event) => setText(event.currentTarget.value)}
          />
        </label>
        {reminder && <small>Луна покажет этот текст в чате без обращения к модели.</small>}
        {task ? (
          <p className="planner-muted">
            {task.project} · {task.profile} · {accessLabel(task.access)}
          </p>
        ) : (
          <ChatTarget client={client} sessionId={sessionId} onChange={setTarget} />
        )}
        <label>
          Повтор
          <select
            value={type}
            onChange={(event) => {
              const next = event.currentTarget.value as ScheduleRule["type"];
              if (next === "repeat") setTime(time.slice(0, 5));
              setType(next);
            }}
          >
            <option value="once">Один раз</option>
            <option value="repeat">По дням недели</option>
            <option value="cron">Выражение cron</option>
          </select>
        </label>
        {type === "repeat" && (
          <fieldset className="planner-week">
            <legend className="visually-hidden">Дни недели</legend>
            {week.map((day) => (
              <button
                key={day}
                type="button"
                className="planner-button"
                aria-pressed={selected.includes(day)}
                onClick={() =>
                  setSelected((prev) =>
                    week.filter((n) => (day === n ? !prev.includes(n) : prev.includes(n))),
                  )
                }
              >
                {days[day]}
              </button>
            ))}
          </fieldset>
        )}
        <div className="planner-when">
          {type === "once" && (
            <label>
              Дата
              <input
                required
                type="date"
                min={dateKey(now, zone)}
                value={date}
                onInput={(event) => setDate(event.currentTarget.value)}
              />
            </label>
          )}
          {type === "cron" ? (
            <label>
              Cron
              <input
                required
                maxLength={100}
                spellCheck={false}
                value={cron}
                onInput={(event) => setCron(event.currentTarget.value)}
              />
              <small>Минута · час · день · месяц · день недели</small>
            </label>
          ) : (
            <label>
              Время
              <input
                required
                type="time"
                step={type === "once" ? 1 : 60}
                value={time}
                onInput={(event) => setTime(event.currentTarget.value)}
              />
            </label>
          )}
        </div>
        <label>
          Часовой пояс
          <select value={zone} onChange={(event) => setZone(event.currentTarget.value)}>
            {zoneOptions.map((value) => (
              <option key={value} value={value}>
                {value}
                {value === localZone ? " (местный)" : ""}
              </option>
            ))}
          </select>
        </label>
        <label>
          Если компьютер спал
          <select
            value={miss}
            onChange={(event) => setMiss(event.currentTarget.value === "once" ? "once" : "skip")}
          >
            <option value="skip">Пропустить запуск</option>
            <option value="once">Выполнить один раз после пробуждения</option>
          </select>
        </label>
        <label className="planner-check">
          <input
            type="checkbox"
            checked={notify}
            onChange={(event) => setNotify(event.target.checked)}
          />
          {reminder ? "Показать уведомление" : "Уведомить о результате"}
        </label>
        <p className="planner-muted">
          {!reminder && "Ответ появится в чате. "}Для запуска компьютер и служба Luna должны
          работать.
        </p>
        <div aria-live="polite">
          {delay ? afterApproval(delay) : <SchedulePreview times={times} zone={zone} now={now} />}
        </div>
        {(!title.trim() || !text.trim()) && (
          <p className="planner-muted">
            {reminder
              ? "Заполните название и текст напоминания."
              : "Заполните название и поручение."}
          </p>
        )}
        {error && (
          <p className="planner-error" role="alert">
            {error}
          </p>
        )}
        <div className="planner-actions">
          <button type="button" className="planner-button" onClick={cancel}>
            Отмена
          </button>
          <button
            className="btn btn--primary"
            type="submit"
            disabled={!input.success || typeof times === "string" || (!task && !target)}
          >
            {busy ? "Сохраняю…" : task && task.state !== "done" ? "Сохранить" : "Запланировать"}
          </button>
        </div>
      </fieldset>
    </form>
  );
}
