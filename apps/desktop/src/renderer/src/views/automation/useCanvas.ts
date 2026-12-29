import {
  type FocusEvent,
  type MouseEvent,
  type PointerEvent,
  type RefObject,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  arrange,
  type Box,
  type Camera,
  diagram,
  fitCamera,
  type Layout,
  type Point,
  type Step,
  snapPoint,
  zoomAt,
} from "./flow.ts";

type Actions = {
  selected: string;
  positions: Layout;
  docked?: boolean | undefined;
  move: (id: string, p: Layout[string]) => void;
  align?: (() => void) | undefined;
};
type View = Camera & { animate?: boolean };
type Preview = ReturnType<typeof snapPoint>;
type Drag = {
  pointer: number;
  start: Point;
  camera: Camera;
  node?: { id: string; origin: Point };
  moved: boolean;
  preview?: Preview;
};

function useCanvasSize(viewport: RefObject<HTMLElement | null>, docked: boolean) {
  const [size, setSize] = useState<Box>({ width: 900, height: 600 });
  useLayoutEffect(() => {
    const area = viewport.current;
    if (!area) return;
    function measure({ width, height }: Box) {
      if (width > 0 && height > 0) {
        setSize((before) =>
          before.width === width && before.height === height ? before : { width, height },
        );
      }
    }
    measure(area.getBoundingClientRect());
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) measure(entry.contentRect);
    });
    observer.observe(area);
    return () => observer.disconnect();
  }, [viewport]);
  return useMemo(() => {
    const reserve = docked ? Math.min(398, Math.max(338, size.width * 0.27)) : 0;
    return { width: Math.max(1, size.width - reserve), height: size.height };
  }, [docked, size]);
}

function reveal(view: View, box: Box, point: Point, link = false): View {
  const x = point.x * view.scale + view.x;
  const y = point.y * view.scale + view.y;
  const margin = Math.min(box.width / 2, (link ? 66 : 58) * view.scale + 6);
  const top = Math.min(box.height / 2, 72 + (link ? 24 : 86) * view.scale);
  const bottom = Math.max(box.height / 2, box.height - 72 - (link ? 24 : 110) * view.scale);
  const dx = Math.max(margin, Math.min(box.width - margin, x)) - x;
  const dy = Math.max(top, Math.min(bottom, y)) - y;
  return dx || dy ? { x: view.x + dx, y: view.y + dy, scale: view.scale } : view;
}

const ignored =
  'input, textarea, select, [contenteditable], [role="textbox"], [role="combobox"], [role="slider"], dialog, [role="dialog"], [role="alertdialog"], [role="menu"], .ae-menu, [inert]';
const arrows = new Map<string, [number, number]>([
  ["ArrowLeft", [-16, 0]],
  ["ArrowRight", [16, 0]],
  ["ArrowUp", [0, -16]],
  ["ArrowDown", [0, 16]],
]);

