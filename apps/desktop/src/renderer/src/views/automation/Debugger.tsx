/** @jsxImportSource react */
import type { AutomationGraph, AutomationValidation } from "@luna/protocol";
import { useState } from "react";
import { type EditorTools, reviewOf, subgraph } from "./Editor.tsx";
import { title } from "./Graph.tsx";

/** Обход учебного примера. Не вычисляет выражения и не читает значения рабочего запуска. */
export function trace(graph: AutomationGraph, branch: "yes" | "no") {
  const pending = new Map(graph.nodes.map((n) => [n.nodeId, n]));
  const active = new Set<string>();
  const result: { id: string; skipped: boolean }[] = [];
  while (pending.size) {
    const node = [...pending.values()].find(
      (n) => !graph.edges.some((e) => e.to.nodeId === n.nodeId && pending.has(e.from.nodeId)),
    );
    if (!node) return null;
    const incoming = graph.edges.filter((e) => e.to.nodeId === node.nodeId);
    const reached =
      !incoming.length ||
      incoming.some(
        (e) =>
          active.has(e.from.nodeId) &&
          e.from.port !== "error" &&
          (!["yes", "no"].includes(e.from.port) || e.from.port === branch),
      );
    if (reached) active.add(node.nodeId);
    pending.delete(node.nodeId);
    result.push({ id: node.nodeId, skipped: !reached });
  }
  return result;
}

export function Debugger({
  store,
  draft,
  path,
  selectedId,
  dirty,
  conflict,
  cards = [],
}: EditorTools) {
  const graph = subgraph(draft.content.graph, path);
  const [branch, setBranch] = useState<"yes" | "no">("yes");
  const [stop, setStop] = useState("");
  const [trial, setTrial] = useState<{
    base: typeof draft.content;
    steps: NonNullable<ReturnType<typeof trace>>;
    count: number;
    paused: boolean;
  } | null>(null);
  const [check, setCheck] = useState<{
    base: typeof draft.content;
    result: AutomationValidation;
  } | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [pinned, setPinned] = useState<typeof draft.content | null>(null);
  if (!graph) return null;
  const nodes = graph.nodes;
  const steps = trace(graph, branch);
  const current = trial?.base === draft.content ? trial : null;
  const stale = pinned !== null && pinned !== draft.content;
  const index = steps?.findIndex((s) => s.id === selectedId) ?? -1;
  function begin(mode: "all" | "one" | "before" | "step") {
    if (!steps || stale) return;
    const list = mode === "one" ? steps.slice(index, index + 1) : steps;
    const boundary = list.findIndex((s) => s.id === stop && !s.skipped);
    const end = mode === "before" ? index : mode === "step" ? 1 : list.length;
    const count = boundary < 0 ? end : Math.min(boundary, end);
    setTrial({ base: draft.content, steps: list, count, paused: count < list.length });
  }
  async function validate() {
    setBusy(true);
    setMessage("");
    setCheck(null);
    try {
      const result = await store.command((api, signal) =>
        api.validate(draft.draftId, reviewOf(draft), signal),
      );
      setCheck({ base: draft.content, result });
    } catch {
      setMessage("Не удалось проверить схему. Сверьте версию черновика.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <section aria-label="Отладка">
      <div className="ae-row">
        <button
          type="button"
          disabled={busy || dirty || conflict || !draft.draftId}
          onClick={validate}
        >
          Проверить схему
        </button>
        {dirty || !draft.draftId ? (
          <small>Для проверки на сервере сохраните черновик.</small>
        ) : null}
        {check?.base === draft.content && !conflict && (
          <p role="status">
            {check.result.valid
              ? "Схема прошла проверку"
              : check.result.issues
                  .map((i) => [i.nodeId, i.field, i.code].filter(Boolean).join(" · "))
                  .join(", ")}
          </p>
        )}
        {message && <p role="alert">{message}</p>}
      </div>
      <strong>Проба без отправки</strong>
      <small>
        Локальная имитация порядка шагов. Для всех условий используется один пример. Выражения,
        циклы, модель и внешние действия не выполняются.
      </small>
      <div className="ae-row">
        <label>
          Пример условия
          <select
            value={branch}
            disabled={!!pinned}
            onChange={(e) => {
              setBranch(e.currentTarget.value === "yes" ? "yes" : "no");
              setTrial(null);
            }}
          >
            <option value="yes">Да</option>
            <option value="no">Нет</option>
          </select>
        </label>
        <button type="button" onClick={() => setPinned(pinned ? null : draft.content)}>
          {pinned ? "Снять закрепление" : "Закрепить до закрытия панели"}
        </button>
        <label>
          Точка остановки
          <select
            value={nodes.some((n) => n.nodeId === stop) ? stop : ""}
            onChange={(e) => setStop(e.currentTarget.value)}
          >
            <option value="">Без остановки</option>
            {nodes.map((n) => (
              <option key={n.nodeId} value={n.nodeId}>
                {title(n, cards)}
              </option>
            ))}
          </select>
        </label>
      </div>
      {stale && <p role="alert">Пример устарел. Снимите закрепление и выберите заново.</p>}
      {!steps && <p role="alert">Проверьте циклические связи.</p>}
      <div className="ae-row">
        <button type="button" disabled={!steps?.length || stale} onClick={() => begin("all")}>
          Пройти схему
        </button>
        <button type="button" disabled={index < 0 || stale} onClick={() => begin("one")}>
          Один блок
        </button>
        <button type="button" disabled={index < 0 || stale} onClick={() => begin("before")}>
          До шага
        </button>
        <button
          type="button"
          disabled={!steps?.length || stale}
          onClick={() => {
            if (!current?.paused) begin("step");
            else
              setTrial({
                ...current,
                count: current.count + 1,
                paused: current.count + 1 < current.steps.length,
              });
          }}
        >
          Шаг
        </button>
        {current?.paused && (
          <button
            type="button"
            onClick={() => {
              const next = current.steps.findIndex(
                (s, i) => i > current.count && s.id === stop && !s.skipped,
              );
              setTrial({
                ...current,
                count: next < 0 ? current.steps.length : next,
                paused: next >= 0,
              });
            }}
          >
            Продолжить
          </button>
        )}
        {current && (
          <button type="button" onClick={() => setTrial(null)}>
            Стоп
          </button>
        )}
      </div>
      {current && (
        <>
          <p role="status">
            {current.paused
              ? `Пауза перед шагом ${current.steps[current.count]?.id}`
              : "Имитация завершена"}{" "}
            · {current.count}/{current.steps.length}
          </p>
          <ol>
            {current.steps.slice(0, current.count).map((s) => (
              <li key={s.id}>
                {s.id} · {s.skipped ? "↷ Пропущен — ветка не выбрана" : "Имитация"}
              </li>
            ))}
          </ol>
        </>
      )}
    </section>
  );
}
