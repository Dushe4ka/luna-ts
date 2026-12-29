/** @jsxImportSource react */
import { type AutomationCard, type AutomationGraph, AutomationNode } from "@luna/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import { ApprovalSettings } from "./ApprovalSettings.tsx";
import { cardKey } from "./Catalog.tsx";
import { ConditionFields } from "./ConditionFields.tsx";
import { BlockIcon, Glyph } from "./Glyph.tsx";
import { portNames, title } from "./Graph.tsx";
import { InputBinding } from "./InputBinding.tsx";
import { type StepContext, StepOptions } from "./StepOptions.tsx";

export function watchedPath({ config, type }: AutomationNode) {
  const mask = config.pattern ?? (type === "table" ? "*.csv" : "*");
  return `${String(config.folder ?? ".")}/${String(mask)}${config.recursive === true ? " · включая подпапки" : ""}`;
}

function ports(node: AutomationNode, card: AutomationCard | undefined) {
  const ids = new Set(card?.ports);
  const dynamic =
    node.type === "switch"
      ? node.config.cases
      : node.type === "parallel"
        ? node.config.branches
        : null;
  if (node.type === "parallel" && Array.isArray(dynamic) && dynamic.length) ids.delete("out");
  if (Array.isArray(dynamic))
    for (const entry of dynamic) {
      const value =
        typeof entry === "string"
          ? entry
          : entry && typeof entry === "object" && "port" in entry
            ? entry.port
            : null;
      if (typeof value === "string") ids.add(value);
    }
  if (card && !card.trigger) ids.add("error");
  return Array.from(ids);
}

// Только результаты, присутствующие на каждом входящем пути.
function previous(graph: AutomationGraph, id: string) {
  const cache = new Map<string, Set<string>>();
  function visit(key: string): Set<string> {
    const known = cache.get(key);
    if (known) return known;
    cache.set(key, new Set());
    const paths = graph.edges
      .filter((e) => e.to.nodeId === key)
      .map(({ from }) => {
        const result = new Set(
          graph.nodes.find((n) => n.nodeId === from.nodeId)?.type === "collect"
            ? []
            : visit(from.nodeId),
        );
        if (from.port !== "error") result.add(from.nodeId);
        return result;
      });
    const shared = new Set([...(paths[0] ?? [])].filter((k) => paths.every((path) => path.has(k))));
    cache.set(key, shared);
    return shared;
  }
  const ids = visit(id);
  return graph.nodes.filter((n) => ids.has(n.nodeId) && n.nodeId !== id);
}

function Parameters({
  node,
  change,
}: {
  node: AutomationNode;
  change: (node: AutomationNode) => void;
}) {
  const [raw, setRaw] = useState<string | null>(null);
  const [error, setError] = useState(false);
  return (
    <details>
      <summary>Параметры блока</summary>
      <label>
        Настройки JSON
        <textarea
          rows={6}
          value={raw ?? JSON.stringify(node.config, null, 2)}
          onInput={(e) => setRaw(e.currentTarget.value)}
        />
      </label>
      {error && <p role="alert">Проверьте JSON. Ключи и пароли здесь хранить нельзя.</p>}
      <button
        type="button"
        disabled={raw === null}
        onClick={() => {
          try {
            const next = AutomationNode.parse({ ...node, config: JSON.parse(raw ?? "") });
            change(next);
            setRaw(null);
            setError(false);
          } catch {
            setError(true);
          }
        }}
      >
        Применить параметры
      </button>
    </details>
  );
}

