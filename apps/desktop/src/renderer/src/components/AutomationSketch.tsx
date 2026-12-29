/** @jsxImportSource react */
import type { AutomationGraph } from "@luna/protocol";
import { memo } from "react";
import { arrange, stepsOf } from "../views/automation/flow.ts";
import { BlockIcon } from "../views/automation/Glyph.tsx";

const ports = new Map([
  ["yes", "Да"],
  ["no", "Нет"],
  ["approved", "Да"],
  ["rejected", "Нет"],
  ["error", "Ошибка"],
  ["timeout", "Время вышло"],
]);
const names = new Map([
  ["file", "Новый файл"],
  ["read", "Чтение файла"],
  ["if", "Условие"],
  ["manual", "Вручную"],
  ["schedule", "Расписание"],
  ["notify", "Уведомить"],
  ["telegram", "Telegram"],
  ["approval", "Согласовать"],
  ["records", "В таблицу"],
  ["delay", "Задержка"],
  ["agent", "Поручить Луне"],
  ["interval", "По таймеру"],
  ["log", "В журнал"],
  ["template", "Шаблон"],
  ["filter", "Отбор"],
  ["switch", "Выбор ветки"],
  ["calculate", "Вычислить"],
  ["web", "Сайт"],
  ["signal", "Событие"],
  ["write", "Записать файл"],
]);

/** Те же колонки и рёбра, что и на холсте. Миниатюра — первые четыре колонки. */
export const AutomationSketch = memo(function AutomationSketch({
  graph,
  mini = false,
}: {
  graph: AutomationGraph;
  mini?: boolean;
}) {
  const steps = stepsOf(graph, []);
  const width = mini ? 25 : 138;
  const height = mini ? 30 : 84;
  const cells = arrange(steps, width, {});
  const points = new Map<string, { x: number; y: number }>();
  const first = Math.min(...Array.from(cells.values(), (c) => c.y));
  for (const [id, cell] of cells) {
    const x = cell.x - 54 + width / 2;
    const y = ((cell.y - first) * height) / 224 + height / 2;
    if (!mini || (x < 100 && y < 60)) points.set(id, { x, y });
  }
  const all = [...points.values()];
  const w = Math.max(width, ...all.map((p) => p.x + width / 2));
  const h = Math.max(height, ...all.map((p) => p.y + height / 2));
  const labels = new Map(
    steps.map(({ node }) => [node.nodeId, node.label || names.get(node.type) || node.type]),
  );
  const description = mini
    ? undefined
    : [
        ...labels.values(),
        ...graph.edges.map(({ from, to }) =>
          [labels.get(from.nodeId), ports.get(from.port), labels.get(to.nodeId)]
            .filter(Boolean)
            .join(" → "),
        ),
      ].join(". ");
  return (
    <span
      className="suggestion-map"
      data-mini={mini}
      aria-hidden={mini}
      role="img"
      aria-label={description}
    >
      <span className="suggestion-map__plane" style={{ width: w, height: h }}>
        <svg width={w} height={h} aria-hidden="true">
          {graph.edges.map(({ from, to }) => {
            const a = points.get(from.nodeId);
            const b = points.get(to.nodeId);
            if (!a || !b) return null;
            const x = (a.x + b.x) / 2;
            const y = (a.y + b.y) / 2;
            const label = ports.get(from.port);
            return (
              <g key={JSON.stringify([from, to])}>
                <path d={`M${a.x},${a.y} C${x},${a.y} ${x},${b.y} ${b.x},${b.y}`} />
                {!mini && label && (
                  <text x={x} y={y + 4} textAnchor="middle">
                    {label}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
        {steps.map(({ node }) => {
          const point = points.get(node.nodeId);
          if (!point) return null;
          const logic = ["if", "approval", "switch", "filter"].includes(node.type);
          const category = logic
            ? "Логика"
            : node.type === "notify"
              ? "Уведомления"
              : ["agent", "ai", "model", "plugin", "mcp"].includes(node.type)
                ? "Сервисы"
                : ["file", "read", "write"].includes(node.type)
                  ? "Файлы"
                  : "";
          const label = labels.get(node.nodeId);
          return (
            <span
              className="suggestion-map__step"
              key={node.nodeId}
              style={{ left: point.x, top: point.y }}
              data-tone={
                logic
                  ? "logic"
                  : node.type === "notify" || node.type === "telegram"
                    ? "action"
                    : "file"
              }
            >
              <BlockIcon type={node.type} size={mini ? 12 : 21} category={category} />
              {!mini && <span title={label}>{label}</span>}
            </span>
          );
        })}
      </span>
    </span>
  );
});
