/** @jsxImportSource react */
import {
  type AutomationCard,
  type AutomationGraph,
  AutomationId,
  type AutomationInputBinding,
  AutomationNode,
} from "@luna/protocol";
import { useEffect, useRef, useState } from "react";
import { cardKey } from "./Catalog.tsx";
import { portNames, title } from "./Graph.tsx";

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

function Binding({
  node,
  sources,
  change,
}: {
  node: AutomationNode;
  sources: AutomationNode[];
  change: (node: AutomationNode) => void;
}) {
  const [name, setName] = useState(["if", "filter"].includes(node.type) ? "condition" : "text");
  const [kind, setKind] = useState<AutomationInputBinding["kind"]>(
    name === "condition" ? "expression" : "literal",
  );
  const [source, setSource] = useState(sources[0]?.nodeId ?? "");
  const [value, setValue] = useState("");
  const [error, setError] = useState(false);
  function submit() {
    const existing = node.inputs[name];
    const binding: AutomationInputBinding =
      kind === "auto"
        ? { kind }
        : kind === "literal"
          ? { kind, value }
          : kind === "field"
            ? {
                ...(existing?.kind === "field" ? existing : {}),
                kind,
                nodeId: source,
                field: value,
              }
            : { ...(existing?.kind === "expression" ? existing : {}), kind, text: value };
    const next = { ...node, inputs: { ...node.inputs, [name]: binding } };
    if (
      !AutomationId.safeParse(name).success ||
      !AutomationNode.safeParse(next).success ||
      (kind === "field" && !sources.some((s) => s.nodeId === source))
    ) {
      setError(true);
      return;
    }
    setError(false);
    change(next);
  }
  return (
    <fieldset>
      <legend>Входные данные</legend>
      {Object.entries(node.inputs).map(([k, b]) => (
        <div className="ae-row" key={k}>
          <button
            type="button"
            onClick={() => {
              setName(k);
              setKind(b.kind);
              setValue(
                b.kind === "expression"
                  ? b.text
                  : b.kind === "field"
                    ? b.field
                    : b.kind === "literal"
                      ? String(b.value)
                      : "",
              );
              if (b.kind === "field") setSource(b.nodeId);
            }}
          >
            {k} ·{" "}
            {b.kind === "auto"
              ? "Авто"
              : b.kind === "literal"
                ? JSON.stringify(b.value)
                : b.kind === "field"
                  ? `${b.nodeId}.${b.field}`
                  : b.text}
          </button>
          <button
            type="button"
            aria-label={`Удалить вход ${k}`}
            onClick={() => {
              const inputs = { ...node.inputs };
              delete inputs[k];
              change({ ...node, inputs });
            }}
          >
            ×
          </button>
        </div>
      ))}
      <label>
        Имя входа
        <input value={name} onInput={(e) => setName(e.currentTarget.value)} />
      </label>
      <label>
        Подстановка
        <select
          value={kind}
          onChange={(e) => {
            setKind(e.currentTarget.value as typeof kind);
            setValue("");
          }}
        >
          <option value="literal">Текст</option>
          <option value="field" disabled={!sources.length}>
            Поле шага
          </option>
          <option value="expression">Выражение</option>
          <option value="auto">Авто по имени и типу</option>
        </select>
      </label>
      {kind === "field" && (
        <label>
          Из шага
          <select value={source} onChange={(e) => setSource(e.currentTarget.value)}>
            {sources.map((s) => (
              <option key={s.nodeId} value={s.nodeId}>
                {s.label || s.type} · {s.nodeId}
              </option>
            ))}
          </select>
        </label>
      )}
      {kind !== "auto" && (
        <label>
          {kind === "expression" ? "Выражение" : kind === "field" ? "Поле" : "Значение"}
          <textarea
            value={value}
            placeholder={kind === "expression" ? "{{step.amount > 100}}" : undefined}
            onInput={(e) => setValue(e.currentTarget.value)}
          />
        </label>
      )}
      {error && <p role="alert">Проверьте имя входа и значение.</p>}
      <button type="button" onClick={submit}>
        Применить вход
      </button>
    </fieldset>
  );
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
  disconnect,
  insert,
  nested,
}: {
  node: AutomationNode;
  cards: AutomationCard[];
  graph: AutomationGraph;
  change: (n: AutomationNode) => void;
  append: (port: string) => void;
  connect: (port: string, to: string) => void;
  remove: () => void;
  disconnect: (index: number) => void;
  insert: (index: number) => void;
  nested?: (() => void) | undefined;
}) {
  const card = cards.find((c) => cardKey(c) === cardKey(node));
  const outputs = ports(node, card);
  const [port, setPort] = useState(outputs[0] ?? "out");
  const sources = previous(graph, node.nodeId);
  const targets = graph.nodes.filter(
    (n) =>
      n !== node &&
      !sources.includes(n) &&
      cards.some((c) => cardKey(n) === cardKey(c) && !c.trigger),
  );
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    field.current?.focus();
  }, []);
  const fields: [string, string][] = [];
  const files = sources.filter((n) => n.type === "file" && n.config.event !== "deleted");
  const observed = node.type === "read" && node.config.sourceId !== undefined;
  if (!observed && ["read", "write", "move", "csv"].includes(node.type))
    fields.push(["path", node.type === "move" ? "Исходный файл" : "Путь к файлу"]);
  if (node.type === "move") fields.push(["to", "Куда переместить"]);
  if (["file", "table"].includes(node.type))
    fields.push(["folder", "Папка"], ["pattern", "Маска файлов"]);
  if (["web", "rss"].includes(node.type)) fields.push(["url", "URL"]);
  const rule = node.config.rule;
  return (
    <aside className="ae-pane" aria-label="Выбранный шаг">
      <strong>{title(node, cards)}</strong>
      <small>
        {node.nodeId} · v{node.version}
      </small>
      {card?.unavailable && <p role="status">{card.unavailable}</p>}
      <label>
        Название шага
        <input
          ref={field}
          value={node.label ?? ""}
          placeholder={card?.title}
          onInput={(e) => change({ ...node, label: e.currentTarget.value })}
        />
      </label>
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
              change({ ...node, config: { ...node.config, count: Number(e.currentTarget.value) } })
            }
          />
        </label>
      )}
      {node.type === "notify" && (node.config.target ?? "chat") === "chat" && (
        <label>
          Сообщение в чат
          <textarea
            value={String(node.config.text ?? "")}
            onInput={(e) =>
              change({
                ...node,
                config: { ...node.config, target: "chat", text: e.currentTarget.value },
              })
            }
          />
          {node.inputs.text && <small>Текст из входа имеет приоритет.</small>}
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
      {nested && (
        <button type="button" onClick={nested}>
          Открыть вложенные блоки
        </button>
      )}
      <fieldset>
        <legend>Выход</legend>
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
                  {portNames.get(e.from.port) ?? e.from.port} → {e.to.nodeId} · Вставить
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
      {!observed && <Binding node={node} sources={sources} change={change} />}
      <Parameters node={node} change={change} />
      <button type="button" onClick={remove}>
        Удалить шаг
      </button>
    </aside>
  );
}
