/** @jsxImportSource react */
import { afterEach, expect, test } from "bun:test";
import { render } from "@testing-library/react";
import { ConstellationBackground } from "../../src/renderer/src/components/ConstellationBackground.tsx";
import { cursorLinks, links } from "../../src/renderer/src/lib/constellation.ts";
import { withDom } from "./setup.ts";

withDom();

const restores: (() => void)[] = [];

function replace(target: object, key: string, value: unknown) {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, writable: true, value });
  restores.push(() => {
    if (descriptor) Object.defineProperty(target, key, descriptor);
    else Reflect.deleteProperty(target, key);
  });
}

afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
});

function mount() {
  let now = 0;
  let id = 0;
  const frames = new Map<number, FrameRequestCallback>();
  let arcs = 0;
  let lastX = 0;
  let reads = 0;
  let resize = () => {};
  const rect = { left: 10, top: 20, width: 800, height: 600 };
  const media = Object.assign(new EventTarget(), { matches: false });
  replace(window, "matchMedia", () => media);
  replace(document, "hidden", false);
  replace(performance, "now", () => now);
  replace(globalThis, "requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++id, callback);
    return id;
  });
  replace(globalThis, "cancelAnimationFrame", (key: number) => frames.delete(key));
  replace(
    globalThis,
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  replace(HTMLElement.prototype, "getBoundingClientRect", () => {
    reads++;
    return rect;
  });
  // Одинаковые координаты всех звёзд позволяют отследить шаг и линии курсора.
  replace(Math, "random", () => 0.5);
  const origins: number[] = [];
  const ctx = {
    setTransform() {},
    clearRect() {
      origins.length = 0;
    },
    beginPath() {},
    moveTo(x: number) {
      origins.push(x);
    },
    lineTo() {},
    stroke() {},
    arc(x: number) {
      arcs++;
      lastX = x;
    },
    fill() {},
  };
  replace(HTMLCanvasElement.prototype, "getContext", () => ctx);
  const view = render(<ConstellationBackground density="few" />);
  return {
    view,
    frames,
    origins,
    reads: () => reads,
    paints: () => arcs / 40,
    x: () => lastX,
    advance(ms: number, hz = 120) {
      const start = now;
      const count = Math.round((ms * hz) / 1000);
      for (let i = 1; i <= count; i++) {
        now = start + (i * ms) / count;
        const callbacks = [...frames.values()];
        frames.clear();
        for (const callback of callbacks) callback(now);
      }
    },
    move(clientX = 410) {
      view.container.dispatchEvent(new PointerEvent("pointermove", { clientX, clientY: 320 }));
    },
    hide(hidden: boolean) {
      replace(document, "hidden", hidden);
      document.dispatchEvent(new Event("visibilitychange"));
    },
    reduce(reduced: boolean) {
      media.matches = reduced;
      media.dispatchEvent(new Event("change"));
    },
    width(width: number) {
      rect.width = width;
      resize();
    },
  };
}

test("на 120 Гц фон рисует до 30 кадров/с, сохраняет скорость и полностью засыпает", () => {
  const bg = mount();
  bg.advance(1000);
  const active = bg.paints();
  expect(active).toBe(30);
  expect(bg.x()).toBeCloseTo(394, 0);
  bg.advance(4100);
  expect(bg.frames.size).toBe(0);
  const count = bg.paints();
  const x = bg.x();
  bg.advance(60000);
  expect(bg.paints()).toBe(count);
  bg.move();
  bg.advance(10);
  expect(bg.x()).toBe(x);
  expect(bg.frames.size).toBe(1);
  bg.advance(100);
  expect(bg.x()).toBeLessThan(x);
});

test("серия pointermove читает геометрию один раз за кадр и берёт последний курсор", () => {
  const bg = mount();
  const before = bg.reads();
  for (let i = 0; i < 100; i++) bg.move(400 + i);
  expect(bg.frames.size).toBe(1);
  bg.advance(40);
  expect(bg.reads() - before).toBe(1);
  expect(bg.origins).toContain(489);
  bg.view.container.dispatchEvent(new Event("pointerleave"));
  bg.advance(50);
  expect(bg.origins).not.toContain(489);
});

