import type { AutomationCard, AutomationGraph, AutomationNode } from "@luna/protocol";
import { cardKey } from "./Catalog.tsx";

export type Point = { x: number; y: number };
export type Layout = Record<string, Point & { offset?: Point }>;
export type Outlet = {
  port: string;
  edge?: number;
  target?: string;
};
export type Step = {
  node: AutomationNode;
  card: AutomationCard | undefined;
  outlets: Outlet[];
  column: number;
  indent: number;
};

// Согласование не зависит от наличия редактируемых полей. Для остальных
// действий свободную ветку ошибки раскрываем при выборе шага.
function outputNames(node: AutomationNode, card: AutomationCard | undefined, selected: string) {
  const names = new Set(
    node.type === "approval" ? ["approved", "rejected", "timeout", "error"] : card?.ports,
  );
  const config =
    node.type === "switch"
      ? node.config.cases
      : node.type === "parallel"
        ? node.config.branches
        : null;
  if (Array.isArray(config)) {
    if (node.type === "parallel" && config.length) names.delete("out");
    for (const item of config) {
      const name =
        typeof item === "string"
          ? item
          : item && typeof item === "object" && "port" in item
            ? item.port
            : undefined;
      if (typeof name === "string") names.add(name);
    }
  }
  if (node.nodeId === selected && card && !card.trigger) names.add("error");
  return names;
}

/** Один порядок для схемы и списка. В узел объединения входим после всех родителей. */
export function stepsOf(graph: AutomationGraph, cards: AutomationCard[], selected = "") {
  const byType = new Map(cards.map((c) => [cardKey(c), c]));
  const byId = new Map<string, Step>();
  const parents = new Map<string, number>();
  for (const node of graph.nodes) {
    byId.set(node.nodeId, {
      node,
      card: byType.get(cardKey(node)),
      outlets: [],
      column: 0,
      indent: 0,
    });
  }
  graph.edges.forEach(({ from, to }, edge) => {
    const parent = byId.get(from.nodeId);
    if (!parent || !byId.has(to.nodeId)) return;
    parent.outlets.push({ port: from.port, edge, target: to.nodeId });
    parents.set(to.nodeId, (parents.get(to.nodeId) ?? 0) + 1);
  });
  for (const step of byId.values()) {
    const order = new Map(
      [...outputNames(step.node, step.card, selected)].map((port, i) => [port, i]),
    );
    const connected = new Set(step.outlets.map((o) => o.port));
    for (const port of order.keys()) if (!connected.has(port)) step.outlets.push({ port });
    step.outlets.sort(
      (a, b) => (order.get(a.port) ?? order.size) - (order.get(b.port) ?? order.size),
    );
  }
  const steps: Step[] = [];
  const seen = new Set<Step>();
  function visit(step: Step) {
    if (seen.has(step)) return;
    seen.add(step);
    steps.push(step);
    const depth =
      step.indent + Number(step.outlets.filter((o) => o.port !== "error" || o.target).length > 1);
    for (const { target } of step.outlets) {
      const child = target && byId.get(target);
      if (!child || seen.has(child)) continue;
      child.indent = child.column === 0 ? depth : Math.max(0, Math.min(depth, child.indent) - 1);
      child.column = Math.max(child.column, step.column + 1);
      const count = (parents.get(child.node.nodeId) ?? 1) - 1;
      parents.set(child.node.nodeId, count);
      if (!count) visit(child);
    }
  }
  for (const step of byId.values()) if (!parents.has(step.node.nodeId)) visit(step);
  // Незавершённая схема с циклом тоже должна открыться для исправления.
  for (const step of byId.values()) visit(step);
  return steps;
}

// Раскрытие «Ошибка» у выбранного шага не должно двигать остальные блоки.
function persistentPorts(step: Step) {
  return step.node.type === "approval"
    ? step.outlets
    : step.outlets.filter((outlet) => outlet.port !== "error" || outlet.target);
}

