import type { AutomationGraph } from "@luna/protocol";
import { useEffect, useMemo, useState } from "react";
import { useMediaQuery } from "../../state/media.ts";
import { useTrialTrace } from "./trialData.ts";
import "./trialRoute.css";

type Mark = "active" | "done" | "error" | undefined;
type Trace = ReturnType<typeof useTrialTrace>;
const frameMs = 200;
const maxFrames = 12;

// Проба сообщает шаги в порядке исполнения, без id связи. Соседние
// записи могут относиться к разным веткам. Отмечаем только однозначный
// вход от уже выполненного родителя. Возврат в цикл не является ребром.
export function trialPath(graph: AutomationGraph, steps: readonly { nodeId: string }[]) {
  const types = new Map(graph.nodes.map((n) => [n.nodeId, n.type]));
  const executed = new Set(steps.map((step) => step.nodeId));
  const incoming = new Map<string, number | undefined>();
  graph.edges.forEach(({ from, to }, index) => {
    if (from.port === "error" || !executed.has(from.nodeId) || !types.has(from.nodeId)) return;
    incoming.set(to.nodeId, incoming.has(to.nodeId) ? undefined : index);
  });
  const visited = new Set<string>();
  return steps.map(({ nodeId }) => {
    const type = types.get(nodeId);
    if (!type) {
      visited.clear();
      return undefined;
    }
    const index = incoming.get(nodeId);
    const edge = index === undefined ? undefined : graph.edges[index];
    // Прерванная фильтром ветка может попасть прямо в join, минуя связи.
    const connected =
      edge &&
      visited.has(edge.from.nodeId) &&
      type !== "join" &&
      !(type === "loop" && visited.has(nodeId));
    visited.add(nodeId);
    return { nodeId, edge: connected ? index : undefined };
  });
}

function schedule(graph: AutomationGraph, trace: Trace) {
  const nodes = new Map<string, number>();
  const edges = new Map<number, number>();
  let count = 0;
  if (trace && "steps" in trace) {
    trialPath(graph, trace.steps).forEach((step, i) => {
      if (!step) return;
      const { nodeId, edge } = step;
      // Повторы в одном ответе показываем один раз. У продолженной пробы
      // уже пройденные шаги сразу видны, анимируется только новая часть.
      const order = i < trace.start ? -1 : count;
      if ((nodes.get(nodeId) ?? -1) >= 0 && (edge === undefined || edges.has(edge))) return;
      nodes.set(nodeId, order);
      if (edge !== undefined) edges.set(edge, order);
      if (order >= 0) count++;
    });
  }
  return { nodes, edges, count };
}

export function useTrialRoute(graph: AutomationGraph) {
  const trace = useTrialTrace(graph);
  const reduced =
    useMediaQuery("(prefers-reduced-motion: reduce)") ||
    document.documentElement.dataset.motion === "reduce";
  const { nodes, edges, count } = useMemo(() => schedule(graph, trace), [graph, trace]);
  // При открытии схемы или отмене правки не проигрываем старую пробу.
  const [play, setPlay] = useState({ graph, trace, frame: Infinity });
  if (play.graph !== graph || play.trace !== trace || (reduced && play.frame !== Infinity)) {
    setPlay({ graph, trace, frame: !reduced && play.graph === graph && count ? 0 : Infinity });
  }
  const frames = Math.min(maxFrames, count);
  useEffect(() => {
    if (play.frame >= frames) return;
    const timer = window.setTimeout(() => {
      setPlay((current) => (current === play ? { ...play, frame: play.frame + 1 } : current));
    }, frameMs);
    return () => window.clearTimeout(timer);
  }, [play, frames]);

  function mark(order: number | undefined): Mark {
    if (order === undefined) return;
    if (order < 0 || play.frame >= frames) return "done";
    const frame = Math.floor((order * frames) / count);
    return frame < play.frame ? "done" : frame === play.frame ? "active" : undefined;
  }
  return {
    node: (id: string): Mark =>
      trace && "error" in trace && trace.error === id ? "error" : mark(nodes.get(id)),
    edge: (index: number | undefined): Mark =>
      index === undefined ? undefined : mark(edges.get(index)),
  };
}
