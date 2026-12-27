/** @jsxImportSource react */
import type { LunaClient } from "@luna/client";
import {
  type ChannelStatus,
  type ScheduleDelivery,
  type ScheduledTask,
  ScheduleInput,
  type ScheduleRule,
  scheduleTime,
} from "@luna/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import { ScheduleKindField } from "../../components/ChatSchedules.tsx";
import { afterApproval, dateKey, days, week } from "./agenda.ts";
import { ChatTarget, type Target } from "./ChatTarget.tsx";
import { destinations, external, local, scheduleAccess, scheduleProfile } from "./delivery.ts";
import { preview, SchedulePreview } from "./SchedulePreview.tsx";

const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const zones = Intl.supportedValuesOf("timeZone");

type Props = {
  client: LunaClient;
  sessionId: string | null;
  task: ScheduledTask | null;
  channel: ChannelStatus | undefined;
  checking: boolean;
  now: number;
  busy: boolean;
  error: string;
  cancel: () => void;
  save: (input: ScheduleInput, resolveSession: () => Promise<string>) => void;
};

export function Editor({
  client,
  sessionId,
  task,
  channel,
  checking,
  now,
  busy,
  error,
  cancel,
  save,
}: Props) {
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
  const [choice, setChoice] = useState<{
    delivery: ScheduleDelivery;
    binding: string | undefined;
  } | null>(null);
  // У локального окна свой адрес по умолчанию, даже если выбрана сессия бота.
  const delivery = choice
    ? choice.delivery
    : (task?.delivery ?? (!task && typeof client.channels === "function" ? "local" : undefined));
  const binding = channel?.binding;
  const available = !!channel && channel.state !== "closed";
  const connected = channel?.state === "connected" && !!binding;
  const [lookupFailed, setLookupFailed] = useState(false);
  useEffect(() => {
    if (!task || !connected) return;
    // В расписании только название папки. Проверяем путь исходной сессии, даже
    // когда редактор открыли из другого чата или есть две одноимённые папки.
    let ignore = false;
    setLookupFailed(false);
    setTarget(null);
    Promise.all([client.listAllSessions(), client.listProjects()]).then(
      ([sessions, projects]) => {
        if (ignore) return;
        const session = sessions.find((s) => s.id === task.sessionId);
        if (
          !session?.workdir ||
          session.thread?.deletedAt !== undefined ||
          session.thread?.editPending
        ) {
          setLookupFailed(true);
          return;
        }
        const personal = projects.some(
          (p) => p.kind === "personal" && p.workdir === session.workdir,
        );
        setTarget({ sessionId: task.sessionId, workdir: personal ? null : session.workdir });
      },
      () => {
        if (!ignore) setLookupFailed(true);
      },
    );
    return () => {
      ignore = true;
    };
  }, [client, task, connected]);
  const allowed =
    connected &&
    !!target &&
    (target.workdir === null ||
      channel.projects.some(
        (p) => p.path === target.workdir && (task?.origin !== "telegram" || p.access === "edit"),
      ));
  const changed = choice
    ? choice.binding !== binding
    : task?.deliveryIssue === "revoked" ||
      (task && external(delivery) && task.binding?.id !== binding);
  const verifying = checking && external(delivery);
  const invalid =
    (reminder && delivery === "journal") || (external(delivery) && (!allowed || changed));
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
    notify: (local(delivery) || task?.delivery === delivery) && notify,
    ...(delivery && { delivery }),
    ...(external(delivery) && binding && { expectedBinding: binding }),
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
        if (
          !busy &&
          !verifying &&
          !invalid &&
          input.success &&
          typeof times !== "string" &&
          (task || target)
        )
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
        {reminder && <small>Луна отправит этот текст без обращения к модели.</small>}
        {task ? (
          <p className="planner-muted">
            {task.project} · {scheduleProfile(task.profile, available)} ·{" "}
            {scheduleAccess(task.access, available)}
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
        <label>
          Куда
          <select
            required
            value={invalid ? "" : (delivery ?? "local")}
            onChange={(event) =>
              setChoice({ delivery: event.currentTarget.value as ScheduleDelivery, binding })
            }
          >
            {invalid && (
              <option value="" disabled>
                Выберите получателя
              </option>
            )}
            <option value="local">{destinations.local}</option>
            {available && (
              <option value="telegram" disabled={!allowed || checking}>
                {destinations.telegram}
              </option>
            )}
            {available && (
              <option value="both" disabled={!allowed || checking}>
                {destinations.both}
              </option>
            )}
            {!reminder && <option value="journal">{destinations.journal}</option>}
          </select>
        </label>
        {invalid && (!connected || target || delivery === "journal") && (
          <p role="alert" className="planner-error">
            {delivery === "journal"
              ? "Для напоминания нужен получатель."
              : "Прежний адрес недоступен. Выберите получателя заново."}
          </p>
        )}
        {available && !allowed && (
          <small>
            {!connected
              ? "Для доставки в Telegram подключите аккаунт в настройках."
              : lookupFailed
                ? "Не удалось проверить папку чата. Откройте редактор ещё раз."
                : !target
                  ? "Проверяю папку чата…"
                  : "Разрешите доступ к этому проекту в настройках Telegram."}
          </small>
        )}
        {allowed && external(delivery) && !invalid && (
          <small>Получатель · {channel.account ?? "Привязанный аккаунт"}</small>
        )}
        {local(delivery) && (
          <label className="planner-check">
            <input
              type="checkbox"
              checked={notify}
              onChange={(event) => setNotify(event.target.checked)}
            />
            {reminder ? "Показать уведомление" : "Уведомить о результате"}
          </label>
        )}
        <p className="planner-muted">Для запуска компьютер и служба Luna должны работать.</p>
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
            disabled={
              verifying ||
              !!invalid ||
              !input.success ||
              typeof times === "string" ||
              (!task && !target)
            }
          >
            {busy ? "Сохраняю…" : task && task.state !== "done" ? "Сохранить" : "Запланировать"}
          </button>
        </div>
      </fieldset>
    </form>
  );
}
