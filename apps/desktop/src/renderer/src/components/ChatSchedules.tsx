/** @jsxImportSource react */
import type { LunaClient } from "@luna/client";
import {
  type AutomationSave,
  type ScheduledTask,
  type ScheduleInput,
  scheduleTime,
} from "@luna/protocol";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { useChannel } from "../state/channel.ts";
import {
  afterApproval,
  dateKey,
  eventStatus,
  frequency,
  webEvent,
  week,
} from "../views/planner/agenda.ts";
import {
  external,
  local,
  recipientLabel,
  scheduleAccess,
  scheduleProfile,
  telegramAccount,
} from "../views/planner/delivery.ts";
import {
  EventHint,
  EventProbe,
  EventSummary,
  noWeb,
  type RuleField,
  useEventWeb,
} from "../views/planner/EventView.tsx";
import { preview } from "../views/planner/SchedulePreview.tsx";
import { Icon } from "./Icon.tsx";
import "./chat-schedules.css";

type Cards = Map<string, ScheduledTask[]>;
type Refresh = "ready" | "loading" | "failed";
type TimedRule = Extract<ScheduledTask["rule"], { time: string }>;
type QuickEdit = {
  revision: number;
  kind?: ScheduledTask["kind"];
  rule?: TimedRule;
  time?: string;
};

function refreshSchedules() {
  window.dispatchEvent(new Event("luna-planner-change"));
}

