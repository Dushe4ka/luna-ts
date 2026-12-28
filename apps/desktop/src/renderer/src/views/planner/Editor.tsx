/** @jsxImportSource react */
import type { LunaClient } from "@luna/client";
import {
  type ChannelStatus,
  EventRule,
  type ScheduleDelivery,
  type ScheduledTask,
  ScheduleInput,
  type ScheduleRule,
  scheduleTime,
} from "@luna/protocol";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ScheduleKindField } from "../../components/ChatSchedules.tsx";
import { afterApproval, dateKey, days, frequency, webEvent, week } from "./agenda.ts";
import { ChatTarget, type Target } from "./ChatTarget.tsx";
import {
  destinations,
  external,
  local,
  recipientLabel,
  scheduleAccess,
  scheduleProfile,
} from "./delivery.ts";
import { EventFields } from "./EventFields.tsx";
import {
  conditionLabel,
  EventHint,
  noWeb,
  type RuleField,
  useEventWeb,
  when,
} from "./EventView.tsx";
import { type EditorDraft, editorDraft, localZone } from "./editor-draft.ts";
import { Fold, QuickStart } from "./QuickStart.tsx";
import { preview, SchedulePreview } from "./SchedulePreview.tsx";

type Screen = "start" | "manual" | "review" | "source" | "condition" | "action";
const stepLabels = {
  source: "1 из 3 · Источник",
  condition: "2 из 3 · Условие",
  action: "3 из 3 · Действие",
};
const zones = Intl.supportedValuesOf("timeZone");

type Props = {
  client: LunaClient;
  sessionId: string | null;
  task: ScheduledTask | null;
  startWithEvent: boolean;
  focusField?: RuleField | undefined;
  channel: ChannelStatus | undefined;
  checking: boolean;
  now: number;
  busy: boolean;
  error: string;
  cancel: () => void;
  save: (input: ScheduleInput, resolveSession: () => Promise<string>, delayMs?: number) => void;
};

