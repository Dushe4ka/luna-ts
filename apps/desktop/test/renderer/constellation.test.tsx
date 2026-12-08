/** @jsxImportSource react */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { render } from "@testing-library/react";
import { ConstellationBackground } from "../../src/renderer/src/components/ConstellationBackground.tsx";
import {
  cursorLinks,
  links,
  makeStars,
  STAR_COUNT,
} from "../../src/renderer/src/lib/constellation.ts";
import { withDom } from "./setup.ts";

withDom();

interface Env {
  raf: number;
  cancelled: number[];
  fills: number;
  reduced: boolean;
}

let env: Env;
const restores: (() => void)[] = [];

function stub(target: object, key: string, value: unknown) {
  const t = target as Record<string, unknown>;
  const original = t[key];
  restores.push(() => {
    t[key] = original;
  });
  t[key] = value;
}

beforeEach(() => {
  env = { raf: 0, cancelled: [], fills: 0, reduced: false };
  stub(globalThis, "requestAnimationFrame", () => {
    env.raf += 1;
    return env.raf;
  });
  stub(globalThis, "cancelAnimationFrame", (id: number) => {
    env.cancelled.push(id);
  });
  stub(window, "matchMedia", (query: string) => ({
    media: query,
    matches: query.includes("reduced-motion") ? env.reduced : false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  const ctx = {
    setTransform: () => {},
    clearRect: () => {},
    beginPath: () => {},
    moveTo: () => {},
    lineTo: () => {},
    stroke: () => {},
    arc: () => {},
    fill: () => {
      env.fills += 1;
    },
  };
  stub(HTMLCanvasElement.prototype, "getContext", () => ctx);
  stub(HTMLElement.prototype, "getBoundingClientRect", () => ({
    left: 0,
    top: 0,
    width: 800,
    height: 600,
  }));
  Object.defineProperty(document, "hidden", { value: false, configurable: true });
});

afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
  Reflect.deleteProperty(document, "hidden");
});

describe("математика созвездия", () => {
  test("плотности 40/64/90", () => {
    expect(STAR_COUNT).toEqual({ few: 40, medium: 64, many: 90 });
  });

  test("линии — ближе 24% меньшей стороны, курсор ×1.4", () => {
    const stars = [
      { x: 0, y: 0, vx: 0, vy: 0, r: 1 },
      { x: 100, y: 0, vx: 0, vy: 0, r: 1 },
      { x: 150, y: 0, vx: 0, vy: 0, r: 1 },
    ];
    // меньшая сторона 500 → порог 120
    expect(links(stars, 1000, 500).map((l) => [l.a, l.b])).toEqual([
      [0, 1],
      [1, 2],
    ]);
    // порог курсора 168: из точки (0,200) достаёт только звезду 0 (расстояние 200 > 168 — нет)
    expect(cursorLinks(stars, 1000, 500, 0, 150).map((c) => c.i)).toEqual([0]);
    expect(cursorLinks(stars, 1000, 500, 0, 169)).toEqual([]);
  });

  test("makeStars создаёт запрошенное число", () => {
    expect(makeStars(64, 800, 600, Math.random)).toHaveLength(64);
  });
});

describe("ConstellationBackground", () => {
  test("анимирует: просит кадры", () => {
    render(<ConstellationBackground density="medium" />);
    expect(env.raf).toBeGreaterThan(0);
  });

  test("reduced motion — один неподвижный кадр, цикла нет", () => {
    env.reduced = true;
    render(<ConstellationBackground density="few" />);
    expect(env.raf).toBe(0);
    expect(env.fills).toBe(40);
  });

  test("настройка «меньше движения» (still) — один неподвижный кадр без цикла", () => {
    render(<ConstellationBackground density="few" still />);
    expect(env.raf).toBe(0);
    expect(env.fills).toBe(40);
  });

  test("document.hidden останавливает цикл, возвращение — запускает", () => {
    const view = render(<ConstellationBackground density="medium" />);
    const before = env.raf;
    expect(before).toBeGreaterThan(0);
    Object.defineProperty(document, "hidden", { value: true, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(env.cancelled).toContain(before);
    expect(env.raf).toBe(before);
    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(env.raf).toBe(before + 1);
    view.unmount();
  });

  test("выключенный фон ничего не рисует", () => {
    render(<ConstellationBackground density="many" enabled={false} />);
    expect(env.raf).toBe(0);
    expect(env.fills).toBe(0);
  });

  test("без canvas-контекста не падает", () => {
    stub(HTMLCanvasElement.prototype, "getContext", () => null);
    expect(() => render(<ConstellationBackground density="few" />)).not.toThrow();
  });
});
