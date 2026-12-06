/**
 * Тихая полоса прокрутки (критика дизайна B3): тонкий ползунок `▐` цвета `muted` на фоне
 * контейнера вместо сплошного столбца `█` OpenTUI.
 *
 * В OpenTUI 0.9.13 символы полосы задаёт нативный слайдер, опции символа нет (`SliderOptions` —
 * только цвета). Поэтому нативная полоса остаётся (колонка под неё и мышь: клик по дорожке,
 * перетаскивание), но рисуется цветом фона — невидимой, а поверх неё отдельный узел-накладка
 * рисует ползунок сам по состоянию прокрутки (`scrollTop`, `scrollHeight`, высота окна).
 * Накладка — следующий сосед `scrollbox` с `zIndex`, поэтому рисуется после него и под
 * модалками, как обычный узел дерева.
 */
import type { OptimizedBuffer, RGBA, ScrollBoxRenderable } from "@opentui/core";
import type { ScrollBoxProps } from "@opentui/react";
import { type ReactNode, type RefObject, useRef } from "react";
import type { ThemeToken } from "../ui/themes/index.ts";
import { useTheme } from "./theme.ts";

/** Символ ползунка: правая половина ячейки — вдвое тоньше `█`. */
export const THUMB_CHAR = "▐";

/**
 * Ползунок в строках дорожки: `[начало, длина]` или `null`, если прокручивать нечего.
 * Длина пропорциональна видимой доле (не меньше 1), начало — доле прокрутки.
 */
export function thumbRange(
  track: number,
  viewport: number,
  content: number,
  top: number,
): [number, number] | null {
  if (track <= 0 || viewport <= 0 || content <= viewport) return null;
  const size = Math.max(1, Math.min(track, Math.round((track * viewport) / content)));
  const range = content - viewport;
  const ratio = Math.max(0, Math.min(1, top / range));
  return [Math.round(ratio * (track - size)), size];
}

/** Нарисовать тонкую полосу поверх нативной (невидимой) полосы `box`. */
function paintBar(buffer: OptimizedBuffer, box: ScrollBoxRenderable, thumb: RGBA, bg: RGBA): void {
  if (box.isDestroyed) return;
  const bar = box.verticalScrollBar;
  if (!bar.visible || bar.width <= 0 || bar.height <= 0) return;
  const range = thumbRange(bar.height, box.viewport.height, box.scrollHeight, box.scrollTop);
  if (range === null) return;
  const [start, size] = range;
  for (let row = 0; row < bar.height; row++) {
    const on = row >= start && row < start + size;
    buffer.drawText(on ? THUMB_CHAR : " ", bar.screenX, bar.screenY + row, thumb, bg);
  }
}

/** Размеры и место рамки вокруг `scrollbox` (всё прочее идёт самому `scrollbox`). */
export interface ScrollFrame {
  flexGrow?: number;
  flexShrink?: number;
  height?: number;
  minHeight?: number;
  maxHeight?: number;
}

/**
 * `scrollbox` с тихой полосой. `background` — фон контейнера (по нему рисуется дорожка),
 * `frame` — размеры внешней рамки; сам `scrollbox` растягивается на всю рамку.
 */
export function QuietScrollbox(
  props: Omit<ScrollBoxProps, "ref" | "verticalScrollbarOptions" | keyof ScrollFrame> & {
    background: ThemeToken;
    frame?: ScrollFrame;
    scrollRef?:
      | RefObject<ScrollBoxRenderable | null>
      | ((node: ScrollBoxRenderable | null) => void);
  },
): ReactNode {
  const { color } = useTheme();
  const { background, frame, scrollRef, children, ...rest } = props;
  const inner = useRef<ScrollBoxRenderable | null>(null);
  const bg = color[background];
  const thumb = color.muted;
  return (
    <box flexDirection="column" {...frame}>
      <scrollbox
        {...rest}
        ref={(node: ScrollBoxRenderable | null) => {
          inner.current = node;
          if (typeof scrollRef === "function") scrollRef(node);
          else if (scrollRef) scrollRef.current = node;
        }}
        flexGrow={1}
        backgroundColor={bg}
        verticalScrollbarOptions={{ trackOptions: { backgroundColor: bg, foregroundColor: bg } }}
      >
        {children}
      </scrollbox>
      <box
        position="absolute"
        top={0}
        right={0}
        width={1}
        height={1}
        zIndex={1}
        renderAfter={(buffer) => {
          const box = inner.current;
          if (box !== null) paintBar(buffer, box, thumb, bg);
        }}
      />
    </box>
  );
}