/** Центрируем развилки относительно дочерних шагов и ещё свободных выходов. */
export function arrange(steps: Step[], gap: number, positions: Layout) {
  const layers = new Map<number, Step[]>();
  for (const step of steps) {
    const layer = layers.get(step.column) ?? [];
    layer.push(step);
    layers.set(step.column, layer);
  }
  const cells = new Map<string, Point>();
  const pitch = 224;
  for (const [col, layer] of [...layers].sort(([a], [b]) => b - a)) {
    let y = -Infinity;
    const offsets = layer.map((step) => {
      const targets = step.outlets.flatMap((o) => (o.target ? (cells.get(o.target)?.y ?? []) : []));
      const center = targets.length ? (Math.min(...targets) + Math.max(...targets)) / 2 : 0;
      const pad = Math.max(0, persistentPorts(step).length - 3) * 28;
      const row = Math.max(y + pad, center);
      y = row + pitch + pad;
      return row;
    });
    const mid = ((offsets[0] ?? 0) + (offsets.at(-1) ?? 0)) / 2;
    layer.forEach(({ node }, i) => {
      cells.set(node.nodeId, { x: 54 + col * gap, y: (offsets[i] ?? 0) - mid });
    });
  }
  const top = Math.min(
    0,
    ...steps.map(
      (s) => (cells.get(s.node.nodeId)?.y ?? 0) - Math.max(0, persistentPorts(s).length - 2) * 28,
    ),
  );
  for (const [id, p] of cells) {
    p.y += 32 - top;
    if (!Object.hasOwn(positions, id)) continue;
    const saved = positions[id];
    // Раньше сохранялись абсолютные координаты. Для новых движений
    // учитываем смещение относительно колонки при смене размеров панели.
    if (saved?.offset && Number.isFinite(saved.offset.x) && Number.isFinite(saved.offset.y)) {
      p.x += saved.offset.x;
      p.y += saved.offset.y;
    } else if (saved) cells.set(id, saved);
  }
  return cells;
}

export type Box = { width: number; height: number };
export type Camera = Point & { scale: number };
export type Wire = Point & {
  key: string;
  step: Step;
  outlet: Outlet;
  path: string;
  tip: string | undefined;
};

