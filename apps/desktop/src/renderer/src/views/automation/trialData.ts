import type { AutomationTrial } from "@luna/client";
import type { AutomationGraph, AutomationNode, AutomationValue } from "@luna/protocol";
import { useCallback, useSyncExternalStore } from "react";
// Только чистый модуль без серверных зависимостей и точки входа @luna/core.
import { redactAutomation } from "../../../../../../../packages/core/src/automation/redact.ts";

const closed =
  /^(?:__.*|_private.*|private|constructor|prototype|recipient(?:[_-]?(?:id|ref))?|chat[_-]?id|address|authorization|connection[_-]?(?:id|ref))$/i;
const masked = /\[(?:redacted|скрыто)\]|^•{3,}$/i;

// Только позиции пропусков в очищенных объектах. Значений и закрытых
// имён здесь нет. Иначе ?? принял бы скрытое поле за отсутствующее.
const omitted = new WeakMap<object, Set<string>>();
function omit(parent: object, key: string) {
  const keys = omitted.get(parent) ?? new Set<string>();
  keys.add(key);
  omitted.set(parent, keys);
}

// Не раскрываем непрозрачные ссылки даже в свернутом JSON или подсказках.
// Индексы массивов должны оставаться теми же, что у исполнителя.
function visible(value: AutomationValue): AutomationValue | undefined {
  if (typeof value === "string" && masked.test(value)) return;
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const result: AutomationValue[] = [];
    for (const item of value) {
      const child = visible(item);
      if (child === undefined) omit(result, String(result.length));
      result.push(child ?? null);
    }
    return result;
  }
  if (value.kind === "recipient" || value.kind === "file") return;
  const result: Record<string, AutomationValue> = {};
  for (const [key, item] of Object.entries(value)) {
    if (closed.test(key) || masked.test(key)) continue;
    const child = visible(item);
    if (child !== undefined) result[key] = child;
    else omit(result, key);
  }
  return result;
}

export function previewValue(value: AutomationValue) {
  return visible(redactAutomation(value));
}

export function publicName(name: string) {
  const field = previewValue({ [name]: true });
  return !!field && typeof field === "object" && Object.hasOwn(field, name);
}

type Output = Pick<AutomationTrial["steps"][number], "value" | "simulated"> & { hidden?: boolean };
export type Outputs = ReadonlyMap<AutomationNode, Output>;

export function hiddenTrialField(output: Output | undefined, path: readonly string[]) {
  if (output?.hidden || !path.every(publicName)) return true;
  let value: unknown = output?.value;
  for (const key of path) {
    if (!value || typeof value !== "object") return false;
    if (omitted.get(value)?.has(key)) return true;
    value = Object.getOwnPropertyDescriptor(value, key)?.value;
  }
  // Скрытый элемент массива заменяется на null и исказил бы contains.
  return !!value && typeof value === "object" && omitted.has(value);
}

// Editor сохраняет ссылки на рёбра и неизменённые узлы при правке входа.
// У другой схемы, ревизии с сервера или вложенного графа свои объекты.
// Идентификаторы сами по себе не дают доступа к данным соседнего проекта.
const snapshots = new WeakMap<AutomationGraph["edges"], Outputs>();
const listeners = new WeakMap<AutomationGraph["edges"], Set<() => void>>();

// Для подсветки нужна именно проверенная схема. При правке узла массив
// рёбер может остаться прежним, а маршрут уже недействителен.
type TraceStep = Pick<AutomationTrial["steps"][number], "nodeId" | "stepId">;
type Trace = { id: string; steps: TraceStep[]; start: number } | { error: string };
const traces = new WeakMap<AutomationGraph, Trace>();

export function clearTrialRoute(graph: AutomationGraph, error?: string) {
  if (error) traces.set(graph, { error });
  else traces.delete(graph);
  for (const update of listeners.get(graph.edges) ?? []) update();
}

function recordTrace(graph: AutomationGraph, id: string, steps: TraceStep[]) {
  const previous = traces.get(graph);
  // step/resume возвращают всю историю, pin/unpin — её же без новых шагов.
  const prefix =
    previous &&
    "steps" in previous &&
    previous.id === id &&
    previous.steps.every(
      ({ nodeId, stepId }, i) => steps[i]?.stepId === stepId && steps[i]?.nodeId === nodeId,
    )
      ? previous.steps.length
      : 0;
  if (prefix && prefix === steps.length) return;
  traces.set(graph, { id, steps, start: prefix });
}

export function rememberTrial(
  graph: AutomationGraph | null,
  trial: AutomationTrial | null,
  options: { error?: string | undefined; outputsOnly?: boolean } = {},
) {
  // Единая фильтрация до передачи данных и в React, и в кэш схемы.
  const clean = trial && {
    ...trial,
    steps: trial.steps.map((s) => ({ ...s, value: previewValue(s.value) ?? null })),
  };
  if (!graph) return clean;
  const { edges, nodes } = graph;
  if (clean && (clean.status === "ok" || clean.status === "paused")) {
    const trace: TraceStep[] = [];
    const byId = new Map(nodes.map((n) => [n.nodeId, n]));
    const latest = new Map<AutomationNode, Output>();
    const iterations = new Map<AutomationNode, Record<string, AutomationValue>>();
    for (const [i, step] of clean.steps.entries()) {
      const node = byId.get(step.nodeId);
      let { value } = step;
      // Ожидание веток и приход после закрытия join не выдают результат.
      if (node?.type === "join" && value === null) continue;
      if (!options.outputsOnly) trace.push({ nodeId: step.nodeId, stepId: step.stepId });
      if (!node) continue;
      if (node.type === "loop" && value && typeof value === "object" && !Array.isArray(value)) {
        // В body видны item и index, в done — входы цикла. Сохраняем примеры
        // обоих выходов только для инспектора, не меняя шаги самой пробы.
        if ("index" in value && typeof value.index === "number") {
          iterations.set(node, value);
        } else {
          const body = iterations.get(node);
          if (body) {
            const merged = { ...body, ...value };
            for (const key of omitted.get(body) ?? []) {
              if (!Object.hasOwn(value, key)) omit(merged, key);
            }
            for (const key of omitted.get(value) ?? []) omit(merged, key);
            value = merged;
          }
          iterations.delete(node);
        }
      }
      const hidden = value === null && trial?.steps[i]?.value !== null;
      latest.set(node, { value, simulated: step.simulated, ...(hidden && { hidden }) });
    }
    snapshots.set(edges, latest);
    if (!options.outputsOnly) recordTrace(graph, clean.id, trace);
  } else {
    snapshots.delete(edges);
    clearTrialRoute(graph, options.error);
    return clean;
  }
  for (const update of listeners.get(edges) ?? []) update();
  return clean;
}

function useTrialSubscription({ edges }: AutomationGraph) {
  return useCallback(
    (update: () => void) => {
      let callbacks = listeners.get(edges);
      if (!callbacks) {
        callbacks = new Set();
        listeners.set(edges, callbacks);
      }
      callbacks.add(update);
      return () => callbacks.delete(update);
    },
    [edges],
  );
}

export function useTrialOutputs(graph: AutomationGraph) {
  return useSyncExternalStore(useTrialSubscription(graph), () => snapshots.get(graph.edges));
}

export function useTrialTrace(graph: AutomationGraph) {
  return useSyncExternalStore(useTrialSubscription(graph), () => traces.get(graph));
}
