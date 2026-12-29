/** @jsxImportSource react */
import type { AutomationsClient } from "@luna/client";
import {
  type AutomationCard,
  type AutomationConfig,
  type AutomationNode,
  transformFor,
} from "@luna/protocol";
import { type AutomationsStore, useAutomations } from "@luna/react";
import { useEffect, useState } from "react";
import { HttpFields } from "./HttpFields.tsx";
import { ScriptFields } from "./ScriptFields.tsx";
import { TableConfig } from "./TableConfig.tsx";
import "./options.css";
export type StepContext = {
  store: AutomationsStore;
  automationId: string;
  version: number;
  published: boolean;
};

const connections = (api: AutomationsClient, signal: AbortSignal) => api.httpConnections(signal);
const recipients = async (api: AutomationsClient, signal: AbortSignal) =>
  (await api.recipients(signal)).items;

function useStepList<T>(
  store: AutomationsStore,
  read: ((api: AutomationsClient, signal: AbortSignal) => Promise<T[]>) | null,
) {
  const { sessionId, selectedId, enabled, connectionLost } = useAutomations(store);
  const [items, setItems] = useState<T[] | null | undefined>(null);
  useEffect(() => {
    setItems(null);
    if (!read || !enabled || connectionLost) return;
    const ctl = new AbortController();
    store
      .inspect(
        selectedId,
        (api, signal) => {
          if (api.sessionId !== sessionId) throw Error("scope_changed");
          return read(api, signal);
        },
        ctl.signal,
      )
      .then((rows) => {
        if (!ctl.signal.aborted) setItems(rows);
      })
      .catch(() => {
        if (!ctl.signal.aborted) setItems(undefined);
      });
    return () => ctl.abort();
  }, [store, sessionId, selectedId, enabled, connectionLost, read]);
  return items;
}

function RequestOptions({
  node,
  store,
  change,
}: {
  node: AutomationNode;
  store: AutomationsStore;
  change: (node: AutomationNode) => void;
}) {
  const items = useStepList(store, node.config.ref !== undefined ? connections : null);
  return <HttpFields node={node} onChange={change} connections={items} />;
}
export function ChatPicker({
  node,
  store,
  change,
}: {
  node: AutomationNode;
  store: AutomationsStore;
  change: (node: AutomationNode) => void;
}) {
  const items = useStepList(store, recipients);
  const active = node.config.recipient;
  const id = active && typeof active === "object" && "ref" in active ? String(active.ref) : "";
  if (items === undefined) return <p role="alert">Не удалось загрузить чаты этой области.</p>;
  if (!items?.length)
    return (
      <small>
        {items
          ? "В этой области пока нет чатов. Создайте чат или выберите другой шаг."
          : "Загрузка чатов…"}
      </small>
    );
  const counts = new Map<string, number>();
  for (const { title } of items) counts.set(title, (counts.get(title) ?? 0) + 1);
  return (
    <label>
      {node.type === "signal"
        ? "Чат для входящих сообщений Telegram"
        : "Куда отправлять уведомление"}
      <select
        value={id}
        onChange={(e) => {
          const target = items.find((i) => i.recipient.ref === e.target.value);
          if (target) change({ ...node, config: { ...node.config, recipient: target.recipient } });
        }}
      >
        <option value="" disabled>
          Выберите чат
        </option>
        {items.map((item) => (
          <option key={item.recipient.ref} value={item.recipient.ref}>
            {counts.get(item.title) === 1
              ? item.title
              : `${item.title} · ${item.recipient.ref.slice(-8)}`}
          </option>
        ))}
      </select>
    </label>
  );
}
function IntakeLink({ ctx, node }: { ctx: StepContext; node: AutomationNode }) {
  const { sessionId, selectedId, enabled, connectionLost } = useAutomations(ctx.store);
  if (!ctx.version || !ctx.published)
    return (
      <small>
        Сначала опубликуйте сценарий. Затем здесь можно создать локальный адрес для приёма данных.
      </small>
    );
  if (selectedId !== ctx.automationId || (!enabled && !connectionLost)) return null;
  return (
    <IntakeControls
      key={JSON.stringify([sessionId, selectedId, node.nodeId, ctx.version])}
      ctx={ctx}
      node={node}
      available={enabled && !connectionLost}
    />
  );
}