export function ScheduleKindField({
  value,
  onChange,
  disabled = false,
}: {
  value: ScheduledTask["kind"];
  onChange: (kind: NonNullable<ScheduledTask["kind"]>) => void;
  disabled?: boolean;
}) {
  return (
    <label>
      Тип задачи
      <select
        value={value ?? "agent"}
        disabled={disabled}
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
  const [refreshState, setRefreshState] = useState<Refresh>("ready");
  const [data, setData] = useState<{
    id: string;
    cards: Cards;
    external: boolean;
    web: boolean;
  } | null>(null);
  const channel = useChannel(
    hasSchedules && data?.id === sessionId && data.external ? client : null,
  );
  const webAccess = useEventWeb(
    client,
    data?.web && data.id === sessionId ? sessionId : undefined,
    channel.failed ? undefined : channel.status,
  );
  useEffect(() => {
    setData(null);
    if (!hasSchedules || !client?.sessionSchedules) return;
    let generation = 0;
    const refresh = async () => {
      const request = ++generation;
      setRefreshState("loading");
      try {
        const tasks = await client.sessionSchedules(sessionId);
        if (request !== generation) return;
        setRefreshState("ready");
        const cards: Cards = new Map();
        for (const task of tasks) {
          if (!task.turnId) continue;
          const list = cards.get(task.turnId) ?? [];
          list.push(task);
          cards.set(task.turnId, list);
        }
        const web = tasks.some((task) => webEvent(task.rule));
        setData({
          id: sessionId,
          cards,
          external: web || tasks.some((task) => external(task.delivery)),
          web,
        });
      } catch {
        // Сохраняем карточки, но их состояние и ревизии уже нельзя считать актуальными.
        if (request === generation) setRefreshState("failed");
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
      ?.map((task) => (
        <ChatSchedule
          key={task.id}
          task={task}
          client={client}
          refreshState={refreshState}
          visible={channel.visible}
          webAvailable={webAccess !== "blocked"}
          recipient={channel.failed ? undefined : telegramAccount(task, channel.status)}
          checking={
            (channel.checking && external(task.delivery)) ||
            (webEvent(task.rule) && (channel.checking || webAccess === "checking"))
          }
        />
      ));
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
  const { rule } = task;
  if (rule.type === "event") return `По событию · ${task.title}`;
  if (task.state === "draft" && task.draftDelayMs) return "Изменить время";
  if (task.state === "done") return "История запуска";
  if (rule.type === "cron") return frequency(rule);
  const repeat = rule.type === "once" ? rule.date : frequency(rule);
  const separator = task.state === "draft" ? " · " : " в ";
  return repeat + separator + scheduleTime(rule, task.zone);
}

export function ChatSchedule({
  task,
  client,
  refreshState = "ready",
  visible = false,
  webAvailable = false,
  recipient,
  checking = false,
}: {
  task: ScheduledTask;
  client: Pick<LunaClient, "changeSchedule"> & Partial<Pick<LunaClient, "previewEvent">>;
  refreshState?: Refresh;
  visible?: boolean;
  webAvailable?: boolean;
  recipient?: string | undefined;
  checking?: boolean;
}) {
  const [panel, setPanel] = useState<"draft" | "details" | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const [edit, setEdit] = useState<QuickEdit | null>(null);
  const conflict = edit !== null && edit.revision !== task.revision;
  const locked = pending || refreshState !== "ready" || conflict;
  const draft = task.state === "draft";
  const paused = task.state === "paused";
  const compact = paused || task.state === "active";
  const expanded = panel === "details";
  const event = task.rule.type === "event" ? task.rule : null;
  const hintId = useId();
  const modelHint = event?.condition.type === "semantic" ? hintId : undefined;
  const blocked = webEvent(task.rule) && !webAvailable;
  const remote = external(task.delivery);
  const unavailable =
    !!task.deliveryIssue || (remote && (!visible || !recipient || !task.binding?.id));
  const quick = !task.running && "time" in task.rule && !unavailable;
  const editing = quick && (compact || (draft && panel === "draft"));
  const next = event || task.nextAt === null ? "" : formatNext(task.nextAt, task.rule, task.zone);
  function close() {
    setEdit(null);
    setPanel(null);
    trigger.current?.focus();
  }
  async function change(
    ...[action, input]: ["approve" | "delete" | "resume" | "pause"] | ["edit", ScheduleInput]
  ) {
    if (locked || task.running || (action === "resume" && edit)) return;
    setPending(true);
    setError(false);
    try {
      if (action === "edit") {
        await client.changeSchedule(task.id, task.revision, action, input);
        close();
      } else {
        await client.changeSchedule(task.id, task.revision, action);
      }
    } catch {
      setError(true);
    } finally {
      setPending(false);
      refreshSchedules();
    }
  }
  const destination =
    recipientLabel(task.delivery, visible) + (remote && !unavailable ? ` · ${recipient}` : "");
  const issue = task.deliveryIssue
    ? "Доступ отозван. Проверьте получателя в планировщике"
    : unavailable && checking
      ? "Проверяем получателя…"
      : unavailable
        ? "Проверьте получателя в планировщике"
        : "";
  const toggle = compact && !task.running && (
    <button
      type="button"
      disabled={locked || (paused && (!!edit || checking || unavailable || blocked))}
      aria-describedby={paused ? modelHint : undefined}
      className="btn btn--ghost btn--small"
      onClick={() => void change(paused ? "resume" : "pause")}
    >
      <Icon name={paused ? "play" : "pause"} size={15} />
      {paused ? "Возобновить" : "На паузу"}
    </button>
  );
  const details = (!compact || expanded) && (
    <>
      {compact && !event && <strong>{task.title}</strong>}
      {event && (
        <>
          <header>
            <strong>{task.title}</strong>
            <small>{eventStatus(task)}</small>
          </header>
          <EventSummary
            rule={event}
            text={task.text}
            edit={
              locked || task.running || task.state === "done"
                ? undefined
                : (field) => openDetails(task, field)
            }
          />
        </>
      )}
      {(!editing || compact || remote) && (
        <small>
          {task.kind === "reminder" ? "Напоминание" : "Поручение агенту"}
          {!event && task.kind === "reminder" && " · Без обращения к модели"}
          {(!compact || !remote) && ` · ${destination}`}
          {!compact && issue && ` · ${issue}`}
        </small>
      )}
      {event && (
        <>
          <small>
            {task.project} · {scheduleProfile(task.profile, visible)} ·{" "}
            {scheduleAccess(task.access, visible)}
            {local(task.delivery) && task.notify && " · С уведомлением"}
          </small>
          <EventHint rule={event} reminder={task.kind === "reminder"} id={hintId} />
          {blocked && !compact && <small role="status">{noWeb}</small>}
          {!blocked && (
            <EventProbe
              client={client}
              sessionId={task.sessionId}
              rule={event}
              hintId={hintId}
              disabled={locked || checking}
            />
          )}
        </>
      )}
      {draft && !event && (
        <div className="chat-schedule__description">
          <div>{task.text}</div>
          <small>
            {task.draftDelayMs ? afterApproval(task.draftDelayMs) : `${next} · ${task.zone}`}
          </small>
          <details>
            <summary>Условия запуска</summary>
            <small>
              {scheduleAccess(task.access, visible)} ·{" "}
              {local(task.delivery) && task.notify && "С уведомлением · "}
              {task.miss === "skip" ? "Пропустить при опоздании" : "Выполнить после пробуждения"}
            </small>
          </details>
        </div>
      )}
      {editing ? (
        <QuickTime
          task={task}
          edit={edit}
          onEdit={setEdit}
          checking={checking || refreshState !== "ready"}
          busy={pending}
          onSave={(input) => void change("edit", input)}
          onClose={close}
          toggle={toggle}
        />
      ) : (
        <div className="chat-schedule__actions">
          <button
            type="button"
            className="btn btn--small"
            disabled={draft && pending}
            title={
              event
                ? "Открыть правило в планировщике"
                : draft && quick
                  ? "Изменить время и повтор"
                  : `${task.title} · ${next} ${task.zone}. Открыть планировщик`
            }
            onClick={() => (draft && quick ? setPanel("draft") : openDetails(task))}
          >
            <Icon name="calendar" size={16} />
            {compact || event ? "В планировщик" : label(task)}
          </button>
          {draft ? (
            <span className="chat-schedule__buttons">
              <button
                type="button"
                disabled={locked || task.running || checking || unavailable || blocked}
                aria-describedby={modelHint}
                className="btn btn--primary btn--small"
                onClick={() => void change("approve")}
              >
                {event ? "Включить правило" : "Запланировать"}
              </button>
              <button
                type="button"
                disabled={locked || task.running}
                className="btn btn--ghost btn--small"
                title="Отклонить"
                aria-label="Отклонить"
                onClick={() => void change("delete")}
              >
                <Icon name="close" size={16} />
              </button>
            </span>
          ) : (
            toggle
          )}
        </div>
      )}
    </>
  );
  const panelClass = event ? "chat-schedule--event" : "chat-schedule__panel";
  return (
    <section
      className={`chat-schedule${compact ? " chat-schedule--compact" : event ? " chat-schedule--event" : ""}`}
      aria-label={task.title}
      onKeyDown={(e) => {
        if (expanded && e.key === "Escape" && !e.defaultPrevented) {
          e.preventDefault();
          close();
        }
      }}
    >
      {compact ? (
        <>
          <div className="chat-schedule__line">
            <button
              ref={trigger}
              type="button"
              className="disclosure chat-schedule__link"
              data-paused={paused || undefined}
              aria-expanded={expanded}
              aria-controls={expanded ? panelId : undefined}
              title={event ? task.title : `${task.title} · ${next || label(task)} · ${task.zone}`}
              onClick={() => setPanel(expanded ? null : "details")}
            >
              <Icon name="calendar" size={15} />
              <span>
                {task.running ? "Выполняется · " : paused ? "На паузе · " : ""}
                {label(task)}
              </span>
            </button>
            {remote && <small>{destination}</small>}
            {issue && <small role="status">{issue}</small>}
            {blocked && <small role="status">{noWeb}</small>}
          </div>
          {expanded && (
            <div id={panelId} className={panelClass}>
              {details}
            </div>
          )}
        </>
      ) : (
        details
      )}
      {conflict && (
        <div className="chat-schedule__actions">
          <small role="alert">
            Расписание изменилось.{" "}
            {compact && "time" in task.rule && `Новый вариант — «${label(task)}». `}
            Ваши правки ещё не сохранены.
          </small>
          <button type="button" className="btn btn--ghost btn--small" onClick={() => setEdit(null)}>
            Сбросить правки
          </button>
          {editing && (
            <button
              type="button"
              className="btn btn--small"
              disabled={pending || checking || refreshState !== "ready"}
              onClick={() => setEdit({ ...edit, revision: task.revision })}
            >
              Оставить мои правки
            </button>
          )}
        </div>
      )}
      {refreshState === "failed" && (
        <div className="chat-schedule__actions">
          <small role="alert">Не удалось обновить расписание. Показаны прежние данные.</small>
          <button type="button" className="btn btn--ghost btn--small" onClick={refreshSchedules}>
            Обновить
          </button>
        </div>
      )}
      {error && (
        <small role="alert">
          {event
            ? "Не удалось изменить правило. Проверьте источник и доступ в планировщике."
            : "Не удалось изменить расписание. Проверьте время и доступ в планировщике."}
        </small>
      )}
    </section>
  );
}

/** Из завершённого хода переносим только вид параметров, без текста, путей и решений. */
export function turnRecipe(file: boolean, requestId: string): AutomationSave {
  return {
    title: file ? "Обработка файла" : "Повторить поручение",
    requestId,
    baseVersion: 0,
    expectedRevision: 0,
    expectedDraftRevision: 0,
    content: {
      schemaVersion: 1,
      settings: {},
      dependencies: [],
      permissions: [],
      graph: {
        nodes: [
          { nodeId: "start", type: "manual", version: 1, config: {}, inputs: {} },
          {
            nodeId: "review",
            type: "unresolved",
            version: 1,
            label: file ? "Выберите файл и шаги обработки" : "Уточните шаги поручения",
            inputs: {},
            config: { parameters: [file ? "file" : "input", "date"] },
          },
        ],
        edges: [{ from: { nodeId: "start", port: "out" }, to: { nodeId: "review", port: "in" } }],
      },
    },
  };
}

export function openAutomation(id: string) {
  window.dispatchEvent(new CustomEvent("luna-open-planner", { detail: `automation:${id}` }));
}

function openDetails(task: ScheduledTask, field?: RuleField) {
  const detail = field ? { id: task.id, field } : task.id;
  window.dispatchEvent(new CustomEvent("luna-open-planner", { detail }));
}

function withTime(rule: TimedRule, time: string): TimedRule {
  return rule.type === "once" ? { type: "once", date: rule.date, time } : { ...rule, time };
}

function QuickTime({
  task,
  edit,
  onEdit,
  checking,
  busy,
  toggle,
  onSave,
  onClose,
}: {
  task: ScheduledTask;
  edit: QuickEdit | null;
  onEdit: (edit: QuickEdit | null) => void;
  checking: boolean;
  busy: boolean;
  toggle: ReactNode;
  onSave: (input: ScheduleInput) => void;
  onClose: () => void;
}) {
  const draft = task.state === "draft";
  const disabled = busy || (edit !== null && edit.revision !== task.revision);
  const kind = draft ? (edit?.kind ?? task.kind) : task.kind;
  const original = task.rule;
  if (!("time" in original)) return null;
  const rule = edit?.rule ?? (edit?.time !== undefined ? withTime(original, edit.time) : original);
  const displayTime = scheduleTime(rule, task.zone);
  const now = Date.now();
  const delay = draft && rule === original && task.draftDelayMs;
  const needsRecipient = kind === "reminder" && task.delivery === "journal";
  const times = delay ? [now + delay] : preview(rule, task.zone, now);
  const first = typeof times === "string" ? null : times[0];
  const choice =
    rule.type === "once"
      ? "once"
      : rule.days.length === 7
        ? "daily"
        : rule.days.join() === "1,2,3,4,5"
          ? "work"
          : "current";
  function setRule(next: TimedRule, nextKind = kind) {
    if (disabled) return;
    const changes: QuickEdit = { revision: task.revision };
    if (nextKind !== task.kind) changes.kind = nextKind;
    // Правка только времени не должна отменять выбор дней в планировщике.
    const samePeriod =
      (next.type === "repeat" &&
        original.type === "repeat" &&
        next.days.length === original.days.length &&
        next.days.every((day) => original.days.includes(day))) ||
      (next.type === "once" && original.type === "once" && next.date === original.date);
    if (!samePeriod) changes.rule = next;
    else if (scheduleTime(next, task.zone) !== scheduleTime(original, task.zone))
      changes.time = next.time;
    onEdit(changes.kind || changes.rule || changes.time !== undefined ? changes : null);
  }
  function openPlanner() {
    // Планировщик временно скрывает чат. Не теряем ввод при возврате.
    if (!edit) onClose();
    openDetails(task);
  }
  function save() {
    if (!first || disabled || checking || needsRecipient) return;
    if (!draft && !edit) return onClose();
    const { title, text, zone, miss, notify } = task;
    onSave({
      ...(kind && { kind }),
      ...(task.delivery && { delivery: task.delivery }),
      ...(external(task.delivery) && task.binding && { expectedBinding: task.binding.id }),
      title,
      text,
      zone,
      miss,
      notify,
      rule,
    });
  }
  return (
    <div className="chat-schedule__quick" aria-busy={busy}>
      {draft && (
        <ScheduleKindField
          value={kind}
          disabled={disabled}
          onChange={(value) => setRule(rule, value)}
        />
      )}
      <label>
        Повтор
        <select
          value={choice}
          disabled={disabled}
          onChange={(event) => {
            const value = event.target.value;
            if (value === "custom") return openPlanner();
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
          {choice === "current" && (
            <option value="current" disabled>
              {frequency(rule)}
            </option>
          )}
          <option value="custom">Выбрать дни…</option>
        </select>
      </label>
      <label>
        Время
        <input
          type="time"
          disabled={disabled}
          step={rule.type === "once" ? 1 : 60}
          value={displayTime}
          onInput={(event) => {
            const time = event.currentTarget.value;
            if (time !== displayTime) setRule(withTime(rule, time));
          }}
        />
      </label>
      {rule.type === "once" && (
        <label>
          Дата
          <input
            type="date"
            disabled={disabled}
            min={dateKey(now, task.zone)}
            value={rule.date}
            onInput={(event) => {
              const date = event.currentTarget.value;
              if (date !== rule.date) setRule({ type: "once", date, time: displayTime });
            }}
          />
        </label>
      )}
      {needsRecipient ? (
        <small role="alert">Для напоминания выберите получателя в разделе «Все настройки».</small>
      ) : (
        draft && kind === "reminder" && <small>Луна отправит текст без обращения к модели.</small>
      )}
      <small aria-live="polite">
        {(delay && afterApproval(delay)) ||
          (first ? `${formatNext(first, rule, task.zone)} · ${task.zone}` : times)}
      </small>
      {task.state === "paused" && edit && !disabled && (
        <small role="status">
          Чтобы возобновить задачу, сначала сохраните изменения кнопкой «Готово».
        </small>
      )}
      <div className="chat-schedule__actions">
        {toggle}
        <button
          type="button"
          className="btn btn--small btn--ghost"
          title="Открыть в планировщике"
          aria-label={draft ? undefined : "Открыть в планировщике"}
          disabled={busy}
          onClick={openPlanner}
        >
          {draft ? "Все настройки" : <Icon name="edit" size={16} />}
        </button>
        {draft && (
          <button
            type="button"
            className="btn btn--small btn--ghost"
            disabled={busy}
            onClick={onClose}
          >
            Отмена
          </button>
        )}
        <button
          type="button"
          className="btn btn--small btn--primary"
          disabled={!first || disabled || checking || needsRecipient}
          onClick={save}
        >
          Готово
        </button>
      </div>
    </div>
  );
}