export function useCanvas(
  viewport: RefObject<HTMLElement | null>,
  steps: Step[],
  { selected, move: savePosition, align, positions, docked }: Actions,
) {
  const box = useCanvasSize(viewport, !!docked);
  // После ручного жеста фиксируем и шаг колонок. Иначе временная боковая
  // панель («Проба») перекомпонует граф даже при неизменном transform.
  const [manualGap, setManualGap] = useState<number | null>(null);
  const gap = useMemo(() => {
    if (manualGap !== null) return manualGap;
    const wide = steps.some(
      ({ node, outlets }) =>
        ["approval", "loop", "switch", "parallel"].includes(node.type) &&
        outlets.some((o) => o.target),
    );
    return Math.min(271, Math.max(wide ? 226 : 184, Math.floor((box.width - 233) / 3)));
  }, [steps, box.width, manualGap]);
  const move = useCallback(
    (id: string, p: Point) => {
      // Вычисляем исходную точку один раз при фиксации движения.
      const origin = arrange(steps, gap, {}).get(id);
      if (origin) savePosition(id, { ...p, offset: { x: p.x - origin.x, y: p.y - origin.y } });
    },
    [steps, gap, savePosition],
  );
  const scene = useMemo(
    () => diagram(steps, gap, arrange(steps, gap, positions)),
    [steps, gap, positions],
  );
  const [view, setView] = useState<View>(() => fitCamera(box, scene.bounds, true));
  const [preview, setPreview] = useState<Preview | null>(null);
  const drawing = useMemo(
    () => (preview ? diagram(steps, gap, new Map(scene.cells).set(preview.id, preview.p)) : scene),
    [steps, gap, scene, preview],
  );
  const [fitRequest, requestFit] = useState(0);
  const drag = useRef<Drag | null>(null);
  const suppressClick = useRef(false);
  const frame = useRef<number | null>(null);
  const previous = useRef({ box, selected: "", fitRequest });

  // Правки графа, пробы и открытие инспектора сами по себе не меняют камеру.
  // При выравнивании ждём сброса координат родителем в том же обновлении React.
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = { box, selected, fitRequest };
    const fit = before.fitRequest !== fitRequest;
    const resize = before.box !== box && manualGap === null;
    if (fit || resize) {
      setView({ ...fitCamera(box, scene.bounds, !fit), animate: fit });
    }
    const p = scene.cells.get(selected);
    if (!fit && p && !drag.current && (selected !== before.selected || resize)) {
      setView((v) => reveal(v, box, { x: p.x + 40, y: p.y + 40 }));
    }
  }, [box, scene, selected, fitRequest, manualGap]);

  const command = useCallback(
    (key: string) => {
      if (key === "align") align?.();
      if (key === "1" || key === "align") {
        setManualGap(null);
        requestFit((n) => n + 1);
        return;
      }
      setManualGap(gap);
      setView((v) => ({
        ...zoomAt(v, key === "0" ? 1 : v.scale + (key === "-" ? -0.12 : 0.12), {
          x: box.width / 2,
          y: box.height / 2,
        }),
        animate: true,
      }));
    },
    [align, box, gap],
  );

  useLayoutEffect(() => {
    const area = viewport.current;
    if (!area) return;
    const editor =
      area.closest<HTMLElement>(".ae") ?? area.closest<HTMLElement>(".ae-stage") ?? area;
    function keyDown(e: KeyboardEvent) {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        e.altKey ||
        e.ctrlKey ||
        e.metaKey ||
        drag.current ||
        !(e.target instanceof Element) ||
        e.target.closest(ignored) ||
        area?.closest("[inert], fieldset:disabled") ||
        editor.querySelector('dialog[open], [role="dialog"], [role="alertdialog"], [role="menu"]')
      )
        return;
      const delta = arrows.get(e.key);
      const id = e.target.closest<HTMLElement>(".ae-node:not([data-vacant])")?.dataset.nodeId;
      const p = id && scene.cells.get(id);
      if (delta && id && p && area?.contains(e.target)) {
        const next = { x: p.x + delta[0], y: p.y + delta[1] };
        move(id, next);
        setView((v) => reveal(v, box, { x: next.x + 40, y: next.y + 40 }));
      } else if (e.shiftKey && (e.code === "Digit1" || e.key === "!" || e.key === "1")) {
        if (!align || e.repeat) return;
        command("align");
      } else if (e.key === "+" || (!e.shiftKey && ["-", "=", "1", "0"].includes(e.key))) {
        command(e.key);
      } else return;
      e.preventDefault();
      e.stopPropagation();
    }
    editor.addEventListener("keydown", keyDown);
    return () => editor.removeEventListener("keydown", keyDown);
  }, [align, box, command, move, scene, viewport]);

  useLayoutEffect(() => {
    const area = viewport.current;
    if (!area) return;
    function wheel(e: WheelEvent) {
      if (!area || e.defaultPrevented || (e.target instanceof Element && e.target.closest(ignored)))
        return;
      e.preventDefault();
      if (drag.current) return;
      setManualGap(gap);
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? box.height : 1;
      const dx = e.deltaX * unit;
      const dy = e.deltaY * unit;
      if (e.ctrlKey || e.metaKey) {
        const rect = area.getBoundingClientRect();
        const anchor = { x: e.clientX - rect.left, y: e.clientY - rect.top };
        setView((v) => zoomAt(v, v.scale * Math.exp(-dy * 0.012), anchor));
      } else {
        const horizontal = e.shiftKey && !dx;
        setView((v) => ({
          x: v.x - (horizontal ? dy : dx),
          y: v.y - (horizontal ? 0 : dy),
          scale: v.scale,
        }));
      }
    }
    area.addEventListener("wheel", wheel, { passive: false });
    return () => area.removeEventListener("wheel", wheel);
  }, [box, viewport, gap]);

  // Плавающая панель читает координаты якоря после применения transform.
  useLayoutEffect(() => {
    const area = viewport.current;
    if (!area) return;
    function notify() {
      area?.dispatchEvent(new CustomEvent("ae-viewport", { bubbles: true }));
    }
    notify();
    if (!view.animate || preview) return;
    const board = area.querySelector(".ae-board");
    let raf = 0;
    function follow() {
      notify();
      if (board?.getAnimations?.().some((a) => a.playState === "running"))
        raf = requestAnimationFrame(follow);
    }
    raf = requestAnimationFrame(follow);
    return () => cancelAnimationFrame(raf);
  }, [view, viewport, preview]);

  function onFocus(e: FocusEvent<HTMLElement>) {
    if (drag.current || !e.currentTarget.contains(e.target) || !e.target.matches(":focus-visible"))
      return;
    const node = e.target.closest(".ae-cell")?.querySelector<HTMLElement>(".ae-node");
    const p = scene.cells.get(node?.dataset.nodeId ?? "");
    if (p) setView((v) => reveal(v, box, { x: p.x + 40, y: p.y + 40 }));
    else if (e.target.matches(".ae-link")) {
      const at = {
        x: Number.parseFloat(e.target.style.left),
        y: Number.parseFloat(e.target.style.top),
      };
      setView((v) => reveal(v, box, at, true));
    }
  }

  useLayoutEffect(
    () => () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
    },
    [],
  );

  function onPointerDown(e: PointerEvent<HTMLElement>) {
    if (
      drag.current ||
      e.button !== 0 ||
      e.ctrlKey ||
      !(e.target instanceof Element) ||
      !e.currentTarget.contains(e.target) ||
      e.target.closest(ignored) ||
      e.currentTarget.closest("fieldset:disabled")
    )
      return;
    suppressClick.current = false;
    const button = e.target.closest("button");
    const id = button?.dataset.nodeId;
    const origin = id && scene.cells.get(id);
    if (button && (!origin || button.disabled || button.dataset.vacant)) return;
    const state: Drag = {
      pointer: e.pointerId,
      start: { x: e.clientX, y: e.clientY },
      camera: view,
      moved: false,
    };
    if (origin && id) state.node = { id, origin };
    drag.current = state;
    if (!button) e.currentTarget.focus({ preventScroll: true });
    (button ?? e.currentTarget).setPointerCapture?.(e.pointerId);
  }

  function onPointerMove(e: PointerEvent<HTMLElement>) {
    const state = drag.current;
    if (!state || e.pointerId !== state.pointer) return;
    const dx = e.clientX - state.start.x;
    const dy = e.clientY - state.start.y;
    if (!state.moved && Math.hypot(dx, dy) < 4) return;
    state.moved = true;
    const { node, camera } = state;
    if (!node) {
      setManualGap(gap);
      setView({ x: camera.x + dx, y: camera.y + dy, scale: camera.scale });
      return;
    }
    state.preview = snapPoint(
      scene.cells,
      node.id,
      {
        x: node.origin.x + dx / camera.scale,
        y: node.origin.y + dy / camera.scale,
      },
      camera.scale,
      e.altKey,
    );
    if (frame.current === null) {
      frame.current = requestAnimationFrame(() => {
        frame.current = null;
        setPreview(state.preview ?? null);
      });
    }
  }

  function finish(e: PointerEvent<HTMLElement>) {
    const state = drag.current;
    if (!state || state.pointer !== e.pointerId) return;
    drag.current = null;
    suppressClick.current = state.moved;
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    setPreview(null);
    const { node, preview } = state;
    if (
      e.type === "pointerup" &&
      node &&
      preview &&
      (preview.p.x !== node.origin.x || preview.p.y !== node.origin.y)
    ) {
      move(node.id, preview.p);
    }
  }

  function onClickCapture(e: MouseEvent<HTMLElement>) {
    if (suppressClick.current && e.detail) {
      e.preventDefault();
      e.stopPropagation();
    }
    suppressClick.current = false;
  }

  return {
    box,
    drawing,
    view,
    preview,
    command,
    handlers: {
      onFocus,
      onPointerDown,
      onPointerMove,
      onPointerUp: finish,
      onPointerCancel: finish,
      onLostPointerCapture: finish,
      onClickCapture,
    },
  };
}
