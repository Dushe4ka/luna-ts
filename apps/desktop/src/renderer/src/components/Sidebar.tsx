/** @jsxImportSource react */
import { type PointerEvent, type ReactNode, useEffect, useRef } from "react";
import type { Side, useSidebars } from "../state/sidebars.ts";

interface Props {
  panel: ReturnType<typeof useSidebars>[Side];
  children: ReactNode;
  preview: boolean;
  onPreview: (visible: boolean) => void;
  drawer?: boolean;
  disabled?: boolean;
}

export function Sidebar({
  panel,
  children,
  preview,
  onPreview,
  drawer = false,
  disabled = false,
}: Props) {
  const { side, width, limit, dragging, onResize, onCancel } = panel;
  const left = side === "left";
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const offset = useRef<number | null>(null);
  const moved = useRef(false);
  const stop = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
  const distance = (e: PointerEvent) => (left ? e.clientX : window.innerWidth - e.clientX);
  const visible = !!width || preview || drawer;
  return (
    <div
      className="sidebar"
      data-side={side}
      data-preview={preview}
      data-drawer={drawer}
      data-dragging={dragging}
      onPointerEnter={(e) => {
        stop();
        if (!visible && !disabled && e.pointerType === "mouse" && !e.buttons)
          timer.current = setTimeout(() => onPreview(true), 150);
      }}
      onPointerLeave={(e) => {
        stop();
        if (!preview || e.pointerType !== "mouse") return;
        const root = e.currentTarget;
        timer.current = setTimeout(() => {
          if (
            !root.querySelector("textarea:focus, input:focus, [aria-expanded=true].task-more") &&
            !document.querySelector('[aria-modal="true"]')
          )
            onPreview(false);
        }, 260);
      }}
    >
      <div className="sidebar-content" hidden={!visible}>
        {children}
      </div>
      {!visible && !dragging && !disabled && <div className="sidebar-edge" aria-hidden="true" />}
      {!drawer && !preview && (width > 0 || dragging) && (
        <hr
          aria-orientation="vertical"
          aria-label={left ? "Ширина панели задач" : "Ширина панели «О задаче»"}
          aria-valuemin={0}
          aria-valuemax={limit}
          aria-valuenow={width}
          tabIndex={0}
          title="Потяните для изменения ширины. Двойной щелчок скрывает панель"
          className="sidebar-grip"
          onDoubleClick={panel.close}
          onKeyDown={(e) => {
            if (!["ArrowLeft", "ArrowRight", "Home", "End", "Enter"].includes(e.key)) return;
            e.preventDefault();
            if (e.key === "Home" || e.key === "Enter") panel.close();
            else if (e.key === "End") onResize(limit, true);
            else
              onResize(
                width + ((e.key === "ArrowRight") === left ? 1 : -1) * (e.shiftKey ? 48 : 16),
                true,
              );
          }}
          onPointerDown={(e) => {
            if (e.button !== 0 || !e.isPrimary) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            offset.current = distance(e) - width;
            moved.current = false;
          }}
          onPointerMove={(e) => {
            if (offset.current === null || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
            const next = distance(e) - offset.current;
            if (!moved.current && Math.abs(next - width) < 3) return;
            moved.current = true;
            onResize(next, false);
          }}
          onPointerUp={(e) => {
            if (offset.current !== null && moved.current)
              onResize(distance(e) - offset.current, true);
            offset.current = null;
          }}
          onLostPointerCapture={() => {
            if (offset.current !== null) onCancel();
            offset.current = null;
          }}
        />
      )}
    </div>
  );
}