export function Editor({
  client,
  sessionId,
  task,
  startWithEvent,
  focusField,
  channel,
  checking,
  now,
  busy,
  error,
  cancel,
  save,
}: Props) {
  const [screen, setScreen] = useState<Screen>(
    task ? "manual" : startWithEvent ? "source" : "start",
  );
  const [draft, setDraft] = useState(() => editorDraft(now, task, startWithEvent));
  const [previous, setPrevious] = useState<EditorDraft | null>(null);
  const {
    kind,
    title,
    text,
    zone,
    miss,
    notify,
    choice,
    type,
    eventRule,
    alternate,
    selected,
    date,
    time,
    cron,
    suggestion,
    quickDelay,
    needsWeb,
    phrase,
  } = draft;
  const [startSelection, setStartSelection] = useState(draft.selection);
  const selection = screen === "start" ? startSelection : draft.selection;
  const hasDraft = !!(suggestion || title || text || draft.touched);
  function start() {
    setStartSelection(draft.selection);
    setScreen("start");
  }
  function changeSelection(next: EditorDraft["selection"]) {
    if (screen === "start") setStartSelection(next);
    else
      patch({
        selection: next,
        choice: choice && external(choice.delivery) ? { ...choice, binding: undefined } : choice,
      });
  }
  function patch(fields: Partial<EditorDraft>) {
    setDraft((old) => ({ ...old, ...fields, touched: true }));
  }
  function replaceDraft(next: EditorDraft) {
    if (hasDraft && (!previous || draft.touched)) setPrevious(draft);
    setDraft({ ...next, selection });
  }
  function restore(saved: EditorDraft) {
    if (saved === previous) setPrevious(null);
    setDraft(saved);
    setScreen("review");
  }
  const review = screen === "review";
  const wizard = screen === "source" || screen === "condition" || screen === "action";
  const form = useRef<HTMLFormElement>(null);
  const titleField = useRef<HTMLInputElement>(null);
  const hintId = useId();
  const pendingSource = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (form.current) form.current.scrollTop = 0;
    if (screen !== "manual") {
      form.current?.querySelector<HTMLElement>("[data-screen-heading]")?.focus();
      return;
    }
    const field =
      focusField && titleField.current?.form?.querySelector<HTMLElement>(`[name="${focusField}"]`);
    if (field instanceof HTMLButtonElement && field.disabled) {
      pendingSource.current = field;
      titleField.current?.focus();
    } else (field ?? titleField.current)?.focus();
  }, [focusField, screen]);
  const reminder = kind === "reminder";
  const [target, setTarget] = useState<Target | null>(null);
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
  const webAccess = useEventWeb(
    client,
    !task || type === "event"
      ? (task?.sessionId ?? target?.sessionId ?? target?.policySessionId)
      : undefined,
    channel,
    checking,
  );
  useEffect(() => {
    if (webAccess !== "allowed" || !pendingSource.current) return;
    // Пока ждали разрешения, человек мог перейти к другому полю.
    if (document.activeElement === titleField.current) pendingSource.current.focus();
    pendingSource.current = null;
  }, [webAccess]);
  const rule = useMemo<ScheduleRule>(() => {
    if (type === "event") return eventRule;
    if (type === "cron") return { type, cron: cron.trim() };
    if (type === "repeat") return { type, time, days: selected };
    // Без изменения времени сохраняем исходные миллисекунды и вхождение повторного часа.
    const original = task?.state === "done" ? null : (task ?? suggestion);
    if (
      original?.rule.type === "once" &&
      original.rule.date === date &&
      original.zone === zone &&
      scheduleTime(original.rule, zone) === time
    ) {
      return original.rule;
    }
    return { type, date, time };
  }, [type, eventRule, date, time, selected, cron, zone, task, suggestion]);
  const delay =
    rule.type === "once" && rule === (task ?? suggestion)?.rule
      ? (task?.draftDelayMs ?? quickDelay)
      : undefined;
  const times = useMemo(
    () => (rule.type === "event" ? null : delay ? [now + delay] : preview(rule, zone, now)),
    [rule, zone, now, delay],
  );
  const input = ScheduleInput.safeParse({
    ...(rule.type === "event" ? { kind: kind ?? "agent" } : kind && { kind }),
    title,
    text,
    rule,
    zone,
    miss,
    notify: (local(delivery) || task?.delivery === delivery) && notify,
    ...(delivery && { delivery }),
    ...(external(delivery) && binding && { expectedBinding: binding }),
  });
  const webRequired =
    webEvent(rule) ||
    (needsWeb && text.trim() === suggestion?.text && type !== "event" && !reminder);
  const canSave =
    (screen === "manual" || review || screen === "action") &&
    !busy &&
    !verifying &&
    !invalid &&
    (!webRequired || webAccess === "allowed") &&
    input.success &&
    typeof times !== "string" &&
    !!(task || target);
  const showZones = screen !== "start" && !wizard && type !== "event";
  const zoneOptions = useMemo(
    () =>
      showZones &&
      Array.from(new Set([localZone, "UTC", task?.zone ?? localZone, ...zones]), (value) => (
        <option key={value} value={value}>
          {value}
          {value === localZone ? " (местный)" : ""}
        </option>
      )),
    [task?.zone, showZones],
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

  function apply(draft: ScheduleInput, value: string, online = false, delayMs?: number) {
    replaceDraft({
      ...editorDraft(now, null, false, draft),
      phrase: value,
      quickDelay: delayMs,
      needsWeb: online && draft.rule.type !== "event",
    });
    setScreen("review");
  }

  const validSource =
    screen === "source" &&
    EventRule.safeParse({ ...eventRule, condition: { type: "always" } }).success;
  const validEvent = useMemo(
    () => rule.type === "event" && EventRule.safeParse(rule).success,
    [rule],
  );
  const nextAllowed =
    (screen === "source" ? validSource : validEvent) &&
    (!webEvent(rule) || webAccess === "allowed");
  const timing = delay
    ? afterApproval(delay)
    : rule.type === "event"
      ? validEvent
        ? when(rule)
        : "Проверьте источник и условие"
      : rule.type === "cron"
        ? frequency(rule)
        : `${rule.type === "once" ? rule.date : frequency(rule)} в ${time}`;
  function editCondition() {
    if (screen === "action") return setScreen("condition");
    const field = form.current?.querySelector<HTMLElement>('[name="condition"]');
    const fold = field?.closest("details");
    if (fold) fold.open = true;
    field?.focus();
  }
  const actionFields = (
    <>
      <label>
        Название
        <input
          required
          ref={titleField}
          name="title"
          maxLength={100}
          placeholder="Название задачи"
          value={title}
          onInput={(event) => patch({ title: event.currentTarget.value })}
        />
      </label>
      <ScheduleKindField value={kind} onChange={(kind) => patch({ kind })} />
      <label>
        {reminder ? (type === "event" ? "Текст уведомления" : "Текст напоминания") : "Что сделать"}
        <textarea
          required
          name="text"
          rows={2}
          maxLength={4000}
          placeholder={
            reminder
              ? type === "event"
                ? "Что сообщить при срабатывании?"
                : "Что вам напомнить?"
              : "Опишите поручение"
          }
          value={text}
          onInput={(event) => patch({ text: event.currentTarget.value })}
        />
      </label>
      {reminder && type !== "event" && (
        <small>Луна отправит этот текст без обращения к модели.</small>
      )}
      {type === "event" && eventRule.condition.type !== "semantic" && !reminder && (
        <small>При каждом совпадении Луна выполнит поручение с помощью модели.</small>
      )}
    </>
  );
  const targetFields = task ? (
    <p className="planner-muted">
      {task.project} · {scheduleProfile(task.profile, available)} ·{" "}
      {scheduleAccess(task.access, available)}
    </p>
  ) : (
    <ChatTarget
      compact={screen !== "manual"}
      selection={selection}
      select={changeSelection}
      client={client}
      sessionId={sessionId}
      onChange={setTarget}
    />
  );
  const timingFields = (
    <>
      {!wizard && (
        <>
          <label>
            Повтор
            <select
              value={type}
              onChange={(event) => {
                const next = event.currentTarget.value as ScheduleRule["type"];
                patch({ type: next, time: next === "repeat" ? time.slice(0, 5) : time });
              }}
            >
              <option value="once">Один раз</option>
              <option value="repeat">По дням недели</option>
              <option value="cron">Выражение cron</option>
              <option value="event">По событию</option>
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
                    patch({
                      selected: week.filter((n) =>
                        day === n ? !selected.includes(n) : selected.includes(n),
                      ),
                    })
                  }
                >
                  {days[day]}
                </button>
              ))}
            </fieldset>
          )}
        </>
      )}
      {rule.type === "event" ? (
        <EventFields
          stage={
            screen === "source" || screen === "condition" || screen === "review"
              ? screen
              : undefined
          }
          rule={rule}
          reminder={reminder}
          hintId={hintId}
          onChange={(eventRule) => patch({ eventRule })}
          drafts={draft.sources}
          switchSource={(eventRule) =>
            patch({ eventRule, sources: { ...draft.sources, [rule.source.type]: rule } })
          }
          switchMode={() =>
            patch({ alternate: rule.condition, eventRule: { ...rule, condition: alternate } })
          }
          webAccess={webAccess}
          client={client}
          sessionId={task?.sessionId ?? target?.sessionId}
        />
      ) : (
        <div className="planner-when">
          {type === "once" && (
            <label>
              Дата
              <input
                required
                type="date"
                min={delay ? undefined : dateKey(now, zone)}
                value={date}
                onInput={(event) => patch({ date: event.currentTarget.value })}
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
                onInput={(event) => patch({ cron: event.currentTarget.value })}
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
                onInput={(event) => patch({ time: event.currentTarget.value })}
              />
            </label>
          )}
        </div>
      )}
    </>
  );
  const options = rule.type !== "event" && (
    <>
      <label>
        Часовой пояс
        <select value={zone} onChange={(event) => patch({ zone: event.currentTarget.value })}>
          {zoneOptions}
        </select>
      </label>
      <label>
        Если компьютер спал
        <select
          value={miss}
          onChange={(event) =>
            patch({ miss: event.currentTarget.value === "once" ? "once" : "skip" })
          }
        >
          <option value="skip">Пропустить запуск</option>
          <option value="once">Выполнить один раз после пробуждения</option>
        </select>
      </label>
      {times && (
        <div aria-live="polite">
          {delay ? afterApproval(delay) : <SchedulePreview times={times} zone={zone} now={now} />}
        </div>
      )}
    </>
  );
  const recipient = (
    <>
      <label>
        Куда
        <select
          required
          value={invalid ? "" : (delivery ?? "local")}
          onChange={(event) =>
            patch({ choice: { delivery: event.currentTarget.value as ScheduleDelivery, binding } })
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
            : !task && choice && !choice.binding
              ? "Подтвердите, куда отправить результат. Выберите получателя."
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
            onChange={(event) => patch({ notify: event.target.checked })}
          />
          {reminder ? "Показать уведомление" : "Уведомить о результате"}
        </label>
      )}
    </>
  );

  return (
    <form
      ref={form}
      className="planner-body planner-form"
      data-screen={screen}
      onSubmit={(event) => {
        event.preventDefault();
        if (canSave && input.success) save(input.data, resolveSession, task ? undefined : delay);
      }}
    >
      <fieldset disabled={busy}>
        {screen === "start"
          ? null
          : !task && (
              <div className="quick-links">
                <button className="planner-button" type="button" onClick={start}>
                  Фраза и шаблоны
                </button>
                {screen !== "manual" && (
                  <button
                    className="planner-button"
                    type="button"
                    onClick={() => setScreen("manual")}
                  >
                    Вручную
                  </button>
                )}
                {!wizard && type === "event" && (
                  <button
                    className="planner-button"
                    type="button"
                    onClick={() => setScreen("source")}
                  >
                    По шагам
                  </button>
                )}
              </div>
            )}
        {(wizard || review) && (
          <h3 data-screen-heading="" tabIndex={-1}>
            {wizard ? stepLabels[screen] : "Проверьте задачу"}
          </h3>
        )}
        {previous && screen !== "start" && (
          <button
            type="button"
            className="planner-button quick-undo"
            onClick={() => restore(previous)}
          >
            Вернуться к черновику
          </button>
        )}
        {targetFields}
        {screen === "start" ? (
          <QuickStart
            client={client}
            sessionId={target?.sessionId}
            now={now}
            zone={localZone}
            online={webAccess === "allowed"}
            initial={phrase}
            apply={apply}
            resume={hasDraft || !!previous}
            leave={(value, next) => {
              if (next === "review") return restore(hasDraft ? draft : (previous ?? draft));
              if (next === "source") {
                replaceDraft({ ...editorDraft(now, null, true), phrase: value });
              } else {
                setDraft({
                  ...draft,
                  phrase: value,
                  selection,
                  choice:
                    selection !== draft.selection && choice && external(choice.delivery)
                      ? { ...choice, binding: undefined }
                      : choice,
                });
              }
              setScreen(next);
            }}
          />
        ) : screen === "source" || screen === "condition" ? (
          <>
            {timingFields}
            <div className="planner-actions">
              <button
                type="button"
                className="planner-button"
                onClick={screen === "source" ? start : () => setScreen("source")}
              >
                {screen === "source" ? "К шаблонам" : "К источнику"}
              </button>
              <button
                type="button"
                className="btn btn--primary"
                disabled={!nextAllowed}
                onClick={() => setScreen(screen === "source" ? "condition" : "action")}
              >
                Далее
              </button>
            </div>
          </>
        ) : (
          <>
            {screen === "action" ? (
              <p className="quick-recap">{timing}</p>
            ) : (
              <Fold
                plain={!review}
                title="Когда"
                value={timing}
                open={
                  review && (typeof times === "string" || (rule.type === "event" && !validEvent))
                }
              >
                {timingFields}
              </Fold>
            )}
            {(review || screen === "action") && rule.type === "event" && (
              <>
                <button type="button" className="quick-rule" onClick={editCondition}>
                  <span>{rule.condition.type === "semantic" ? "По смыслу" : "Если"}</span>
                  {conditionLabel(rule.condition)}
                </button>
                <EventHint id={hintId} rule={rule} reminder={reminder} />
              </>
            )}
            {webRequired &&
              webAccess === "blocked" &&
              (review || screen === "action" || !webEvent(rule)) && (
                <p className="planner-error" role="alert">
                  {noWeb}
                </p>
              )}
            <Fold
              plain={!review}
              title={reminder ? "Напомнить" : "Что сделать"}
              value={text || "Введите текст"}
              open={review && (!text || !title)}
            >
              {actionFields}
            </Fold>
            <Fold
              plain={!review}
              title="Куда"
              value={
                invalid ? (
                  "Выберите получателя"
                ) : (
                  <>
                    {recipientLabel(delivery, available)}
                    {external(delivery) && channel?.account ? ` · ${channel.account}` : ""}
                  </>
                )
              }
              open={review && !!invalid}
            >
              {recipient}
            </Fold>
            {options && (
              <Fold
                plain={!review}
                title="Дополнительно"
                value={zone}
                open={review && typeof times === "string"}
              >
                {options}
              </Fold>
            )}
            {review && reminder && rule.type !== "event" && (
              <small>Луна напомнит без обращения к модели.</small>
            )}
            <p className="planner-muted">Для запуска компьютер и служба Luna должны работать.</p>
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
              <button
                type="button"
                className="planner-button"
                onClick={screen === "action" ? () => setScreen("condition") : cancel}
              >
                {screen === "action" ? "К условию" : "Отмена"}
              </button>
              <button
                className="btn btn--primary"
                type="submit"
                disabled={!canSave}
                aria-describedby={
                  rule.type === "event" && rule.condition.type === "semantic" ? hintId : undefined
                }
              >
                {busy
                  ? "Сохраняю…"
                  : task && task.state !== "done"
                    ? "Сохранить"
                    : type === "event"
                      ? "Включить правило"
                      : "Запланировать"}
              </button>
            </div>
          </>
        )}
      </fieldset>
    </form>
  );
}
