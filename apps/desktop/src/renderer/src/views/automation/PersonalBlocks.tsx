/** @jsxImportSource react */
import type { AutomationsClient } from "@luna/client";
import { type AutomationGraph, AutomationTrigger, BlockDraft, type BlockRef } from "@luna/protocol";
import { useState } from "react";
import { type EditorTools, subgraph } from "./Editor.tsx";

type Entry = Awaited<ReturnType<AutomationsClient["library"]>>[number];
const fields = {
  name: "Название",
  description: "Описание",
  category: "Категория",
  icon: "Значок",
  favorite: "Избранное",
  scope: "Доступность",
  inputs: "Входы",
  outputs: "Выходы",
  source: "Содержимое блока",
  dependencies: "Зависимости",
};
function difference(key: keyof BlockDraft, a: BlockDraft, b: BlockDraft) {
  const value = (d: BlockDraft) => {
    const v = d[key];
    if (typeof v === "boolean") return v ? "да" : "нет";
    if (key === "scope") return v === "project" ? "проект" : "вся Luna";
    if (typeof v === "string") return v || "—";
    if (key === "inputs" || key === "outputs") return d[key].map((p) => p.name).join(", ") || "—";
    return "";
  };
  return value(a) !== value(b)
    ? `${fields[key]} · ${value(a)} → ${value(b)}`
    : `${fields[key]} · изменено`;
}

async function prepare(
  api: AutomationsClient,
  signal: AbortSignal,
  from: BlockRef,
  ref: BlockRef,
  automationIds: string[],
) {
  const revisions = [];
  const names = [];
  for (const automationId of automationIds) {
    const { definition, draft, published } = await api.details(automationId, signal);
    const pinned = (draft?.content ?? published)?.dependencies.find(
      (d) => d.blockId === from.blockId,
    );
    if (
      pinned?.version !== from.version ||
      pinned.digest !== from.digest ||
      definition.state === "archived"
    )
      throw Error();
    names.push(`${definition.title} · ${automationId}`);
    revisions.push({
      automationId,
      expectedRevision: definition.revision,
      expectedDraftId: draft?.draftId ?? null,
      expectedDraftRevision: draft?.revision ?? 0,
    });
  }
  return {
    names,
    command: {
      confirmed: true as const,
      ref,
      automationIds,
      revisions,
      requestId: crypto.randomUUID(),
    },
  };
}

