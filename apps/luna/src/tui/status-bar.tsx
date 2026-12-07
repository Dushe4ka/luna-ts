/**
 * Строка статуса под полем ввода (перенос `PY/luna/tui/status_bar.py`): модель, провайдер,
 * расход, `@file`, режим плана, закреплённые файлы, глубина `/undo`. Вид — `#status-bar` в
 * `PY/luna/tui/luna.tcss`: одна строка, фон `panel`, текст `muted`, отступ `0 1`.
 */
import { pyFixed } from "@luna/core";
import type { BoxRenderable } from "@opentui/core";
import { memo, type ReactNode, useState } from "react";
import { usePanelProbe } from "./probe.ts";
import { literal } from "./text.ts";
import { useTheme } from "./theme.ts";

/** Состояние строки статуса. */
export interface StatusLineState {
  model: string;
  provider: string;
  costUsd: number;
  /** Строка расхода сервера (`ctx ~X/Y · turn … · $Z`); пустая — показывается `costUsd`. */
  usageSummary: string;
  contextFile: string | null;
  planMode: boolean;
  undoDepth: number;
  pinned: number;
}

/** Часть строки статуса. */
interface StatusPart {
  text: string;
  /** Очередь вытеснения на узком экране (меньше — раньше); `null` — не вытесняется. */
  drop: number | null;
  /** Чем заменить часть перед вытеснением (подробный расход → голая стоимость). */
  short?: string;
}

/** Разделитель частей строки статуса. */
const SEP = " · ";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const cells = (text: string): number => Bun.stringWidth(text);

/** Части строки статуса в порядке показа (Python `format_status_line`). */
function statusParts(s: StatusLineState): StatusPart[] {
  const parts: StatusPart[] = [];
  if (s.model) {
    parts.push({ text: s.provider ? `${s.model} (${s.provider})` : s.model, drop: null });
  } else if (s.provider) {
    parts.push({ text: `${s.provider} (модель по умолчанию)`, drop: null });
  }
  const cost = `$${pyFixed(s.costUsd, 2)}`;
  parts.push(
    s.usageSummary ? { text: s.usageSummary, drop: 3, short: cost } : { text: cost, drop: 3 },
  );
  if (s.contextFile) parts.push({ text: `@${s.contextFile}`, drop: 2 });
  parts.push({ text: `plan: ${s.planMode ? "on" : "off"}`, drop: null });
  if (s.pinned > 0) parts.push({ text: `pinned: ${s.pinned}`, drop: 0 });
  if (s.undoDepth > 0) parts.push({ text: `undo: ${s.undoDepth}`, drop: 1 });
  return parts;
}

const joined = (parts: readonly StatusPart[]): string => parts.map((p) => p.text).join(SEP);

/**
 * Текст строки статуса (Python `format_status_line`), части через ` · `.
 *
 * До первого хода `usageSummary` пуст — тогда показывается голая стоимость `$0.00`; после —
 * строка расхода сервера вместо неё. Без модели сессия работает на модели провайдера по
 * умолчанию — это и пишется.
 */
export function formatStatusLine(s: StatusLineState): string {
  return joined(statusParts(s));
}

/** Обрезать до `columns` ячеек с `…` в конце (по графемам). */
function ellipsize(text: string, columns: number): string {
  if (cells(text) <= columns) return text;
  if (columns <= 0) return "";
  let out = "";
  for (const { segment } of graphemes.segment(text)) {
    if (cells(out + segment) > columns - 1) break;
    out += segment;
  }
  return `${out.trimEnd()}…`;
}

/**
 * Строка статуса не шире `columns` ячеек. Части не режутся посреди слова: на узком экране они
 * уходят целиком, сначала наименее важные — `pinned`, `undo`, `@file`, затем подробный расход
 * (сперва сжимается до голой стоимости, потом уходит). Модель и план остаются; если не влезают
 * и они — название модели сокращается с `…`.
 */
export function fitStatusLine(s: StatusLineState, columns: number): string {
  const parts = statusParts(s);
  const queue = parts.filter((p) => p.drop !== null).sort((a, b) => (a.drop ?? 0) - (b.drop ?? 0));
  for (const part of queue) {
    if (cells(joined(parts)) <= columns) return joined(parts);
    if (part.short !== undefined) {
      part.text = part.short;
      if (cells(joined(parts)) <= columns) return joined(parts);
    }
    parts.splice(parts.indexOf(part), 1);
  }
  if (cells(joined(parts)) <= columns) return joined(parts);
  const [model, plan] = parts;
  if (model === undefined || plan === undefined) return ellipsize(joined(parts), columns);
  // модель сокращается, план виден целиком; совсем узко — только модель с `…`
  const room = columns - cells(SEP + plan.text);
  if (room >= 2) return `${ellipsize(model.text, room)}${SEP}${plan.text}`;
  return ellipsize(model.text, columns);
}

/**
 * Строка статуса в одну строку. Ширина берётся из раскладки (`onSizeChange`), текст
 * подгоняется под неё {@link fitStatusLine}; до замера — полный текст.
 */
export const StatusBar = memo(function StatusBar(props: StatusLineState): ReactNode {
  usePanelProbe("status");
  const { color } = useTheme();
  const [columns, setColumns] = useState<number | null>(null);
  return (
    <box
      height={1}
      flexShrink={0}
      backgroundColor={color.panel}
      paddingLeft={1}
      paddingRight={1}
      overflow="hidden"
      onSizeChange={function (this: BoxRenderable) {
        // внутренняя ширина — без отступов `0 1`
        const inner = Math.max(0, this.width - 2);
        setColumns((prev) => (prev === inner ? prev : inner));
      }}
    >
      <text fg={color.muted} wrapMode="none">
        {literal(columns === null ? formatStatusLine(props) : fitStatusLine(props, columns))}
      </text>
    </box>
  );
});
