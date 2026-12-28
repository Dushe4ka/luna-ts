/** @jsxImportSource react */
import type { AutomationCard, AutomationGraph, AutomationNode } from "@luna/protocol";
import { useRef, useState } from "react";
import { cardKey } from "./Catalog.tsx";

export const portNames = new Map(
  Object.entries({
    yes: "Да",
    no: "Нет",
    out: "Далее",
    error: "Ошибка",
    body: "Тело цикла",
    done: "После цикла",
    default: "Иначе",
  }),
);
export type Point = { x: number; y: number };
export type Layout = Record<string, Point>;
export function title(n: AutomationNode, cards: AutomationCard[]) {
  return n.label || cards.find((c) => cardKey(c) === cardKey(n))?.title || n.type;
}
function arrange(graph: AutomationGraph, positions: Layout) {
  const cells = new Map<string, Point>();
  const columns = new Map<number, number>();
  const remaining = new Set(graph.nodes.map((n) => n.nodeId));
  while (remaining.size) {
    const count = remaining.size;
    for (const id of remaining) {
      const parents = graph.edges.filter((e) => e.to.nodeId === id).map((e) => e.from.nodeId);
      if (parents.some((p) => remaining.has(p))) continue;
      const x = Math.max(32, ...parents.map((p) => (cells.get(p)?.x ?? 0) + 264));
      const y = columns.get(x) ?? 48;
      cells.set(id, { x, y });
      columns.set(x, y + 172);
      remaining.delete(id);
    }
    if (count === remaining.size) {
      for (const id of remaining) cells.set(id, { x: 32, y: 48 + cells.size * 172 });
      break;
    }
  }
  for (const [id, p] of Object.entries(positions)) if (cells.has(id)) cells.set(id, p);
  return cells;
}

export function Graph({
  graph,
  cards,
  positions,
  builder,
  selected,
  select,
  insert,
  move,
  first,
}: {
  graph: AutomationGraph;
  cards: AutomationCard[];
  positions: Layout;
  builder: boolean;
  selected: string;
  select: (id: string) => void;
  insert: (index: number) => void;
  move: (id: string, p: Point) => void;
  first: () => void;
}) {
  const drag = useRef<{ id: string; dx: number; dy: number } | null>(null);
  const [preview, setPreview] = useState<{ id: string; p: Point } | null>(null);
  const cells = arrange(graph, positions);
  if (preview) cells.set(preview.id, preview.p);
  const points = [...cells.values()];
  const clamp = (x: number, y: number) => ({
    x: Math.max(16, Math.round(x)),
    y: Math.max(16, Math.round(y)),
  });
  if (!graph.nodes.length)
    return (
      <div className="ae-empty">
        <button type="button" className="btn btn--primary" onClick={first}>
          Добавить первый блок
        </button>
        <p>Начните с события или расписания</p>
      </div>
    );
  return (
    <section aria-label={builder ? "Шаги" : "Схема"} className={builder ? "ae-list" : "ae-canvas"}>
      <div
        className="ae-board"
        style={
          builder
            ? undefined
            : {
                width: Math.max(...points.map((p) => p.x)) + 236,
                height: Math.max(...points.map((p) => p.y)) + 164,
              }
        }
      >
        {!builder && (
          <svg aria-hidden="true" width="100%" height="100%">
            {graph.edges.map(({ from, to }) => {
              const a = cells.get(from.nodeId),
                b = cells.get(to.nodeId);
              if (!a || !b) return null;
              const x = a.x + 184,
                y = a.y + 48,
                end = b.y + 48,
                m = (x + b.x) / 2;
              return (
                <g key={JSON.stringify([from, to])}>
                  <path d={`M ${x} ${y} C ${m} ${y}, ${m} ${end}, ${b.x} ${end}`} />
                  <circle cx={x} cy={y} r="4" />
                  <circle cx={b.x} cy={end} r="4" />
                </g>
              );
            })}
          </svg>
        )}
        {graph.nodes.map((n) => {
          const id = n.nodeId,
            p = cells.get(id);
          if (!p) return null;
          const name = title(n, cards);
          const group = graph.edges.filter((e) => e.from.nodeId === id);
          const action = (
            <button
              type="button"
              aria-pressed={selected === id}
              className="ae-node"
              aria-label={`Настроить ${name}`}
              onClick={() => select(id)}
              onKeyDown={(e) => {
                if (builder) return;
                const delta = new Map<string, [number, number]>([
                  ["ArrowLeft", [-16, 0]],
                  ["ArrowRight", [16, 0]],
                  ["ArrowUp", [0, -16]],
                  ["ArrowDown", [0, 16]],
                ]).get(e.key);
                if (delta) {
                  e.preventDefault();
                  move(id, clamp(p.x + delta[0], p.y + delta[1]));
                }
              }}
              onPointerDown={(e) => {
                if (builder || e.button !== 0) return;
                drag.current = { id, dx: e.clientX - p.x, dy: e.clientY - p.y };
                e.currentTarget.setPointerCapture(e.pointerId);
              }}
              onPointerMove={(e) => {
                const d = drag.current;
                if (d?.id === id) setPreview({ id, p: clamp(e.clientX - d.dx, e.clientY - d.dy) });
              }}
              onPointerCancel={() => {
                drag.current = null;
                setPreview(null);
              }}
              onPointerUp={() => {
                if (preview?.id === id) move(id, preview.p);
                drag.current = null;
                setPreview(null);
              }}
            >
              <small>{cards.find((c) => cardKey(c) === cardKey(n))?.category ?? n.type}</small>
              <strong>{name}</strong>
              <small>
                {group.map((e) => portNames.get(e.from.port) ?? e.from.port).join(" · ") ||
                  "Конец ветки"}
              </small>
            </button>
          );
          if (builder)
            return (
              <details key={id} open={selected === id}>
                <summary>
                  {name} · {id}
                </summary>
                {action}
                <pre>{JSON.stringify({ inputs: n.inputs, config: n.config }, null, 2)}</pre>
                {group.map((e) => (
                  <button
                    type="button"
                    key={JSON.stringify(e)}
                    onClick={() => insert(graph.edges.indexOf(e))}
                  >
                    {portNames.get(e.from.port) ?? e.from.port} → {e.to.nodeId} · Вставить
                  </button>
                ))}
              </details>
            );
          return (
            <div key={id} style={{ position: "absolute", left: p.x, top: p.y }}>
              {action}
            </div>
          );
        })}
        {!builder &&
          graph.edges.map(({ from, to }, i) => {
            const a = cells.get(from.nodeId),
              b = cells.get(to.nodeId);
            if (!a || !b) return null;
            return (
              <button
                type="button"
                className="ae-link"
                key={JSON.stringify([from, to])}
                style={{ left: (a.x + 184 + b.x) / 2 - 22, top: (a.y + b.y) / 2 + 26 }}
                aria-label={`Вставить между ${from.nodeId} и ${to.nodeId}`}
                title={portNames.get(from.port) ?? from.port}
                onClick={() => insert(i)}
              >
                {from.port === "out" ? (
                  "+"
                ) : (
                  <small>{portNames.get(from.port) ?? from.port} +</small>
                )}
              </button>
            );
          })}
      </div>
    </section>
  );
}
