import { useEffect, useState } from "react";

export type Side = "left" | "right";
interface Panel {
  width: number;
  hidden: boolean;
}
type Layout = Record<Side, Panel>;

const key = "luna.workshop.sidebars.v1";
const min = { left: 248, right: 276 };
const max = { left: 420, right: 620 };

function initial(): Layout {
  const layout = {
    left: { width: 288, hidden: false },
    right: { width: 324, hidden: false },
  };
  try {
    const raw = JSON.parse(window.localStorage.getItem(key) ?? "null");
    for (const side of ["left", "right"] as const) {
      const panel = raw?.[side];
      if (Number.isInteger(panel?.width) && panel.width >= min[side] && panel.width <= max[side])
        layout[side] = { width: panel.width, hidden: panel.hidden === true };
    }
  } catch {
    // Окно может работать без доступного хранилища.
  }
  return layout;
}

// При уменьшении окна сохраняем предпочтения. Сначала сокращаем правую панель,
// а в узком окне открываем её поверх ленты.
export function fitPanels(layout: Layout, width: number, rightDocked: boolean) {
  const room = Math.max(min.left, width - 426);
  const space = Math.max(min.left + min.right, room);
  const leftLimit = Math.min(max.left, rightDocked ? space - min.right : room);
  const left = Math.min(layout.left.width, leftLimit);
  const rightLimit = Math.min(max.right, space - (layout.left.hidden ? 0 : left));
  const right = Math.min(layout.right.width, rightLimit);
  return {
    left,
    right,
    leftLimit: Math.min(leftLimit, rightDocked ? space - right : max.left),
    rightLimit,
  };
}

export function useSidebars(rightAvailable: boolean, compact: boolean) {
  const [layout, setLayout] = useState(initial);
  const [viewport, setViewport] = useState(window.innerWidth);
  const [preview, setPreview] = useState<Side | null>(null);
  const [drag, setDrag] = useState<{ side: Side; width: number } | null>(null);
  const rightDocked = rightAvailable && !compact && !layout.right.hidden;
  const size = fitPanels(layout, viewport, rightDocked);
  const left = drag?.side === "left" ? drag.width : layout.left.hidden ? 0 : size.left;
  const right = drag?.side === "right" ? drag.width : rightDocked ? size.right : 0;
  useEffect(() => {
    const resize = () => {
      setViewport(window.innerWidth);
      setDrag(null);
      setPreview(null);
    };
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  useEffect(() => {
    try {
      window.localStorage.setItem(key, JSON.stringify(layout));
    } catch {
      // Настройки сохранятся до закрытия окна.
    }
  }, [layout]);

  function commit(side: Side, width: number) {
    setPreview(null);
    setDrag(null);
    setLayout((prev) => ({
      ...prev,
      // При ручном изменении фиксируем фактическую ширину соседней панели.
      // Иначе она вернётся к сохранённому размеру и отнимет место у чата.
      ...(side === "left" && rightDocked ? { right: { ...prev.right, width: size.right } } : {}),
      [side]: { hidden: width === 0, width: width || prev[side].width },
    }));
  }
  function controls(side: Side) {
    const limit = side === "left" ? size.leftLimit : size.rightLimit;
    const range = (value: number) => Math.max(min[side], Math.min(limit, Math.round(value)));
    return {
      side,
      width: side === "left" ? left : right,
      limit,
      dragging: drag?.side === side,
      onResize: (value: number, final: boolean) => {
        const pixels = value < min[side] * 0.62 ? 0 : range(value);
        if (final) commit(side, pixels);
        else setDrag({ side, width: pixels });
      },
      onCancel: () => setDrag(null),
      open: () => commit(side, layout[side].width),
      close: () => commit(side, 0),
    };
  }
  return {
    viewport,
    left: controls("left"),
    right: controls("right"),
    preview,
    setPreview,
    floatingWidth: preview ? layout[preview].width : 0,
    dragging: !!drag,
  };
}
