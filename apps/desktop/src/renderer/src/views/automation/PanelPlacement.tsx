/** @jsxImportSource react */
import { type RefObject, useLayoutEffect, useState } from "react";
import { Glyph } from "./Glyph.tsx";

const preference = "luna.automation.inspector";
export function usePanelPreference() {
  const [docked, setDocked] = useState(() => {
    try {
      return localStorage.getItem(preference) === "side";
    } catch {
      return false;
    }
  });
  function place(side: boolean) {
    setDocked(side);
    try {
      localStorage.setItem(preference, side ? "side" : "near");
    } catch {
      // Настройка продолжает работать в окне с отключённым хранилищем.
    }
  }
  return [docked, place] as const;
}

export function PanelPlacement({
  docked,
  select,
}: {
  docked: boolean;
  select: (side: boolean) => void;
}) {
  return (
    <fieldset
      aria-label="Где открывать настройки шага"
      className="ae-control ae-switch ae-placement"
    >
      {([false, true] as const).map((side) => (
        <button
          type="button"
          key={String(side)}
          aria-label={side ? "Настройки справа" : "Настройки у блока"}
          title={side ? "Настройки справа" : "Настройки у блока"}
          aria-pressed={docked === side}
          onClick={() => select(side)}
        >
          <Glyph name={side ? "dock" : "near"} size={16} />
          {side ? "Справа" : "У блока"}
        </button>
      ))}
    </fieldset>
  );
}

type Box = Pick<DOMRect, "width" | "height">;
type Anchor = Pick<DOMRect, "left" | "top" | "width" | "height">;
export function placePanel(stage: Box, panel: Box, target: Anchor, preferLeft: boolean) {
  const pad = 12;
  // Оставляем место для подписи и кнопок над блоком.
  const gap = target.width > 44 ? Math.max(24, target.width * 0.48) : 20;
  const x = target.left + target.width + gap;
  const before = target.left - gap - panel.width;
  const y = target.top + target.height / 2;
  const left = before >= pad && (preferLeft || x + panel.width > stage.width - pad);
  const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
  const top = clamp(y - panel.height * 0.48, 72, stage.height - panel.height - pad);
  return {
    top,
    left: clamp(left ? before : x, pad, stage.width - panel.width - pad),
    side: left ? "left" : "right",
    origin: clamp(y - top, 16, panel.height - 16),
  };
}

// Положение панели не участвует в компоновке холста. Движение, прокрутка
// и масштаб меняют только её координаты без рендера React на каждом пикселе.
export function usePanelAnchor(
  work: RefObject<HTMLDivElement | null>,
  anchor: "step" | "link" | null,
  selected: string,
  preferLeft: boolean,
  panelKey: unknown,
  enabled: boolean,
) {
  useLayoutEffect(() => {
    const host = work.current;
    if (!host || !anchor || !enabled || !panelKey) return;
    const panel = host.querySelector<HTMLElement>(":scope > .ae-inspector, :scope > .ae-catalog");
    const canvas = host.querySelector<HTMLElement>(".ae-canvas");
    if (!panel || !canvas) return;
    const node = Array.from(canvas.querySelectorAll<HTMLElement>(".ae-node")).find(
      (el) => el.dataset.nodeId === selected,
    );
    const target =
      anchor === "link"
        ? (canvas.querySelector<HTMLElement>('.ae-link[aria-expanded="true"]') ?? node)
        : node;
    if (!target) return;
    const box = panel;
    const area = host;
    const element = target;
    let raf = 0;
    function sync() {
      raf = 0;
      const rect = area.getBoundingClientRect();
      const point = element.getBoundingClientRect();
      if (!rect.width || !rect.height || !point.width) return;
      const position = placePanel(
        rect,
        { width: box.offsetWidth, height: box.offsetHeight },
        {
          left: point.left - rect.left,
          top: point.top - rect.top,
          width: point.width,
          height: point.height,
        },
        preferLeft,
      );
      box.style.setProperty("--panel-left", `${position.left}px`);
      box.style.setProperty("--panel-top", `${position.top}px`);
      box.style.setProperty("--panel-origin", `${position.origin}px`);
      box.dataset.anchor = position.side;
    }
    function schedule() {
      if (!raf) raf = requestAnimationFrame(sync);
    }
    sync();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    observer?.observe(box);
    observer?.observe(area);
    observer?.observe(element);
    // Координаты узла задаются его контейнеру и могут измениться без
    // изменения размеров и без transitionend (сокращённая анимация).
    const cell = element.closest(".ae-cell") ?? element;
    const movement =
      typeof MutationObserver !== "undefined" ? new MutationObserver(schedule) : null;
    movement?.observe(cell, { attributes: true, attributeFilter: ["style"] });
    canvas.addEventListener("scroll", schedule, true);
    canvas.addEventListener("ae-viewport", schedule);
    canvas.addEventListener("transitionend", schedule);
    return () => {
      movement?.disconnect();
      observer?.disconnect();
      if (raf) cancelAnimationFrame(raf);
      canvas.removeEventListener("scroll", schedule, true);
      canvas.removeEventListener("ae-viewport", schedule);
      canvas.removeEventListener("transitionend", schedule);
    };
  }, [work, anchor, selected, preferLeft, panelKey, enabled]);
}