test("клавиатура, нажатие и прокрутка продлевают движение, после размонтирования цикл не оживает", () => {
  const bg = mount();
  for (const type of ["keydown", "pointerdown", "wheel"]) {
    bg.advance(5100);
    expect(bg.frames.size).toBe(0);
    bg.view.container.dispatchEvent(new Event(type, { bubbles: true }));
    expect(bg.frames.size).toBe(1);
    bg.advance(4000);
    bg.view.container.dispatchEvent(new Event(type, { bubbles: true }));
    bg.advance(1100);
    expect(bg.frames.size).toBe(1);
  }
  bg.view.unmount();
  bg.move();
  bg.hide(false);
  bg.reduce(false);
  expect(bg.frames.size).toBe(0);
});

test("скрытый документ не рисуется, возвращение сохраняет положение", () => {
  const bg = mount();
  bg.advance(500);
  const x = bg.x();
  bg.hide(true);
  const count = bg.paints();
  bg.move();
  bg.advance(10000);
  expect(bg.frames.size).toBe(0);
  expect(bg.paints()).toBe(count);
  bg.hide(false);
  bg.advance(10);
  expect(bg.x()).toBe(x);
  expect(bg.frames.size).toBe(1);
});

test("системное и локальное ограничение движения сохраняют звёзды и отключают отклик на ввод", () => {
  const bg = mount();
  bg.advance(500);
  const x = bg.x();
  bg.reduce(true);
  const count = bg.paints();
  bg.move();
  bg.advance(1000);
  expect(bg.frames.size).toBe(0);
  expect(bg.paints()).toBe(count);
  bg.view.rerender(<ConstellationBackground density="few" still />);
  bg.reduce(false);
  bg.move();
  expect(bg.frames.size).toBe(0);
  expect(bg.x()).toBe(x);
  bg.view.rerender(<ConstellationBackground density="few" />);
  bg.advance(10);
  expect(bg.x()).toBe(x);
  expect(bg.frames.size).toBe(1);
});

test("нулевой размер останавливает цикл без потери координат", () => {
  const bg = mount();
  bg.advance(500);
  const x = bg.x();
  bg.width(0);
  bg.move();
  expect(bg.frames.size).toBe(0);
  bg.width(400);
  bg.advance(10);
  expect(bg.x()).toBeCloseTo(x / 2);
  expect(bg.frames.size).toBe(1);
});

test("одинаковый размер не будит фон, смена темы обновляет один кадр только в видимом окне", async () => {
  const bg = mount();
  bg.advance(5100);
  const count = bg.paints();
  bg.width(800);
  expect(bg.frames.size).toBe(0);
  const root = document.documentElement;
  const previous = root.dataset.theme;
  try {
    root.dataset.theme = "light";
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(bg.paints()).toBe(count + 1);
    expect(bg.frames.size).toBe(0);
    bg.hide(true);
    root.dataset.theme = "dark";
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(bg.paints()).toBe(count + 1);
  } finally {
    if (previous === undefined) delete root.dataset.theme;
    else root.dataset.theme = previous;
  }
});

test("прозрачность линии зависит от расстояния, на границе связь исчезает", () => {
  const star = (x: number, y: number) => ({ x, y, vx: 0, vy: 0, r: 1 });
  const stars = [star(0, 0), star(36, 48), star(120, 0)];
  const pairs = links(stars, 500, 600);
  expect(pairs[0]).toEqual({ a: 0, b: 1, alpha: 0.5 });
  expect(pairs.some(({ a, b }) => a === 0 && b === 2)).toBe(false);
  expect(cursorLinks([star(84, 0), star(168, 0)], 500, 600, 0, 0)).toEqual([{ i: 0, alpha: 0.5 }]);
});