function IntakeControls({
  ctx,
  node,
  available,
}: {
  ctx: StepContext;
  node: AutomationNode;
  available: boolean;
}) {
  const [enabled, setEnabled] = useState<boolean>();
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState(false);
  const { store, automationId, version } = ctx;
  const { nodeId } = node;
  useEffect(() => {
    if (!available) {
      setEnabled(undefined);
      setConfirm(false);
      return;
    }
    if (busy || enabled !== undefined) return;
    setError("");
    let current = true;
    store
      .inspect(automationId, (api) => api.intake(automationId, nodeId, version, "status"))
      .then((r) => {
        if (!current) return;
        setEnabled(r.enabled);
        if (!r.enabled) setUrl("");
      })
      .catch(() => {
        if (current) setError("Не удалось проверить адрес");
      });
    return () => {
      current = false;
    };
  }, [store, automationId, version, nodeId, available, enabled, busy]);
  const blocked = !available || busy || enabled === undefined;
  async function manage(action: "rotate" | "revoke") {
    if (blocked) return;
    setBusy(true);
    try {
      const result = await store.command((api) =>
        api.intake(automationId, nodeId, version, action),
      );
      // Ответ команды, начатой до обрыва, не заменяет проверку после восстановления.
      setEnabled((previous) => (previous === undefined ? undefined : result.enabled));
      setConfirm(false);
      setUrl(result.url ?? "");
      setError("");
    } catch {
      setError("Не удалось изменить адрес. Проверьте, активен ли сценарий.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <fieldset className="ae-intake">
      <legend>Адрес на этом компьютере</legend>
      <small>
        {node.type === "form"
          ? "Откройте адрес в браузере, чтобы заполнить форму."
          : "Принимает POST с JSON до 64 КБ. Для повторной отправки используйте тот же Idempotency-Key."}
      </small>
      {enabled && <p role="status">Приём включён</p>}
      {url && (
        <>
          <input
            aria-label="Локальный адрес"
            readOnly
            onFocus={(e) => e.currentTarget.select()}
            value={url}
          />
          <small>
            Сохраните адрес сейчас. Он виден один раз. По нему можно запускать сценарий.
          </small>
        </>
      )}
      {confirm ? (
        <>
          <p>Старый адрес перестанет работать.</p>
          <button type="button" onClick={() => setConfirm(false)}>
            Отмена
          </button>
        </>
      ) : null}
      <button
        type="button"
        disabled={blocked}
        onClick={() => (enabled && !confirm ? setConfirm(true) : manage("rotate"))}
      >
        {enabled ? (confirm ? "Заменить адрес" : "Получить новый адрес") : "Создать адрес"}
      </button>
      {enabled && !confirm && (
        <button type="button" disabled={blocked} onClick={() => manage("revoke")}>
          Отключить приём
        </button>
      )}
      {error && <p role="alert">{error}</p>}
    </fieldset>
  );
}
const models = [
  "ai",
  "model",
  "analyze",
  "extract",
  "summarize",
  "verify",
  "agent",
  "team",
  "semantic",
  "classify",
];
export function StepOptions({
  node,
  change,
  ctx,
  cards = [],
}: {
  cards?: AutomationCard[];
  node: AutomationNode;
  change: (n: AutomationNode) => void;
  ctx?: StepContext | undefined;
}) {
  const { type, config } = node;
  function update(patch: AutomationConfig) {
    change({ ...node, config: { ...config, ...patch } });
  }
  function text(key: string, label: string, fallback = "", area = false) {
    const attrs = {
      value: String(config[key] ?? fallback),
      onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
        update({ [key]: e.target.value }),
    };
    return area ? (
      <label>
        {label}
        <textarea rows={3} {...attrs} />
      </label>
    ) : (
      <label>
        {label}
        <input {...attrs} />
      </label>
    );
  }
  function options(key: string, label: string, choices: Record<string, string>, fallback: string) {
    return (
      <label>
        {label}
        <select
          value={String(config[key] ?? fallback)}
          onChange={(e) => update({ [key]: e.target.value })}
        >
          {Object.entries(choices).map(([value, name]) => (
            <option key={value} value={value}>
              {name}
            </option>
          ))}
        </select>
      </label>
    );
  }
  const actions =
    type === "email" || type === "calendar"
      ? cards.filter((c) => c.type.startsWith("action.") && !c.unavailable && c.parameters)
      : [];
  const transform = transformFor(type);
  const window =
    config.window && typeof config.window === "object" && "kind" in config.window
      ? config.window
      : null;
  const isGroup = window && ("n" in window || "ms" in window);
  const branches = config.branches;
  return (
    <>
      {type === "notify" &&
        (cards.some((c) => c.type === "notify" && c.telegramUnavailable === false) ||
          config.target === "telegram") && (
          <label>
            Канал уведомления
            <select
              value={config.target === "telegram" ? "telegram" : "chat"}
              onChange={(e) => update({ target: e.target.value })}
            >
              <option value="chat">Чат Luna</option>
              <option
                value="telegram"
                disabled={
                  !cards.some((c) => c.type === "notify" && c.telegramUnavailable === false)
                }
              >
                Telegram
              </option>
            </select>
          </label>
        )}
      {type === "notify" && ctx?.store.getSnapshot().sessionId.startsWith("auto_") && (
        <ChatPicker node={node} store={ctx.store} change={change} />
      )}
      {type === "schedule" &&
        config.rule &&
        typeof config.rule === "object" &&
        "type" in config.rule &&
        config.rule.type === "cron" && (
          <label>
            Расписание cron
            <input
              value={String("cron" in config.rule ? config.rule.cron : "")}
              onChange={(e) => update({ rule: { type: "cron", cron: e.target.value } })}
            />
          </label>
        )}
      {type === "form" && (
        <>
          {text("fields", "Обязательные поля", "name, email, message")}
          <small>Разделите имена запятыми. Например, имя, город, вопрос.</small>
        </>
      )}
      {(type === "webhook" || type === "form") && ctx && <IntakeLink ctx={ctx} node={node} />}
      {type === "request" &&
        (ctx ? (
          <RequestOptions node={node} change={change} store={ctx.store} />
        ) : (
          <HttpFields node={node} onChange={change} />
        ))}
      {type === "script" && <ScriptFields node={node} onChange={change} />}
      {type === "records" && <TableConfig node={node} change={change} store={ctx?.store} />}
      {(type === "email" || type === "calendar") &&
        (actions.length ? (
          <label>
            Действие подключения
            <select
              value={typeof config.action === "string" ? config.action : ""}
              onChange={(e) => change({ ...node, config: { action: e.target.value } })}
            >
              <option value="" disabled>
                Выберите действие плагина или MCP
              </option>
              {actions.map((c) => (
                <option key={c.type} value={c.type}>
                  {c.title} · {c.category}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <p role="status">Подключите подходящий плагин или сервер MCP в разделе «Плагины».</p>
        ))}
      {(transform ||
        [
          "read",
          "write",
          "move",
          "csv",
          "ocr",
          "log",
          "template",
          "calculate",
          "transform",
          "request",
          "script",
          "records",
          "approval",
        ].includes(type)) &&
        options(
          "onError",
          "При ошибке",
          {
            smart: "Решить автоматически",
            branch: "Перейти на выход «Ошибка»",
            retry: "Повторить, если безопасно",
            skip: "Пропустить",
            stop: "Остановить сценарий",
          },
          "smart",
        )}
      {type === "signal" && (
        <>
          <label>
            Название сигнала
            <input
              value={String(config.name ?? "")}
              onInput={(e) => {
                const { recipient: _old, ...rest } = config;
                change({ ...node, config: { ...rest, name: e.currentTarget.value } });
              }}
            />
          </label>
          {config.name === "telegram" &&
            ctx?.store.getSnapshot().sessionId.startsWith("auto_") &&
            (cards.find((c) => c.type === "signal")?.telegramUnavailable ? (
              <small>Telegram недоступен в этом окружении.</small>
            ) : (
              <>
                <ChatPicker node={node} store={ctx.store} change={change} />
                <small>
                  После публикации новые сообщения из Telegram в выбранном чате и сведения о
                  вложениях будут передаваться сценарию.
                </small>
              </>
            ))}
        </>
      )}
      {transform && (
        <>
          {transform.choices
            ? options(
                "arg",
                transform.label,
                Object.fromEntries(transform.choices.map((x) => [x, x])),
                transform.arg,
              )
            : text("arg", transform.label, transform.arg)}
          {type === "replaceText" && text("replace", "Заменить на")}
        </>
      )}
      {models.includes(type) && (
        <>
          {text("prompt", "Задача для модели", "", true)}
          {type === "classify" && (
            <label>
              Варианты ответа
              <input
                value={Array.isArray(config.labels) ? config.labels.join(",") : ""}
                onChange={(e) => update({ labels: e.target.value.split(",") })}
              />
            </label>
          )}
          {type === "verify" && text("criteria", "Критерий проверки")}
          {type === "extract" && (
            <label>
              Текстовые поля через запятую
              <input
                value={
                  config.fields && typeof config.fields === "object"
                    ? Object.keys(config.fields).join(",")
                    : ""
                }
                onChange={(e) =>
                  update({
                    fields: Object.fromEntries(
                      e.target.value.split(",").map((key) => [key.trim(), "string"]),
                    ),
                  })
                }
              />
            </label>
          )}
          <label>
            <input
              type="checkbox"
              checked={config.cache === true}
              onChange={(e) => update({ cache: e.target.checked })}
            />
            Повторно использовать результат для тех же данных
          </label>
        </>
      )}
      {type === "loop" &&
        options(
          "kind",
          "Цикл",
          {
            repeat: "Повторить несколько раз",
            each: "Для каждого элемента",
            while: "Пока условие верно",
            until: "До выполнения условия",
          },
          "repeat",
        )}
      {type === "join" &&
        options(
          "mode",
          "Как ждать ветви",
          {
            all: "Дождаться всех",
            first: "Первый успешный результат",
            each: "Каждый результат отдельно",
          },
          "all",
        )}
      {type === "switch" &&
        options(
          "mode",
          "Какие условия использовать",
          { first: "Первое совпадение", all: "Все совпадения" },
          "first",
        )}
      {type === "parallel" && (
        <label>
          Выходы через запятую
          <input
            value={
              Array.isArray(branches)
                ? branches
                    .map((x) => (x && typeof x === "object" && "port" in x ? x.port : x))
                    .join(",")
                : ""
            }
            onChange={(e) =>
              update({
                branches: e.target.value.split(",").map((s) => s.trim()),
              })
            }
          />
        </label>
      )}
      {type === "collect" && (
        <>
          <label>
            Собирать результаты
            <select
              value={String(window?.kind ?? "batch")}
              onChange={(e) => {
                const kind = e.target.value;
                update({
                  window:
                    kind === "count"
                      ? { kind, n: 10 }
                      : kind === "batch"
                        ? { kind }
                        : { kind, ms: 60000 },
                });
              }}
            >
              <option value="batch">Из одного запуска</option>
              <option value="count">По количеству</option>
              <option value="interval">Через интервал</option>
              <option value="quiet">После последнего события</option>
            </select>
          </label>
          {isGroup && (
            <label>
              {"n" in window ? "Количество" : "Секунды"}
              <input
                type="number"
                min={1}
                value={Number(
                  "n" in window ? window.n : "ms" in window ? Number(window.ms) / 1000 : 0,
                )}
                onChange={(e) =>
                  update({
                    window: {
                      ...window,
                      ...("n" in window
                        ? { n: Number(e.target.value) }
                        : { ms: Number(e.target.value) * 1000 }),
                    },
                  })
                }
              />
            </label>
          )}
        </>
      )}
    </>
  );
}
