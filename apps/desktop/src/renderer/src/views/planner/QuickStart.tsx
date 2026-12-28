/** @jsxImportSource react */
import { type LunaClient, ServerError } from "@luna/client";
import type { ScheduleInput } from "@luna/protocol";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Icon, type IconName } from "../../components/Icon.tsx";
import { noWeb } from "./EventView.tsx";
import { parseQuickSchedule, quickTemplates } from "./quick-start.ts";
import "./quick-start.css";

const symbols: Record<string, IconName> = {
  frost: "sun",
  site: "search",
  files: "paperclip",
  time: "calendar",
  brief: "journal",
  signal: "send",
};

type Props = {
  client: LunaClient;
  sessionId: string | undefined;
  online: boolean;
  now: number;
  zone: string;
  initial: string;
  apply: (draft: ScheduleInput, phrase: string, online?: boolean, delay?: number) => void;
  leave: (phrase: string, screen: "manual" | "source" | "review") => void;
  resume: boolean;
};

export function QuickStart({
  client,
  sessionId,
  online,
  now,
  zone,
  initial,
  apply,
  leave,
  resume,
}: Props) {
  const [phrase, setPhrase] = useState(initial);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const request = useRef<AbortController | null>(null);
  const templates = useMemo(() => quickTemplates(now, zone), [now, zone]);
  const value = phrase.trim();
  const match = templates.find((item) => item.phrase === value);
  const blocked = match?.online && !online;
  const simple = useMemo(
    () => match?.input ?? parseQuickSchedule(value, now, zone),
    [match, value, now, zone],
  );
  const model = !!value && !simple;
  useEffect(() => {
    input.current?.focus();
  }, []);
  // Не применять ответ, пришедший после смены чата или закрытия панели. Сервер повторно проверяет сеть.
  // biome-ignore lint/correctness/useExhaustiveDependencies: смена адресата отменяет уже оплачиваемый запрос.
  useEffect(() => {
    setPending(false);
    setError("");
    return () => request.current?.abort();
  }, [client, sessionId]);

  function stop() {
    request.current?.abort();
    request.current = null;
    setPending(false);
    setError("");
  }

  async function prepare() {
    if (pending || !value || blocked) return;
    if (simple) {
      // Завтра и «через 10 секунд» считаем от нажатия, даже если форма долго стояла открытой.
      const at = Date.now();
      const draft = match
        ? quickTemplates(at, zone, !online).find((item) => item.id === match.id)?.input
        : parseQuickSchedule(value, at, zone);
      if (draft)
        apply(
          draft,
          value,
          match?.online,
          draft.rule.type === "once" && draft.rule.atMs ? draft.rule.atMs - at : undefined,
        );
      else setError("Проверьте дату и время.");
      return;
    }
    if (!sessionId) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setError("");
    try {
      const draft = await client.suggestSchedule(sessionId, value, zone, controller.signal);
      if (!controller.signal.aborted) apply(draft, value);
    } catch (reason) {
      if (!controller.signal.aborted)
        setError(
          reason instanceof ServerError && reason.detail
            ? reason.detail
            : "Не удалось разобрать фразу. Измените её или заполните поля вручную.",
        );
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        setPending(false);
      }
    }
  }

  return (
    <>
      <label className="quick-phrase">
        Что запланировать?
        <textarea
          ref={input}
          rows={3}
          maxLength={1000}
          value={phrase}
          placeholder="Напомни завтра в 09:00 забрать заказ"
          onInput={(event) => {
            stop();
            setPhrase(event.currentTarget.value);
          }}
        />
      </label>
      {model && (
        <small role="status">
          {!sessionId
            ? "Для разбора моделью выберите существующий чат. Шаблоны и ручная настройка доступны сразу."
            : "Модель выбранного чата получит фразу, дату и часовой пояс. Вы проверите результат перед сохранением."}
        </small>
      )}
      {blocked && (
        <p role="alert" className="planner-error">
          {noWeb}
        </p>
      )}
      {error && (
        <p className="planner-error" role="alert">
          {error}
        </p>
      )}
      {pending ? (
        <button className="planner-button" type="button" onClick={stop}>
          Отменить разбор
        </button>
      ) : (
        <button
          className="btn btn--primary"
          type="button"
          disabled={blocked || !value || (model && !sessionId)}
          onClick={prepare}
        >
          {model ? "Разобрать с Луной" : "Проверить"}
        </button>
      )}
      {resume && (
        <button className="planner-button" type="button" onClick={() => leave(phrase, "review")}>
          Вернуться к черновику
        </button>
      )}
      <div className="quick-links">
        <button type="button" className="planner-button" onClick={() => leave(phrase, "manual")}>
          <Icon name="edit" size={16} />
          Вручную
        </button>
        <button type="button" className="planner-button" onClick={() => leave(phrase, "source")}>
          <Icon name="tasks" size={16} />
          Событие по шагам
        </button>
      </div>
      <section className="quick-examples" aria-label="Шаблоны">
        <h3>Шаблоны</h3>
        {templates
          .filter((item) => !item.online || online)
          .map((item) => (
            <button
              type="button"
              key={item.id}
              onClick={() => {
                const draft = quickTemplates(Date.now(), zone, !online).find(
                  (t) => t.id === item.id,
                );
                if (draft) apply(draft.input, phrase.trim() ? phrase : draft.phrase, draft.online);
              }}
            >
              <Icon name={symbols[item.id] ?? "calendar"} size={18} />
              <span>
                {item.title}
                <small>{item.description}</small>
              </span>
              <Icon name="back" size={15} />
            </button>
          ))}
      </section>
    </>
  );
}

export function Fold({
  title,
  value,
  children,
  plain,
  open,
}: {
  title: string;
  value: ReactNode;
  children: ReactNode;
  plain?: boolean;
  open?: boolean;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (open && ref.current) ref.current.open = true;
  }, [open]);
  if (plain) return <>{children}</>;
  return (
    <details className="quick-fold" ref={ref}>
      <summary>
        <span>{title}</span>
        <strong>{value}</strong>
        <Icon name="back" size={15} />
      </summary>
      <div>{children}</div>
    </details>
  );
}
