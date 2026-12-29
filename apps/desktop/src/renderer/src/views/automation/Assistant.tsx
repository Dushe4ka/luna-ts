/** @jsxImportSource react */

import { AutomationConfig, type AutomationNode } from "@luna/protocol";
import { useAutomations } from "@luna/react";
import { useState } from "react";
import { Debugger } from "./Debugger.tsx";
import { type EditorTools, type GraphEdit, subgraph } from "./Editor.tsx";
import { title } from "./Graph.tsx";
import { DraftReviewPanel, differences, Library } from "./Library.tsx";
import { Runs } from "./Runs.tsx";

export { DraftReviewPanel, type ReviewProps } from "./Library.tsx";

function Selection({ tools, node }: { tools: EditorTools; node: AutomationNode }) {
  const { cards = [], draft, path, apply, conflict } = tools;
  const [label, setLabel] = useState(node.label ?? "");
  const limits = AutomationConfig.safeParse(node.config.limits ?? {}).data;
  const run = AutomationConfig.safeParse(limits?.run ?? {}).data;
  const [runTokens, setRunTokens] = useState(String(run?.tokens ?? ""));
  const [usd, setUsd] = useState(String(run?.usd ?? ""));
  const [limit, setLimit] = useState(String(node.config.maxTokens ?? ""));
  const [proposal, setProposal] = useState<{
    base: typeof draft.content;
    edit: GraphEdit;
    changes: string[];
  } | null>(null);
  const graph = subgraph(draft.content.graph, path);
  if (!graph) return null;
  const card = cards.find((c) => c.type === node.type && c.version === node.version);
  const ai =
    card?.requires.includes("model") ||
    [
      "agent",
      "team",
      "ai",
      "model",
      "summarize",
      "extract",
      "classify",
      "semantic",
      "verify",
      "analyze",
    ].includes(node.type);
  const amount = Number(limit);
  const valid =
    !!limits &&
    !!run &&
    (!limit || (Number.isSafeInteger(amount) && amount > 0 && amount <= 1_000_000)) &&
    (!runTokens || (Number.isSafeInteger(Number(runTokens)) && Number(runTokens) >= 0)) &&
    (!usd || (Number.isFinite(Number(usd)) && Number(usd) >= 0));
  const changes: string[] = [];
  const config = { ...node.config };
  const cap = { ...run };
  function update(target: AutomationConfig, key: string, value: string, description: string) {
    if (String(target[key] ?? "") === value) return;
    changes.push(
      `${description} · ${String(target[key] ?? "по умолчанию")} → ${value || "по умолчанию"}`,
    );
    if (value) target[key] = Number(value);
    else delete target[key];
  }
  update(cap, "tokens", runTokens, "Токены на запуск");
  update(cap, "usd", usd, "Стоимость запуска, $");
  if (changes.length) config.limits = { ...limits, run: cap };
  update(config, "maxTokens", limit, "Токены ответа");
  const name = title(node, cards);
  const outgoing = graph.edges.filter((e) => e.from.nodeId === node.nodeId);
  const incoming = graph.edges.filter((e) => e.to.nodeId === node.nodeId);
  function propose(edit: GraphEdit, changes: string[]) {
    setProposal({ base: draft.content, edit, changes });
  }
  return (
    <>
      <strong>
        {name} · {node.type}
      </strong>
      <p>
        Вход — {incoming.map((e) => e.from.nodeId).join(", ") || "начало цепочки"}. Выход —{" "}
        {outgoing.map((e) => `${e.from.port} → ${e.to.nodeId}`).join(", ") || "конец цепочки"}.
      </p>
      {card?.requires.length ? <p>Нужен доступ · {card.requires.join(", ")}</p> : null}
      {card?.unavailable && <p role="status">{card.unavailable}</p>}
      <div className="ae-row">
        <label>
          Новое название шага
          <input value={label} onInput={(e) => setLabel(e.currentTarget.value)} />
        </label>
        <button
          type="button"
          disabled={!label.trim() || label.trim() === name}
          onClick={() =>
            propose({ kind: "change", node: { ...node, label: label.trim() } }, [
              `${name} → ${label.trim()}`,
            ])
          }
        >
          Предложить переименование
        </button>
        {card?.ports.includes("error") &&
          !outgoing.some((e) => e.from.port === "error") &&
          cards.some((c) => c.type === "log" && c.version === 1 && !c.unavailable) && (
            <button
              type="button"
              onClick={() =>
                propose(
                  {
                    kind: "insert",
                    from: { nodeId: node.nodeId, port: "error" },
                    node: {
                      nodeId: crypto.randomUUID(),
                      label: "Ошибка шага",
                      type: "log",
                      version: 1,
                      config: { text: "Шаг завершился с ошибкой" },
                      inputs: {},
                    },
                  },
                  [`${name} → При ошибке → Записать в журнал`],
                )
              }
            >
              Добавить обработку ошибки
            </button>
          )}
      </div>
      {ai && (
        <>
          <small>
            Память проекта и сценария недоступна для этого шага. Стоимость заранее неизвестна.
            Пустое поле оставляет лимит исполнителя.
          </small>
          <div className="ae-row">
            <label>
              Бюджет ответа в токенах
              <input
                type="number"
                min="1"
                max="1000000"
                value={limit}
                onInput={(e) => setLimit(e.currentTarget.value)}
              />
            </label>
            <label>
              Токены на запуск
              <input
                type="number"
                min="0"
                value={runTokens}
                onInput={(e) => setRunTokens(e.currentTarget.value)}
              />
            </label>
            <label>
              Стоимость запуска, $
              <input
                type="number"
                min="0"
                step="any"
                value={usd}
                onInput={(e) => setUsd(e.currentTarget.value)}
              />
            </label>
            {!valid && (
              <small role="alert">
                Проверьте лимиты. Число токенов ответа должно быть от 1 до 1 000 000. Лимиты запуска
                не могут быть отрицательными.
              </small>
            )}
            <button
              type="button"
              disabled={!valid || !changes.length}
              onClick={() => propose({ kind: "change", node: { ...node, config } }, changes)}
            >
              Сравнить настройки
            </button>
          </div>
        </>
      )}
      {proposal && (
        <DraftReviewPanel
          review={{
            title: `Изменить шаг «${name}»?`,
            changes: proposal.changes,
            conflict: conflict || proposal.base !== draft.content,
          }}
          onDecision={(d) => {
            if (d === "accept" && !conflict && proposal.base === draft.content)
              apply(proposal.edit);
            setProposal(null);
          }}
        />
      )}
    </>
  );
}