function Versions({
  tools,
  entries,
  first,
  busy,
  setBusy,
}: {
  tools: EditorTools;
  entries: Entry[];
  first: Entry;
  busy: boolean;
  setBusy: (busy: boolean) => void;
}) {
  const { store, draft, dirty, conflict } = tools;
  const [source, setSource] = useState(0);
  const from = entries[source] ?? first;
  const targets = entries
    .filter((e) => e.ref.blockId === from.ref.blockId && e.ref.version !== from.ref.version)
    .sort((a, b) => b.ref.version - a.ref.version);
  const [target, setTarget] = useState(0);
  const to = targets[target];
  const [result, setResult] = useState<{
    changes: string[];
    ids: string[];
    titles: Map<string, string>;
  }>();
  const [selected, setSelected] = useState<string[]>([]);
  const [review, setReview] = useState<Awaited<ReturnType<typeof prepare>>>();

  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const blocked = (id: string) => id === draft.automationId && !!(dirty || conflict);
  function reset() {
    setResult(undefined);
    setSelected([]);
    setReview(undefined);
    setError("");
    setMessage("");
  }
  async function run(action: () => Promise<void>, failure: string) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }
  function compare() {
    reset();
    return run(async () => {
      const data = await store.inspect(store.getSnapshot().selectedId, async (api, signal) => {
        const ids = await api.blockUsages(from.ref, signal);
        const changes = to ? await api.compareBlocks(from.ref, to.ref, signal) : [];
        const titles = new Map(
          store.getSnapshot().snapshot?.items.map((d) => [d.automationId, d.title]),
        );
        for (const id of ids)
          if (!titles.has(id)) titles.set(id, (await api.details(id, signal)).definition.title);
        return {
          ids: [...new Set(ids)],
          titles,
          changes: to ? changes.map((k) => difference(k, from.draft, to.draft)) : [],
        };
      });
      setResult(data);
    }, "Не удалось проверить версии. Повторите запрос.");
  }
  function check() {
    if (!to || !selected.length || selected.some(blocked)) return;
    return run(async () => {
      setReview(
        await store.inspect(store.getSnapshot().selectedId, (api, signal) =>
          prepare(api, signal, from.ref, to.ref, selected),
        ),
      );
    }, "Не удалось проверить схемы. Обновите сравнение.");
  }
  function confirm() {
    if (!review || review.command.automationIds.some(blocked)) return;
    return run(async () => {
      const updated = await store.command((api, signal) =>
        api.proposeUpgrade(review.command, signal),
      );
      reset();
      setMessage(`Обновлено черновиков · ${updated.length}. Схемы не опубликованы.`);
    }, "Не удалось подтвердить обновление. Повторите запрос или отмените выбор и сравните заново.");
  }
  return (
    <fieldset disabled={busy}>
      <legend>Использование блока</legend>
      <label>
        Исходная версия
        <select
          value={source}
          onChange={(e) => {
            reset();
            setSource(Number(e.currentTarget.value));
            setTarget(0);
          }}
        >
          {entries.map((e, i) => (
            <option key={JSON.stringify([e.ref.blockId, e.ref.version])} value={i}>
              {e.draft.name} · v{e.ref.version} · {e.ref.blockId}
            </option>
          ))}
        </select>
      </label>
      {to && (
        <label>
          Перейти на
          <select
            value={target}
            onChange={(e) => {
              reset();
              setTarget(Number(e.currentTarget.value));
            }}
          >
            {targets.map((e, i) => (
              <option key={e.ref.version} value={i}>
                {e.draft.name} · v{e.ref.version}
              </option>
            ))}
          </select>
        </label>
      )}
      <button type="button" onClick={compare}>
        {to ? "Сравнить и показать схемы" : "Показать схемы"}
      </button>

      {result && !review && (
        <>
          {to &&
            (result.changes.length ? (
              <ul>
                {result.changes.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            ) : (
              <small>Содержимое версий совпадает.</small>
            ))}
          <strong>
            Схемы с версией {from.ref.version} · {result.ids.length}
          </strong>
          {result.ids.map((id) =>
            !to ? (
              <p key={id}>
                {result.titles.get(id)} · {id}
              </p>
            ) : (
              <label key={id} className="ae-row">
                <input
                  type="checkbox"
                  style={{ width: "auto" }}
                  checked={selected.includes(id)}
                  disabled={!selected.includes(id) && (blocked(id) || selected.length >= 100)}
                  onChange={(e) =>
                    setSelected(
                      e.currentTarget.checked
                        ? [...selected, id]
                        : selected.filter((x) => x !== id),
                    )
                  }
                />
                <span style={{ flex: 1 }}>
                  {result.titles.get(id)} · {id}
                  {blocked(id) && " · Сначала сохраните открытый черновик или разрешите конфликт."}
                </span>
              </label>
            ),
          )}
          {result.ids.length > 100 && <small>За раз можно выбрать до 100 схем.</small>}
          {to && result.ids.length > 0 && (
            <button
              type="button"
              disabled={!selected.length || selected.some(blocked)}
              onClick={check}
            >
              Проверить выбор · {selected.length}
            </button>
          )}
        </>
      )}
      {review && (
        <>
          <strong>
            {from.draft.name} · v{from.ref.version} → v{review.command.ref.version}
          </strong>
          <ul>
            {review.names.map((name) => (
              <li key={name}>{name}</li>
            ))}
          </ul>
          <p>
            В этих черновиках сбросятся запрошенные разрешения. Публикации не будет. Текущие запуски
            продолжатся на прежних версиях.
          </p>
          {selected.some(blocked) && (
            <p role="alert">Открытый черновик изменился. Отмените выбор.</p>
          )}
          <button
            type="button"
            className="btn btn--primary"
            disabled={selected.some(blocked)}
            onClick={confirm}
          >
            Обновить черновики · {selected.length}
          </button>
          <button
            type="button"
            onClick={() => {
              setReview(undefined);
              setError("");
            }}
          >
            Отмена
          </button>
        </>
      )}
      {error && <p role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
    </fieldset>
  );
}

// Редактор выделяет один шаг. Внешние привязки превращаем в порты только на копии.
function packStep(
  graph: AutomationGraph,
  id: string,
  block: BlockDraft,
  refs: EditorTools["draft"]["content"]["dependencies"],
) {
  const node = structuredClone(graph.nodes.find((n) => n.nodeId === id));
  if (!node) throw Error();
  function add(ports: BlockDraft["inputs"], port: string) {
    if (!ports.some((p) => p.port === port)) ports.push({ name: port, port, nodeId: id });
  }
  for (const edge of graph.edges) {
    if (edge.from.nodeId === id && edge.to.nodeId !== id) add(block.outputs, edge.from.port);
    if (edge.to.nodeId === id && edge.from.nodeId !== id) add(block.inputs, edge.to.port);
  }
  for (const other of graph.nodes) {
    if (other.nodeId === id) continue;
    for (const binding of Object.values(other.inputs)) {
      if (binding.kind === "field" && binding.nodeId === id) add(block.outputs, binding.field);
    }
  }
  for (const [port, b] of Object.entries(node.inputs)) {
    if (b.kind === "field" && b.nodeId !== id) {
      add(block.inputs, port);
      node.inputs[port] = { kind: "auto" };
    }
    if (b.kind === "expression" && b.refs?.some((r) => r.nodeId !== id)) throw Error();
  }
  block.dependencies = refs.filter((r) =>
    node.type === "block"
      ? node.config.blockId === r.blockId
      : node.type === `block.${r.blockId}.${r.digest}`,
  );
  block.source = {
    kind: "graph",
    graph: {
      nodes: [node],
      edges: graph.edges.filter((e) => e.from.nodeId === id && e.to.nodeId === id),
    },
  };
  return BlockDraft.parse(block);
}

export function PersonalBlocks(tools: EditorTools) {
  const { store } = tools;
  const [entries, setEntries] = useState<Entry[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const graph = subgraph(tools.draft.content.graph, tools.path);
  const step = graph?.nodes.find(
    (n) =>
      n.nodeId === tools.selectedId &&
      !AutomationTrigger.safeParse({ nodeId: n.nodeId, type: n.type }).success &&
      !tools.cards?.some((c) => c.trigger && c.type === n.type && c.version === n.version),
  );
  const preset = tools.saveSelection ? step : undefined;
  const [name, setName] = useState(
    preset?.label ??
      tools.cards?.find((c) => c.type === preset?.type && c.version === preset?.version)?.title ??
      "",
  );
  const [description, setDescription] = useState("");
  const [selection, setSelection] = useState<string | undefined>(preset?.nodeId);
  const useStep = !!step && selection === step.nodeId;
  async function load() {
    setBusy(true);
    setError("");
    setMessage("");
    setEntries(undefined);
    try {
      const items = await store.inspect(store.getSnapshot().selectedId, (api, signal) =>
        api.library(signal),
      );
      setEntries(
        items.sort(
          (a, b) => a.ref.blockId.localeCompare(b.ref.blockId) || a.ref.version - b.ref.version,
        ),
      );
    } catch {
      setError("Не удалось загрузить библиотеку. Попробуйте ещё раз.");
    } finally {
      setBusy(false);
    }
  }
  async function create() {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const block: BlockDraft = {
        name: name.trim(),
        description: description.trim(),
        category: "Личные",
        scope: "project",
        favorite: false,
        icon: "",
        inputs: [],
        outputs: [],
        dependencies: [],
        source: { kind: "description" },
      };
      const payload =
        useStep && graph
          ? packStep(graph, step.nodeId, block, tools.draft.content.dependencies)
          : block;
      await store.command((api, signal) =>
        api.publishBlock({ confirmed: true, draft: payload }, signal),
      );
      setSelection(undefined);
      setName("");
      setDescription("");
      setEntries(undefined);
      setMessage(`Блок сохранён в проекте · ${block.name}`);
      tools.refreshCatalog?.();
    } catch {
      setError(
        useStep
          ? "Не удалось сохранить шаг. Проверьте зависимости и внешние ссылки в выражениях."
          : "Не удалось сохранить блок. Проверьте описание и повторите попытку.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <fieldset disabled={busy}>
      <legend>Личные блоки</legend>
      <details open={tools.saveSelection || undefined}>
        <summary>Создать личный блок</summary>
        {step && (
          <label className="ae-row">
            <input
              type="checkbox"
              style={{ width: "auto" }}
              checked={useStep}
              onChange={(e) => setSelection(e.currentTarget.checked ? step.nodeId : undefined)}
            />
            Из выделения · {step.label ?? step.type}
          </label>
        )}
        <label>
          Название блока
          <input maxLength={240} value={name} onInput={(e) => setName(e.currentTarget.value)} />
        </label>
        <label>
          Описание блока
          <textarea
            maxLength={8192}
            value={description}
            onInput={(e) => setDescription(e.currentTarget.value)}
          />
        </label>
        <small>
          {useStep
            ? "Сохранится копия шага с настройками. Внешние связи станут портами."
            : "Описание сохранится без обращения к модели."}
        </small>
        <button
          type="button"
          disabled={!name.trim() || (!useStep && !description.trim())}
          onClick={create}
        >
          Сохранить блок в проекте
        </button>
      </details>
      {busy && <small role="status">Выполняется запрос…</small>}
      {error && <p role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
      <button type="button" onClick={load}>
        {entries ? "Обновить версии" : "Загрузить версии"}
      </button>
      {entries &&
        (entries[0] ? (
          <Versions
            tools={tools}
            entries={entries}
            first={entries[0]}
            busy={busy}
            setBusy={setBusy}
          />
        ) : (
          <small>В библиотеке пока нет блоков.</small>
        ))}
    </fieldset>
  );
}