/** Единая система координат для кнопок, линий и границ «Вместить». */
export function diagram(steps: Step[], gap: number, cells: Map<string, Point>) {
  const wires: Wire[] = [];
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  function include(x: number, y: number, halfWidth: number, halfHeight: number) {
    left = Math.min(left, x - halfWidth);
    top = Math.min(top, y - halfHeight);
    right = Math.max(right, x + halfWidth);
    bottom = Math.max(bottom, y + halfHeight);
  }
  for (const step of steps) {
    const id = step.node.nodeId;
    const p = cells.get(id);
    if (!p) continue;
    // Плитка 80×80, сверху действия, снизу две строки подписи.
    include(p.x + 40, p.y + 56, 88, 102);
    const ports = persistentPorts(step);
    const count = ports.length;
    const start = p.x + 80;
    const center = p.y + 40;
    let last = -Infinity;
    let returns = 0;
    let number = 0;
    for (const outlet of step.outlets) {
      const end = outlet.target ? cells.get(outlet.target) : undefined;
      const index = outlet === ports[number] ? number++ : -1;
      const row = index < 0 ? 1 : index - (count - 1) / 2;
      const from = center + (index < 0 ? 28 : row * Math.min(28, 52 / Math.max(1, count - 1)));
      const radius =
        outlet.port === "out"
          ? 28
          : outlet.port === "error"
            ? 46
            : outlet.port.length > 3
              ? 66
              : 38;
      const to =
        end?.x ?? start + (outlet.port === "out" ? 56 : Math.max(radius + 6, (gap - 80) / 2));
      const yEnd = end ? end.y + 40 : index < 0 ? Math.max(center, last) + 56 : center + row * 56;
      const x = end ? (start + to) / 2 : to;
      let y = end ? (from + yEnd) / 2 : yEnd;
      let path: string;
      if (end && to - start < 36) {
        // Обратное ребро, петля или блок, перенесённый влево от родителя.
        // Обходим оба блока сверху, оставляя доступ к точке вставки.
        y = Math.min(center, yEnd) - 128 - returns++ * 56;
        const a = start + 72;
        const b = to - 72;
        path = `M${start} ${from} C${a} ${from} ${a} ${y} ${start} ${y} H${to} C${b} ${y} ${b} ${yEnd} ${to} ${yEnd}`;
        include(a, y, 0, 0);
        include(b, y, 0, 0);
      } else {
        // У симметричной кубической кривой середина точно совпадает с «+».
        const arm = Math.max(24, (to - start) * 0.46);
        path = `M${start} ${from} C${start + arm} ${from} ${to - arm} ${yEnd} ${to} ${yEnd}`;
        // Несколько выходов могут вести в один и тот же узел объединения.
        // Разводим кнопки у совпавших веток, не меняя индекс ребра графа.
        if (y < last + 48) {
          y = last + 56;
          const bend = (x - start) * 0.5;
          path = `M${start} ${from} C${start + bend} ${from} ${x - bend} ${y} ${x} ${y}`;
          if (end) path += ` S${to - bend} ${yEnd} ${to} ${yEnd}`;
        }
      }
      last = Math.max(last, y);
      include(x, y, radius, 24);
      wires.push({
        key: JSON.stringify([id, outlet.port, outlet.edge]),
        step,
        outlet,
        x,
        y,
        path,
        tip: end ? `M${to - 9} ${yEnd - 5}l9 5-9 5Z` : undefined,
      });
    }
  }
  const bounds = cells.size
    ? { x: (left + right) / 2, y: (top + bottom) / 2, width: right - left, height: bottom - top }
    : { x: 0, y: 0, width: 1, height: 1 };
  return { cells, wires, bounds };
}

export function fitCamera(box: Box, bounds: Box & Point, initial = false): Camera {
  const scale = Math.max(
    initial ? 0.38 : 0,
    Math.min(
      1.16,
      Math.max(1, box.width - 23) / bounds.width,
      Math.max(1, box.height - 162) / bounds.height,
    ),
  );
  return { x: box.width / 2 - bounds.x * scale, y: box.height / 2 - bounds.y * scale, scale };
}

export function zoomAt(camera: Camera, desired: number, anchor: Point): Camera {
  // После команды «Вместить» большая схема может быть меньше обычного
  // нижнего предела. Прокрутка вниз не должна внезапно её увеличивать.
  const scale = Math.max(Math.min(0.36, camera.scale), Math.min(1.9, desired));
  if (scale === camera.scale) return camera;
  const factor = scale / camera.scale;
  return {
    x: anchor.x + (camera.x - anchor.x) * factor,
    y: anchor.y + (camera.y - anchor.y) * factor,
    scale,
  };
}

/** Порог задан в экранных пикселях, независимо от масштаба схемы. */
export function snapPoint(
  cells: ReadonlyMap<string, Point>,
  id: string,
  point: Point,
  scale: number,
  free: boolean,
) {
  const p = { x: Math.round(point.x), y: Math.round(point.y) };
  const guides: Partial<Point> = {};
  if (!free) {
    const nearest = { x: 6 / scale, y: 6 / scale };
    for (const [other, pos] of cells) {
      if (other === id) continue;
      for (const axis of ["x", "y"] as const) {
        const delta = Math.abs(point[axis] - pos[axis]);
        if (delta >= nearest[axis]) continue;
        nearest[axis] = delta;
        p[axis] = pos[axis];
        guides[axis] = pos[axis] + 40;
      }
    }
  }
  return { id, p, guides };
}
