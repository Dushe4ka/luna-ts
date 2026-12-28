/** @jsxImportSource react */
import { type LunaClient, ServerError } from "@luna/client";
import {
  type ChannelStatus,
  describeEvent,
  type EventPreview,
  type EventRule,
} from "@luna/protocol";
import { useContext, useEffect, useId, useRef, useState } from "react";
import { Icon } from "../../components/Icon.tsx";
import { ChannelOffline } from "../../state/channel.ts";
import "./events.css";

export const noWeb = "Сайты недоступны при текущих настройках сети.";

export function EventHint({
  rule,
  reminder,
  id,
}: {
  rule: EventRule;
  reminder: boolean;
  id: string;
}) {
  if (rule.condition.type !== "semantic")
    return reminder ? (
      <small id={id} className="event-hint">
        Луна добавит к тексту сводку события без обращения к модели.
      </small>
    ) : null;
  return (
    <small id={id} className="event-hint">
      <strong>Один запрос при новых данных.</strong> Модель чата получит критерий и фрагменты данных
      без доступа к истории и инструментам.{" "}
      {reminder
        ? "Краткая сводка совпадения придёт в уведомлении без второго запроса."
        : "Только при совпадении агент снова вызовет модель."}
    </small>
  );
}

export type WebAccess = "allowed" | "checking" | "blocked";

// При списке разрешённых адресов Telegram закрыт даже в режиме online.
// Уточняем режим из локального каталога чата. Сам URL проверяет сервер.
export function useEventWeb(
  client: LunaClient | null,
  sessionId: string | undefined,
  status: ChannelStatus | undefined,
  checking = false,
): WebAccess {
  const offline = useContext(ChannelOffline);
  const [allowed, setAllowed] = useState<{
    client: LunaClient;
    sessionId: string;
    status: ChannelStatus;
  }>();
  useEffect(() => {
    if (offline || status?.state !== "closed" || !sessionId || !client?.listPlugins) {
      setAllowed(undefined);
      return;
    }
    const controller = new AbortController();
    const finish = (online: boolean) => {
      if (!controller.signal.aborted)
        setAllowed(online ? { client, sessionId, status } : undefined);
    };
    void client.listPlugins(sessionId, { limit: 1 }, controller.signal).then(
      (page) => finish(page.mode === "online"),
      () => finish(false),
    );
    return () => controller.abort();
  }, [client, sessionId, offline, status]);
  if (offline || !client || !status) return "blocked";
  if (checking) return "checking";
  if (status.state !== "closed") return "allowed";
  if (allowed?.client !== client || allowed.sessionId !== sessionId) return "blocked";
  // На время повторной проверки оставляем пробу на экране, но блокируем новые действия.
  return allowed.status === status ? "allowed" : "checking";
}

export function intervalLabel(seconds: number) {
  if (seconds % 3600 === 0) return `${seconds / 3600} ч`;
  if (seconds % 60 === 0) return `${seconds / 60} мин`;
  return `${seconds} с`;
}

export function when(rule: EventRule) {
  const { source } = rule;
  if (source.type === "signal") return `Сигнал «${source.name}» · сразу`;
  const description =
    source.type === "web"
      ? `${source.mode === "posts" ? "Новые публикации" : "Изменение страницы"} · ${source.url}`
      : describeEvent({ ...rule, condition: { type: "always" } });
  return `${description} · интервал ${intervalLabel(rule.intervalSeconds)}`;
}

export function conditionLabel(condition: EventRule["condition"]) {
  if (condition.type === "semantic") return condition.text;
  if (condition.type === "always") return "Без условий";
  if (condition.type === "csv")
    return `CSV · отставание от плана больше ${String(condition.threshold).replace(".", ",")}%`;
  const prefix = { contains: "Есть фраза", any: "Есть хотя бы одно", all: "Есть все" };
  return `${prefix[condition.type]} «${condition.text}»`;
}

export type RuleField = "source" | "condition" | "text";

export function EventSummary({
  rule,
  text,
  edit,
}: {
  rule: EventRule;
  text: string;
  edit?: ((field: RuleField) => void) | undefined;
}) {
  const steps = [
    ["source", "Когда", when(rule)],
    ["condition", "Если", conditionLabel(rule.condition)],
    ["text", "Тогда", text],
  ] as const;
  return (
    <div className="event-steps">
      {steps.map(([field, title, value]) => {
        const content = (
          <>
            <span>{title}</span>
            {field === "condition" ? (
              <bdi>
                <span className="event-method">
                  {rule.condition.type === "semantic" ? "По смыслу" : "По правилам"}
                </span>
                <bdi>{value}</bdi>
              </bdi>
            ) : (
              <bdi>{value}</bdi>
            )}
          </>
        );
        return edit ? (
          <button
            type="button"
            key={field}
            title="Изменить в планировщике"
            onClick={() => edit(field)}
          >
            {content}
            <Icon name="edit" size={15} />
          </button>
        ) : (
          <div key={field}>{content}</div>
        );
      })}
    </div>
  );
}

type ProbeProps = {
  client: Partial<Pick<LunaClient, "previewEvent">>;
  sessionId: string | undefined;
  rule: EventRule;
  disabled: boolean;
  hintId: string;
};

export function EventProbe(props: ProbeProps) {
  if (!props.sessionId) return <small>Для пробы выберите существующий чат.</small>;
  return <Probe key={JSON.stringify([props.sessionId, props.rule])} {...props} />;
}

const labels = {
  match: "Условие выполнено",
  skip: "Событие будет пропущено",
  empty: "Нет данных для пробы",
  error: "Не удалось проверить",
};

function Probe({ client, sessionId, rule, disabled, hintId }: ProbeProps) {
  const description = useId();
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<EventPreview | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function check() {
    if (disabled || !sessionId || !client.previewEvent || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setBusy(true);
    setResult(null);
    try {
      const response = await client.previewEvent(sessionId, rule, signal);
      if (!signal.aborted) setResult(response);
    } catch (error) {
      if (!signal.aborted)
        setResult({
          status: "error",
          detail:
            error instanceof ServerError && error.detail
              ? error.detail
              : "Проверьте доступ к источнику и повторите пробу.",
          examples: [],
        });
    } finally {
      request.current = null;
      if (!signal.aborted) setBusy(false);
    }
  }
  const isSignal = rule.source.type === "signal";
  const semantic = rule.condition.type === "semantic";
  return (
    <div className="event-probe">
      <div>
        <button
          className="btn btn--small"
          type="button"
          onClick={() => void check()}
          aria-busy={busy}
          aria-describedby={semantic && !isSignal ? `${hintId} ${description}` : description}
          disabled={disabled || busy || !client.previewEvent}
        >
          {busy ? "Проверяю…" : "Проба"}
        </button>
        <small id={description}>
          {isSignal
            ? "Только пример для локального API. Без отправки сигнала и вызова модели."
            : semantic
              ? "Модель расходует токены, только если есть данные. Без записи в историю, действий и уведомлений."
              : "На текущих данных, без модели, записи в историю, действий и уведомлений."}
        </small>
      </div>
      <div role="status" aria-live="polite">
        {result && (
          <>
            <strong data-status={result.status}>
              {isSignal && result.status === "empty"
                ? "Как передать сигнал"
                : labels[result.status]}
            </strong>
            <p>{result.detail}</p>
            {result.examples.length > 0 && (
              <ul>
                {Array.from(new Set(result.examples), (example) => (
                  <li key={example}>
                    <bdi>{example}</bdi>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </div>
  );
}
