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
    let frame = 0;
    let last = 0;

    const readColors = (): void => {
      const style = getComputedStyle(root);
      starColor = style.getPropertyValue("--star").trim();
      lineColor = style.getPropertyValue("--star-line").trim();
    };

    const draw = (): void => {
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

    const shouldAnimate = (): boolean => !document.hidden && !reducedQuery.matches && !still;

    const tick = (now: number): void => {
      const dt = Math.min(MAX_DT, (now - last) / 1000);
      last = now;
      stepStars(stars, width, height, dt);
      draw();
      frame = requestAnimationFrame(tick);
    };

    const stop = (): void => {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
    };

    /** Запускает цикл или рисует один неподвижный кадр, если движение не нужно. */
    const sync = (): void => {
      stop();
      if (width === 0 || height === 0) return;
      if (shouldAnimate()) {
        last = performance.now();
        frame = requestAnimationFrame(tick);
      } else if (!document.hidden) {
        draw();
      }
    };

    /** Звёзды создаются, когда размер впервые известен; дальше растягиваются вслед за областью. */
    const resize = (): void => {
      const rect = container.getBoundingClientRect();
      if (stars.length === 0) {
        if (rect.width > 0 && rect.height > 0)
          stars = makeStars(STAR_COUNT[density], rect.width, rect.height, Math.random);
      } else {
        rescaleStars(stars, width, height, rect.width, rect.height);
      }
      width = rect.width;
      height = rect.height;
      dpr = window.devicePixelRatio || 1;
      canvas.width = Math.max(1, Math.round(width * dpr));
      canvas.height = Math.max(1, Math.round(height * dpr));
      sync();
    };

    const onPointerMove = (e: PointerEvent): void => {
      const own = container.getBoundingClientRect();
      cursor = { x: e.clientX - own.left, y: e.clientY - own.top };
      if (!frame && width > 0 && !document.hidden) draw();
    };
    const onPointerLeave = (): void => {
      cursor = null;
      if (!frame && width > 0 && !document.hidden) draw();
    };

    readColors();
    const resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(resize) : null;
    resizeObserver?.observe(container);
    const themeObserver = new MutationObserver(() => {
      readColors();
      if (!frame && width > 0) draw();
    });
    themeObserver.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    // Курсор ловим на контейнере: canvas сам pointer-events не получает.
    container.addEventListener("pointermove", onPointerMove);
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
      container.removeEventListener("pointermove", onPointerMove);
      container.removeEventListener("pointerleave", onPointerLeave);
      document.removeEventListener("visibilitychange", sync);
      reducedQuery.removeEventListener("change", sync);
    };
  }, [density, enabled, still]);

  // biome-ignore lint/a11y/noAriaHiddenOnFocusable: canvas не фокусируется, правило срабатывает ложно
  return <canvas ref={canvasRef} style={canvasStyle} aria-hidden="true" />;
}
