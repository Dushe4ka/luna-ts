/** @jsxImportSource react */
import { type CSSProperties, type ReactElement, useEffect, useRef } from "react";
import {
  cursorLinks,
  type Density,
  links,
  makeStars,
  rescaleStars,
  STAR_COUNT,
  type Star,
  stepStars,
} from "../lib/constellation.ts";

export interface ConstellationBackgroundProps {
  density: Density;
  /** Настройка «Фон»: выключенный фон не рисуется. */
  enabled?: boolean;
  /** Настройка «Меньше движения»: один неподвижный кадр, как при системной настройке. */
  still?: boolean;
}

const FRAME_MS = 1000 / 30;
const IDLE_MS = 5000;
const MAX_DT = 0.05; // секунд: после паузы звёзды не «прыгают»
const LINK_ALPHA = 0.5;

const canvasStyle: CSSProperties = {
  position: "absolute",
  inset: 0,
  width: "100%",
  height: "100%",
  pointerEvents: "none",
};

/** Фон «Созвездия»: дрейфующие звёзды со связями, на canvas под всем содержимым окна. */
export function ConstellationBackground({
  density,
  enabled = true,
  still = false,
}: ConstellationBackgroundProps): ReactElement {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  // Переключение «Меньше движения» не создаёт новое случайное небо.
  const motion = useRef<{ still: boolean; sync?: () => void }>({ still });
  useEffect(() => {
    motion.current.still = still;
    motion.current.sync?.();
  }, [still]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const container = canvas?.parentElement;
    const ctx = canvas?.getContext("2d");
    // Нет canvas-контекста (например, в тестах) — фон просто не рисуется.
    if (!canvas || !container || !ctx || !enabled) return;

    const reducedQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    const root = document.documentElement;

    let stars: Star[] = [];
    let width = 0;
    let height = 0;
    let dpr = 1;
    let starColor = "";
    let lineColor = "";
    let cursor: { x: number; y: number } | null = null;
    let pointer: { clientX: number; clientY: number } | null = null;
    let sized = false;
    let animated = false;
    let frame: number | null = null;
    let last: number | null = null;
    let idleAt = 0;

    const readColors = (): void => {
      const style = getComputedStyle(root);
      starColor = style.getPropertyValue("--star").trim();
      lineColor = style.getPropertyValue("--star-line").trim();
    };

    const draw = (): void => {
      if (pointer) {
        const rect = container.getBoundingClientRect();
        cursor = { x: pointer.clientX - rect.left, y: pointer.clientY - rect.top };
        pointer = null;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      ctx.strokeStyle = lineColor;
      ctx.lineWidth = 1;
      for (const l of links(stars, width, height)) {
        const a = stars[l.a] as Star;
        const b = stars[l.b] as Star;
        ctx.globalAlpha = l.alpha * LINK_ALPHA;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
      }
      if (cursor) {
        for (const c of cursorLinks(stars, width, height, cursor.x, cursor.y)) {
          const s = stars[c.i] as Star;
          ctx.globalAlpha = c.alpha * LINK_ALPHA;
          ctx.beginPath();
          ctx.moveTo(cursor.x, cursor.y);
          ctx.lineTo(s.x, s.y);
          ctx.stroke();
        }
      }
      ctx.globalAlpha = 1;
      ctx.fillStyle = starColor;
      for (const s of stars) {
        ctx.beginPath();
        ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
        ctx.fill();
      }
    };

    const tick = (now: number): void => {
      frame = null;
      if (now >= idleAt) return;
      // Первый кадр после паузы показываем без шага. Допуск на округление меток rAF.
      if (last === null || now - last >= FRAME_MS - 0.5) {
        if (last !== null) stepStars(stars, width, height, Math.min(MAX_DT, (now - last) / 1000));
        last = now;
        draw();
      }
      frame = requestAnimationFrame(tick);
    };

    const stop = (): void => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
    };

    const wake = (): void => {
      if (!animated) return;
      idleAt = performance.now() + IDLE_MS;
      if (frame === null) {
        last = null;
        frame = requestAnimationFrame(tick);
      }
    };

    const sync = (): void => {
      stop();
      pointer = cursor = null;
      animated = sized && !document.hidden && !reducedQuery.matches && !motion.current.still;
      if (animated) wake();
      else if (sized && !document.hidden) draw();
    };

    /** При сворачивании сохраняем последнюю ненулевую геометрию. */
    const resize = (): void => {
      const rect = container.getBoundingClientRect();
      const ratio = window.devicePixelRatio || 1;
      if (rect.width <= 0 || rect.height <= 0) {
        sized = false;
        sync();
        return;
      }
      if (sized && rect.width === width && rect.height === height && ratio === dpr) return;
      sized = true;
      if (stars.length === 0) {
        stars = makeStars(STAR_COUNT[density], rect.width, rect.height, Math.random);
      } else {
        rescaleStars(stars, width, height, rect.width, rect.height);
      }
      width = rect.width;
      height = rect.height;
      dpr = ratio;
      canvas.width = Math.max(1, Math.round(width * dpr));
      canvas.height = Math.max(1, Math.round(height * dpr));
      sync();
    };

    const onPointerMove = (e: PointerEvent): void => {
      if (!animated) return;
      pointer = { clientX: e.clientX, clientY: e.clientY };
      wake();
    };
    const onPointerLeave = (): void => {
      if (!pointer && !cursor) return;
      pointer = cursor = null;
      wake();
    };

    motion.current.sync = sync;
    readColors();
    const resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(resize) : null;
    resizeObserver?.observe(container);
    const themeObserver = new MutationObserver(() => {
      readColors();
      if (frame === null && sized && !document.hidden) draw();
    });
    themeObserver.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    // Курсор ловим на контейнере: canvas сам pointer-events не получает.
    container.addEventListener("pointermove", onPointerMove, true);
    container.addEventListener("pointerdown", wake, true);
    container.addEventListener("wheel", wake, { capture: true, passive: true });
    container.addEventListener("keydown", wake, true);
    container.addEventListener("pointerleave", onPointerLeave);
    document.addEventListener("visibilitychange", sync);
    reducedQuery.addEventListener("change", sync);
    resize();

    return () => {
      stop();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      resizeObserver?.disconnect();
      themeObserver.disconnect();
      delete motion.current.sync;
      container.removeEventListener("pointermove", onPointerMove, true);
      container.removeEventListener("pointerdown", wake, true);
      container.removeEventListener("wheel", wake, true);
      container.removeEventListener("keydown", wake, true);
      container.removeEventListener("pointerleave", onPointerLeave);
      document.removeEventListener("visibilitychange", sync);
      reducedQuery.removeEventListener("change", sync);
    };
  }, [density, enabled]);

  // biome-ignore lint/a11y/noAriaHiddenOnFocusable: canvas не фокусируется, правило срабатывает ложно
  return <canvas ref={canvasRef} style={canvasStyle} aria-hidden="true" />;
}
