/**
 * Вызов инструмента строкой в ленте (перенос `PY/luna/tui/tool_row.py`).
 *
 * Пока работает — пульсирующий глиф с подписью `имя  «превью»`. После завершения — строка
 * `✓`/`✗` (статус и меткой, и цветом темы) + строка `  └ detail · 1.2s`. Полоса слева —
 * `muted`/`ok`/`err`. Длительность есть только у живых вызовов: у истории её нет (не хранится).
 */

import type { Item } from "@luna/react";
import { TextAttributes } from "@opentui/core";
import type { ReactNode } from "react";
import { StripeBlock } from "./blocks.tsx";
import { PulseGlyph } from "./pulse.tsx";
import { literal } from "./text.ts";
import { useTheme } from "./theme.ts";

/** Элемент ленты «инструмент». */
export type ToolItem = Extract<Item, { kind: "tool" }>;

/** Цвет полосы по статусу (`ToolRow.-running/-ok/-err` в `luna.tcss`). */
const STRIPE = { running: "muted", ok: "ok", failed: "err" } as const;

/** Длительность как у Python `f"{секунды:.1f}s"`. */
export function formatDuration(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
}

/**
 * Строка инструмента. `startedAt`/`finishedAt` (мс, одни часы) — моменты, когда лента увидела
 * вызов бегущим и завершённым; длительность показывается, только если известны оба.
 */
export function ToolRow(props: {
  item: ToolItem;
  startedAt?: number;
  finishedAt?: number;
}): ReactNode {
  const { item } = props;
  const { color } = useTheme();
  const name = literal(item.name);
  const preview = literal(item.preview);
  let body: ReactNode;
  if (item.status === "running") {
    body = <PulseGlyph label={preview ? `${name}  «${preview}»` : name} />;
  } else {
    const ok = item.status === "ok";
    const duration =
      props.startedAt !== undefined && props.finishedAt !== undefined
        ? formatDuration(props.finishedAt - props.startedAt)
        : "";
    const tail = [literal(item.detail), duration].filter((part) => part !== "").join(" · ");
    body = (
      <>
        <text fg={color.text}>
          <span fg={ok ? color.ok : color.err}>{ok ? "✓" : "✗"}</span>{" "}
          <span attributes={TextAttributes.BOLD}>{name}</span>
          {preview ? <span fg={color.muted}>{`  «${preview}»`}</span> : null}
        </text>
        {tail ? <text fg={color.muted}>{`  └ ${tail}`}</text> : null}
      </>
    );
  }
  return (
    <box flexShrink={0} flexDirection="column" marginLeft={3} marginRight={1} marginBottom={1}>
      <StripeBlock stripe={STRIPE[item.status]}>{body}</StripeBlock>
    </box>
  );
}