export function Assistant(tools: EditorTools) {
  const { draft, path, selectedId, store } = tools;
  const { details } = useAutomations(store);
  const node = subgraph(draft.content.graph, path)?.nodes.find((n) => n.nodeId === selectedId);
  const remote = tools.conflict
    ? (details?.draft?.content ?? details?.published)
    : details?.published;
  const changes = remote ? differences(remote, draft.content) : [];
  return (
    <section aria-label="Помощник выделения">
      <small>Локальный разбор без обращения к модели</small>
      {node ? (
        <Selection key={JSON.stringify([path, node.nodeId])} tools={tools} node={node} />
      ) : (
        <p>Выберите шаг на схеме или в конструкторе.</p>
      )}
      {remote && (
        <details>
          <summary>
            {tools.conflict ? "Сравнить с версией сервера" : "Изменения относительно публикации"} ·{" "}
            {changes.length}
          </summary>
          <ul>
            {changes.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

/** Прежние инструменты работают и без подключения модели. */
export function LocalAssistant({
  tools,
  first,
  expanded,
}: {
  expanded: boolean;
  tools: EditorTools;
  first: () => void;
}) {
  const { draft, path, selectedId, apply, cards = [] } = tools;
  const graph = subgraph(draft.content.graph, path);
  const node = graph?.nodes.find((n) => n.nodeId === selectedId);
  return (
    <details className="ae-assist-local" open={expanded}>
      <summary>Локальные инструменты</summary>
      {node && (
        <label>
          Название шага
          <input
            value={node.label ?? ""}
            placeholder={title(node, cards)}
            onInput={(e) =>
              apply({ kind: "change", node: { ...node, label: e.currentTarget.value } })
            }
          />
        </label>
      )}
      {!graph?.nodes.length && (
        <button type="button" className="btn" onClick={first}>
          Выбрать первое событие
        </button>
      )}
      <Assistant {...tools} />
    </details>
  );
}

const panels = ["Помощник", "Проба", "Библиотека и доступ"] as const;
function AutomationTools(tools: EditorTools) {
  const [panel, setPanel] = useState<(typeof panels)[number] | null>(null);
  if (tools.tab && tools.tab !== "Редактор") return <Runs {...tools} />;
  return (
    <>
      <div className="ae-row">
        {panels.map((p) => (
          <button
            type="button"
            key={p}
            aria-expanded={panel === p}
            style={p === panel ? { background: "var(--bg-2)" } : undefined}
            onClick={() => setPanel(panel === p ? null : p)}
          >
            {p}
          </button>
        ))}
      </div>
      {panel && (
        <div
          style={{
            flexShrink: 0,
            maxHeight: "38vh",
            overflow: "auto",
            padding: "var(--space-3) var(--space-4)",
            borderBottom: "1px solid var(--border)",
          }}
        >
          {panel === "Помощник" ? (
            <Assistant {...tools} />
          ) : panel === "Проба" ? (
            <Debugger key={JSON.stringify(tools.path)} {...tools} />
          ) : (
            <Library {...tools} />
          )}
        </div>
      )}
    </>
  );
}
export function renderAutomationTools(tools: EditorTools) {
  return <AutomationTools {...tools} />;
}
