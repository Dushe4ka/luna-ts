/** @jsxImportSource react */
import type { LunaClient } from "@luna/client";
import type { AutomationNode, AutomationSuggestion, AutomationVersion } from "@luna/protocol";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  compileDraft,
  numericComparison,
  type Rule,
  readRule,
} from "../views/automation/conditionRules.ts";
import { Glyph } from "../views/automation/Glyph.tsx";
import { AutomationSketch } from "./AutomationSketch.tsx";
import { plural } from "./ToolSummary.tsx";
import "./chat-automation.css";

type Props = {
  client: LunaClient;
  sessionId: string;
  turnId: string;
  workdir: string | null;
  suggestion: AutomationSuggestion;
  open: (id: string) => void;
};

function needsChat({ type, config }: AutomationNode) {
  return (
    type === "notify" ||
    (type === "signal" && config.name === "telegram") ||
    (type === "approval" && config.telegram === true)
  );
}

// Карточка принадлежит ходу. После повторного входа открываем текущую версию
// схемы. Не перезаписываем внесённые позже правки исходным предложением.
function readLink(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export default function ChatAutomation(props: Props) {
  const { suggestion, sessionId, turnId, open } = props;
  const key = `luna.automation.link.${JSON.stringify([sessionId, turnId])}`;
  const [saved, setSaved] = useState(() => readLink(key));
  const [peek, show] = useState(false);
  const count = suggestion.content.graph.nodes.length;
  function enter(id: string) {
    setSaved(id);
    try {
      localStorage.setItem(key, id);
    } catch {
      /* Повтор с тем же requestId обработает сервер. */
    }
    show(false);
    open(id);
  }
  return (
    <>
      <button
        className="suggestion-card"
        type="button"
        aria-haspopup={saved ? undefined : "dialog"}
        onClick={() => (saved ? open(saved) : show(true))}
      >
        <AutomationSketch graph={suggestion.content.graph} mini />
        <span>
          <strong>{suggestion.title}</strong>
          <small>
            {saved
              ? "Открыть автоматизацию"
              : `Автоматизация · ${count} ${plural(count, ["шаг", "шага", "шагов"])}`}
          </small>
        </span>
        <Glyph name="right" size={17} />
      </button>
      {peek && <Preview {...props} open={enter} close={() => show(false)} />}
    </>
  );
}

type Field = { id: string; key: string; title: string; value: string; rule?: Rule };
function fields(nodes: AutomationNode[]) {
  const result: Field[] = [];
  for (const [i, n] of nodes.entries()) {
    const id = n.nodeId;
    const name = n.label || `Шаг ${i + 1}`;
    for (const [key, title] of [
      ["folder", "Папка"],
      ["pattern", "Маска файлов"],
      ["table", "Таблица"],
      ["url", "Адрес источника"],
    ] as const) {
      if (!["file", "table", "records", "rss", "web"].includes(n.type)) continue;
      const value = n.config[key];
      if (typeof value === "string") result.push({ id, key, title: `${title} · ${name}`, value });
    }
    if (n.type === "if" || n.type === "filter") {
      const rule = readRule(n.inputs.condition, nodes);
      if (rule && numericComparison(rule))
        result.push({ id, key: "condition", title: `Порог · ${name}`, value: rule.value, rule });
    }
  }
  return result.slice(0, 6);
}

function edited(
  original: AutomationVersion,
  inputs: Field[],
  telegram: boolean,
  delivery: ReadonlyMap<string, boolean>,
) {
  const version = structuredClone(original);
  const { nodes } = version.graph;
  for (const { id, key, value, rule } of inputs) {
    const node = nodes.find((n) => n.nodeId === id);
    if (!node) continue;
    if (rule) {
      if (rule.value === value) continue;
      const binding = compileDraft(
        { manual: false, rule: { ...rule, value }, raw: "" },
        node.inputs.condition,
        nodes,
        true,
      );
      if (typeof binding === "string") return binding;
      node.inputs.condition = binding;
    } else {
      if (!value.trim()) return "Заполните параметры схемы.";
      node.config[key] = value;
    }
  }
  for (const node of nodes) {
    if (node.type !== "notify" || !delivery.has(node.nodeId)) continue;
    const external = delivery.get(node.nodeId);
    if ((node.config.target === "telegram") === external) continue;
    node.config.target = external ? "telegram" : "chat";
    if (["В Telegram", "В Luna", "В чат Luna"].includes(node.label ?? ""))
      node.label = external ? "В Telegram" : "В Luna";
  }
  const approval = nodes.find((n) => n.type === "approval");
  if (approval && !!approval.config.telegram !== telegram) approval.config.telegram = telegram;
  return version;
}

function Preview({
  client,
  workdir,
  suggestion,
  sessionId,
  turnId,
  open,
  close,
}: Props & { close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const ctl = useRef<AbortController | null>(null);
  const { nodes } = suggestion.content.graph;
  const approvals = nodes.filter((n) => n.type === "approval");
  const [telegram, setTelegram] = useState(approvals[0]?.config.telegram === true);
  const notifications = nodes.filter((n) => n.type === "notify");
  const [delivery, setDelivery] = useState(() => new Map<string, boolean>());
  const [canNotify, setCanNotify] = useState(false);
  const [connected, setConnected] = useState(false);
  const [inputs, setInputs] = useState(() => fields(nodes));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useMemo(
    () => edited(suggestion.content, inputs, telegram, delivery),
    [suggestion, inputs, telegram, delivery],
  );
  const changed =
    typeof pending !== "string" && JSON.stringify(pending) !== JSON.stringify(suggestion.content);
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => {
      ctl.current?.abort();
      dialog?.close();
    };
  }, []);
  useEffect(() => {
    if (approvals.length !== 1 && !notifications.length) return;
    const controller = new AbortController();
    void client
      .automations(sessionId)
      .currentRecipient(controller.signal)
      .then((target) => {
        if (controller.signal.aborted) return;
        setConnected(target?.telegram === true);
        setCanNotify(target?.telegramNotify === true);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [client, sessionId, approvals.length, notifications.length]);
  async function save() {
    if (typeof pending === "string" || ctl.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    ctl.current = controller;
    setError("");
    setBusy(true);
    try {
      const scope = await client.automationScope(
        workdir === null ? { kind: "personal" } : { kind: "project", workdir },
        signal,
      );
      const api = client.automations(scope.sessionId);
      const content = structuredClone(pending);
      const destinations = content.graph.nodes.filter(needsChat);
      if (destinations.length) {
        const target = await client.automations(sessionId).currentRecipient(signal);
        if (!target || target.recipient.ref.replace(/^chat_\d+_/, "") !== sessionId) {
          setError("Исходный чат недоступен для доставки в этом проекте.");
          return;
        }
        if (
          !target.telegramNotify &&
          destinations.some((node) => node.type === "notify" && node.config.target === "telegram")
        ) {
          setCanNotify(false);
          setError("Telegram недоступен для этого чата. Выберите доставку в Luna.");
          return;
        }
        if (!target.telegram && destinations.some((node) => node.type === "approval")) {
          setConnected(false);
          setError("Telegram недоступен для этого чата. Выберите согласование в Luna.");
          return;
        }
        for (const node of destinations) node.config.recipient = target.recipient;
      }
      signal.throwIfAborted();
      const draft = await api.createDraft(
        {
          requestId: `chat_${sessionId.length}_${sessionId}_${turnId}`,
          expectedRevision: 0,
          expectedDraftRevision: 0,
          baseVersion: 0,
          title: suggestion.title,
          content,
        },
        signal,
      );
      if (!signal.aborted) open(draft.automationId);
    } catch {
      if (!signal.aborted)
        setError("Не удалось открыть черновик. Проверьте доступ к проекту и повторите.");
    } finally {
      ctl.current = null;
      if (!signal.aborted) setBusy(false);
    }
  }
  return (
    <dialog
      ref={ref}
      aria-labelledby={heading}
      className="suggestion-preview"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
    >
      <header>
        <h2 id={heading}>{suggestion.title}</h2>
        <button type="button" aria-label="Закрыть" disabled={busy} onClick={close}>
          <Glyph name="close" />
        </button>
      </header>
      <p>
        {changed
          ? "Параметры изменены. Проверьте обновлённую схему в редакторе."
          : suggestion.summary}
      </p>
      <AutomationSketch
        graph={typeof pending === "string" ? suggestion.content.graph : pending.graph}
      />
      <fieldset disabled={busy}>
        {inputs.map((f, i) => (
          <label key={JSON.stringify([f.id, f.key])}>
            {f.title}
            <input
              value={f.value}
              maxLength={2048}
              inputMode={f.rule ? "decimal" : "text"}
              onChange={(e) => {
                const value = e.currentTarget.value;
                setError("");
                setInputs((old) => old.map((a, k) => (i === k ? { ...a, value } : a)));
              }}
            />
          </label>
        ))}
      </fieldset>
      {notifications.map((node, index) => {
        const external = delivery.get(node.nodeId) ?? node.config.target === "telegram";
        if (!canNotify && !external) return null;
        const choose = (value: boolean) => {
          setError("");
          setDelivery((old) => new Map(old).set(node.nodeId, value));
        };
        return (
          <fieldset key={node.nodeId} className="suggestion-target" disabled={busy}>
            <legend>
              {notifications.length === 1
                ? "Куда отправить уведомление"
                : `Уведомление ${index + 1} · ${node.label || "Канал"}`}
            </legend>
            <button type="button" aria-pressed={!external} onClick={() => choose(false)}>
              <Glyph name="bell" />В Luna
            </button>
            <button
              type="button"
              aria-pressed={external}
              disabled={!canNotify}
              onClick={() => choose(true)}
            >
              <Glyph name="tg" />В Telegram
            </button>
          </fieldset>
        );
      })}
      {approvals.length === 1 && (connected || telegram) && (
        <fieldset className="suggestion-target" disabled={busy}>
          <legend>Запрашивать согласование</legend>
          <button
            type="button"
            aria-pressed={!telegram}
            onClick={() => {
              setTelegram(false);
              setError("");
            }}
          >
            <Glyph name="bell" />В Luna
          </button>
          <button
            type="button"
            aria-pressed={telegram}
            disabled={!connected}
            onClick={() => {
              setTelegram(true);
              setError("");
            }}
          >
            <Glyph name="tg" />
            Через Telegram
          </button>
        </fieldset>
      )}
      {typeof pending !== "string" && pending.graph.nodes.some(needsChat) && (
        <small>
          {pending.graph.nodes.some((n) => n.type === "notify" && n.config.target === "telegram")
            ? "Уведомление получит аккаунт Telegram, подключённый к этому чату."
            : "Для доставки будет выбран этот чат."}
        </small>
      )}
      {(error || typeof pending === "string") && (
        <p role="alert">{typeof pending === "string" ? pending : error}</p>
      )}
      <footer>
        <small>Откроется черновик без запуска.</small>
        <button
          type="button"
          className="btn btn--primary"
          disabled={busy || typeof pending === "string"}
          onClick={save}
        >
          {busy ? "Сохраняю…" : "Открыть в редакторе"} <Glyph name="right" size={16} />
        </button>
      </footer>
    </dialog>
  );
}
