/**
 * Строка статуса под полем ввода (перенос `PY/luna/tui/status_bar.py`): модель, провайдер,
 * расход, `@file`, режим плана, закреплённые файлы, глубина `/undo`. Вид — `#status-bar` в
 * `PY/luna/tui/luna.tcss`: одна строка, фон `panel`, текст `muted`, отступ `0 1`.
 */
import { pyFixed } from "@luna/core";
import type { ReactNode } from "react";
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

/**
 * Текст строки статуса (Python `format_status_line`), части через ` · `.
 *
 * До первого хода `usageSummary` пуст — тогда показывается голая стоимость `$0.00`; после —
 * строка расхода сервера вместо неё. Без модели сессия работает на модели провайдера по
 * умолчанию — это и пишется.
 */
export function formatStatusLine(s: StatusLineState): string {
  const parts: string[] = [];
  if (s.model) {
    parts.push(s.provider ? `${s.model} (${s.provider})` : s.model);
  } else if (s.provider) {
    parts.push(`${s.provider} (модель по умолчанию)`);
  }
  parts.push(s.usageSummary ? s.usageSummary : `$${pyFixed(s.costUsd, 2)}`);
  if (s.contextFile) parts.push(`@${s.contextFile}`);
  parts.push(`plan: ${s.planMode ? "on" : "off"}`);
  if (s.pinned > 0) parts.push(`pinned: ${s.pinned}`);
  if (s.undoDepth > 0) parts.push(`undo: ${s.undoDepth}`);
  return parts.join(" · ");
}

/** Строка статуса: одна строка без переноса, лишнее обрезается справа. */
export function StatusBar(props: StatusLineState): ReactNode {
  const { color } = useTheme();
  return (
    <box
      height={1}
      flexShrink={0}
      backgroundColor={color.panel}
      paddingLeft={1}
      paddingRight={1}
      overflow="hidden"
    >
      <text fg={color.muted} wrapMode="none">
        {literal(formatStatusLine(props))}
      </text>
    </box>
  );
}