export function Inspector({
  node,
  cards,
  graph,
  change,
  append,
  connect,
  remove,
  focusName,
  dock,
  close,
  select,
  replace,
  onPreview,
  onPending,
  disconnect,
  insert,
  nested,
  ctx,
}: {
  ctx?: StepContext | undefined;
  dock?: (() => void) | undefined;
  close?: () => void;
  select?: ((id: string) => void) | undefined;
  replace?: (() => void) | undefined;
  onPending?: ((value: boolean) => void) | undefined;
  onPreview?: ((port: string | null) => void) | undefined;
  node: AutomationNode;
  cards: AutomationCard[];
  graph: AutomationGraph;
  change: (n: AutomationNode) => void;
  append: (port: string) => void;
  connect: (port: string, to: string) => void;
  remove: () => void;
  focusName?: { select: boolean } | null;
  disconnect: (index: number) => void;
  insert: (index: number) => void;
  nested?: (() => void) | undefined;
}) {
  const card = cards.find((c) => cardKey(c) === cardKey(node));
  const outputs = ports(node, card);
  const [requested, setPort] = useState(outputs[0] ?? "out");
  const port = outputs.includes(requested) ? requested : (outputs[0] ?? "out");
  const sources = useMemo(() => previous(graph, node.nodeId), [graph, node.nodeId]);
  const targets = graph.nodes.filter(
    (n) =>
      n !== node &&
      !sources.includes(n) &&
      cards.some((c) => cardKey(n) === cardKey(c) && !c.trigger),
  );
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (focusName === null) return;
    field.current?.focus();
    if (focusName?.select) field.current?.select();
  }, [focusName]);
  const textFields: [string, string][] = [];
  const files = sources.filter((n) => n.type === "file" && n.config.event !== "deleted");
  const observed = node.type === "read" && node.config.sourceId !== undefined;
  if (!observed && ["read", "write", "move", "csv"].includes(node.type))
    textFields.push(["path", node.type === "move" ? "Исходный файл" : "Путь к файлу"]);
  if (node.type === "move") textFields.push(["to", "Куда переместить"]);
  if (node.type === "notify")
    textFields.push([
      "text",
      node.config.target === "telegram" ? "Сообщение в Telegram" : "Сообщение в чат",
    ]);
  const fields: [string, string][] = [];
  if (["file", "table"].includes(node.type))
    fields.push(["folder", "Папка"], ["pattern", "Маска файлов"]);
  if (["web", "rss"].includes(node.type)) fields.push(["url", "URL"]);
  const rule = node.config.rule;
  const byId = new Map(graph.nodes.map((n) => [n.nodeId, n]));
  const inputs = graph.edges.filter((e) => e.to.nodeId === node.nodeId);
  const parent = inputs.length === 1 ? byId.get(inputs[0]?.from.nodeId ?? "") : undefined;
  const branches = graph.edges.flatMap((e) => {
    const to = byId.get(e.to.nodeId);
    return e.from.nodeId === node.nodeId && to ? [{ to, port: e.from.port }] : [];
  });
  const visualCondition =
    node.type === "if" ||
    node.type === "switch" ||
    (node.type === "loop" && (node.config.kind === "while" || node.config.kind === "until"));
  const binding = (
    <InputBinding
      node={node}
      graph={graph}
      cards={cards}
      sources={sources}
      textFields={textFields}
      change={change}
    />
  );
  return (
    <aside className="ae-pane ae-settings" aria-label="Выбранный шаг">
      <div className="ae-step-head">
        <span className="ae-step-icon">
          <BlockIcon type={node.type} category={card?.category} size={22} />
        </span>
        <input
          aria-label="Название шага"
          ref={field}
          title="Переименовать шаг"
          value={node.label ?? ""}
          placeholder={card?.title ?? node.type}
          onInput={(e) => change({ ...node, label: e.currentTarget.value })}
        />
        {close && (
          <button
            className="ae-icon"
            type="button"
            aria-label="Закрыть настройки шага"
            onClick={close}
          >
            <Glyph name="close" size={20} />
          </button>
        )}
      </div>
      <div className="ae-step-content">
        {parent && select && (
          <button
            type="button"
            className="ae-parent"
            onClick={() => select(parent.nodeId)}
            title="Перейти к предыдущему шагу"
          >
            Вход <BlockIcon type={parent.type} size={16} /> <bdi>{title(parent, cards)}</bdi>
            <Glyph name="right" size={14} />
          </button>
        )}
        {card?.unavailable && <p role="status">{card.unavailable}</p>}
        <StepOptions cards={cards} node={node} change={change} ctx={ctx} />
        {node.type === "approval" && (
          <ApprovalSettings node={node} change={change} store={ctx?.store} />
        )}
        {node.type === "read" && (files.length > 0 || observed) && (
          <label>
            Откуда взять файл
            <select
              value={String(node.config.sourceId ?? "")}
              onChange={(event) => {
                const id = event.currentTarget.value;
                const config = { ...node.config };
                if (id) {
                  if (Object.keys(node.inputs).length) return;
                  delete config.path;
                  delete config.expectedVersion;
                  delete config.file;
                  config.sourceId = id;
                } else delete config.sourceId;
                change({ ...node, config });
              }}
            >
              <option value="">Указать путь</option>
              {observed && !files.some((file) => file.nodeId === node.config.sourceId) && (
                <option disabled value={String(node.config.sourceId)}>
                  Источник недоступен
                </option>
              )}
              {files.map((file) => (
                <option
                  disabled={!!Object.keys(node.inputs).length}
                  value={file.nodeId}
                  key={file.nodeId}
                >
                  Из события · {title(file, cards)} · {watchedPath(file)}
                </option>
              ))}
            </select>
          </label>
        )}
        {node.type === "read" && (
          <label>
            Что прочитать
            <select
              value={String(node.config.extract ?? "")}
              onChange={(event) => {
                const config = { ...node.config };
                if (event.currentTarget.value === "amount") config.extract = "amount";
                else delete config.extract;
                change({ ...node, config });
              }}
            >
              <option value="">Текст документа</option>
              <option value="amount">Сумму в рублях</option>
            </select>
          </label>
        )}
        {fields.map(([key, label]) => (
          <label key={key}>
            {label}
            <input
              value={String(node.config[key] ?? "")}
              onInput={(e) =>
                change({ ...node, config: { ...node.config, [key]: e.currentTarget.value } })
              }
            />
            {node.inputs[key] && <small>Подстановка входа имеет приоритет.</small>}
          </label>
        ))}
        {(node.type === "file" || node.type === "table") && (
          <label className="ae-row">
            <input
              type="checkbox"
              style={{ width: "auto" }}
              checked={node.config.recursive === true}
              onChange={(event) =>
                change({
                  ...node,
                  config: { ...node.config, recursive: event.currentTarget.checked },
                })
              }
            />
            Включить подпапки
          </label>
        )}
        {node.type === "loop" && node.config.kind === "repeat" && (
          <label>
            Число повторов
            <input
              type="number"
              min={1}
              value={Number(node.config.count) || ""}
              onInput={(e) =>
                change({
                  ...node,
                  config: { ...node.config, count: Number(e.currentTarget.value) },
                })
              }
            />
          </label>
        )}
        {["interval", "delay", "wait"].includes(node.type) && (
          <label>
            Время в секундах
            <input
              type="number"
              min={1}
              max={315360000}
              value={Number(node.config.seconds) || ""}
              onInput={(e) =>
                change({
                  ...node,
                  config: { ...node.config, seconds: Number(e.currentTarget.value) },
                })
              }
            />
          </label>
        )}
        {node.type === "schedule" &&
          rule &&
          typeof rule === "object" &&
          "type" in rule &&
          rule.type === "repeat" && (
            <label>
              Время запуска
              <input
                type="time"
                value={String(rule.time)}
                onInput={(e) =>
                  change({
                    ...node,
                    config: { ...node.config, rule: { ...rule, time: e.currentTarget.value } },
                  })
                }
              />
            </label>
          )}
        {visualCondition ? (
          <>
            <ConditionFields
              compact={!!dock}
              select={select}
              onPreview={onPreview}
              onPending={onPending}
              node={node}
              graph={graph}
              sources={sources}
              change={change}
            />
            <details>
              <summary>Все входы и подстановки</summary>
              {binding}
            </details>
          </>
        ) : (
          !card?.trigger &&
          !observed &&
          !["parallel", "join", "break", "continue", "wait"].includes(node.type) &&
          !(node.type === "records" && node.config.operation === "list") &&
          binding
        )}
        {nested && (
          <button type="button" onClick={nested}>
            Открыть вложенные блоки
          </button>
        )}
        {replace && (
          <button type="button" className="ae-replace" onClick={replace}>
            <Glyph name="repeat" />
            Сменить событие
          </button>
        )}
        <details className="ae-routing">
          <summary>Связи и ветки</summary>
          <fieldset>
            <legend className="ae-description">Выход</legend>
            <div className="ae-row">
              {outputs.map((id) => {
                const label = portNames.get(id) ?? id;
                return (
                  <button
                    type="button"
                    key={id}
                    aria-label={`Добавить в ветку ${label}`}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        append(id);
                      }
                    }}
                    onClick={() => append(id)}
                  >
                    + {label}
                  </button>
                );
              })}
            </div>
            {targets.length > 0 && outputs.length > 0 && (
              <details>
                <summary>Связать с шагом</summary>
                <label>
                  Порт
                  <select value={port} onChange={(e) => setPort(e.currentTarget.value)}>
                    {outputs.map((p) => (
                      <option key={p} value={p}>
                        {portNames.get(p) ?? p}
                      </option>
                    ))}
                  </select>
                </label>
                {targets.map((n) => (
                  <button
                    key={n.nodeId}
                    type="button"
                    disabled={graph.edges.some(
                      (e) =>
                        e.from.nodeId === node.nodeId &&
                        e.from.port === port &&
                        e.to.nodeId === n.nodeId,
                    )}
                    onClick={() => connect(port, n.nodeId)}
                  >
                    {title(n, cards)} · {n.nodeId}
                  </button>
                ))}
              </details>
            )}
            {graph.edges.map(
              (e, i) =>
                e.from.nodeId === node.nodeId && (
                  <div className="ae-row" key={JSON.stringify(e)}>
                    <button type="button" onClick={() => insert(i)}>
                      {portNames.get(e.from.port) ?? e.from.port} →{" "}
                      {byId.has(e.to.nodeId)
                        ? title(byId.get(e.to.nodeId) as AutomationNode, cards)
                        : e.to.nodeId}{" "}
                      · Вставить
                    </button>
                    <button
                      type="button"
                      aria-label={`Разорвать связь с ${e.to.nodeId}`}
                      onClick={() => disconnect(i)}
                    >
                      ×
                    </button>
                  </div>
                ),
            )}
          </fieldset>
        </details>
        <details className="ae-extras">
          <summary>Дополнительно</summary>
          <Parameters node={node} change={change} />
          <button type="button" className="ae-remove" onClick={remove}>
            <Glyph name="trash" size={16} /> Удалить шаг
          </button>
        </details>
      </div>
      <div className="ae-step-foot">
        {dock ? (
          <button type="button" onClick={dock}>
            <Glyph name="dock" size={16} />
            Все настройки справа
          </button>
        ) : select && branches.length > 0 && branches.length <= 2 ? (
          branches.map(({ to, port }) => (
            <button
              type="button"
              key={JSON.stringify([port, to.nodeId])}
              title={title(to, cards)}
              onClick={() => select(to.nodeId)}
            >
              <Glyph name="right" size={15} />
              <span>
                {port === "out" ? "" : `${portNames.get(port) ?? port} · `}
                {title(to, cards)}
              </span>
            </button>
          ))
        ) : outputs.length === 1 && branches.length === 0 ? (
          <button type="button" onClick={() => append(outputs[0] ?? "out")}>
            <Glyph name="plus" />
            Добавить шаг
          </button>
        ) : null}
      </div>
    </aside>
  );
}
