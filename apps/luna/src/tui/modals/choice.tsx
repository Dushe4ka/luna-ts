/**
 * Выбор из списка и выбор темы (перенос `PY/luna/tui/pickers.py`: `ChoiceModal`, `ThemeModal`;
 * вид — `ChoiceModal` в `PY/luna/tui/luna.tcss`).
 *
 * - ↑↓ — по вариантам (заголовки групп пропускаются), Enter — выбрать, Esc — `null`;
 * - вариант со значением `GROUP_HEADER` — заголовок группы: виден, но не выделяется;
 * - длинный список (от `FILTER_FROM` вариантов) получает фильтр сверху: ввод сужает список
 *   (заголовок остаётся, пока в его группе есть совпадение);
 * - при открытии выделено текущее значение (`current`), иначе первый вариант.
 *
 * Тексты — литералы (`literal`), подсказки — дословно Python.
 */
import type { KeyEvent, ScrollBoxRenderable } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { FILTER_FROM, GROUP_HEADER } from "../../commands/base.ts";
import { AUTO, AUTO_TITLE, loadThemes, type ThemeSpec } from "../../ui/themes/index.ts";
import { STRIPE_CHARS } from "../blocks.tsx";
import { QuietScrollbox } from "../scroll.tsx";
import { literal } from "../text.ts";
import { useTheme } from "../theme.ts";
import { useModalKeys } from "./layer.tsx";

/** Подсказки клавиш — дословно Python. */
export const CHOICE_HINT = "↑↓ выбрать · Enter подтвердить · Esc отмена";
export const FILTER_HINT = "печатайте для фильтра · ↑↓ выбрать · Enter подтвердить · Esc отмена";
export const THEME_HINT = "↑↓ просмотр · Enter сохранить · Esc — оставить";
export const NOTHING_FOUND = "ничего не найдено";

/** Вариант выбора. */
export interface ChoiceItem {
  value: string;
  label: string;
}

/** Строка списка: заголовок группы (`header`) или вариант. */
interface Row {
  value: string;
  label: string;
  header: boolean;
}

/** Строки, подходящие под `needle` (без учёта регистра); заголовок — только при совпадениях. */
function rowsFor(items: readonly ChoiceItem[], needle: string): Row[] {
  const lower = needle.trim().toLowerCase();
  const rows: Row[] = [];
  let header: string | null = null;
  for (const { value, label } of items) {
    if (value === GROUP_HEADER) {
      header = label;
      continue;
    }
    if (lower && !label.toLowerCase().includes(lower) && !value.toLowerCase().includes(lower)) {
      continue;
    }
    if (header !== null) {
      rows.push({ value: GROUP_HEADER, label: header, header: true });
      header = null;
    }
    rows.push({ value, label, header: false });
  }
  return rows;
}

/** Индекс строки со значением `value`, иначе первой выбираемой; `null` — выбирать нечего. */
function indexOf(rows: readonly Row[], value: string | undefined): number | null {
  let first: number | null = null;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i]?.header) continue;
    if (first === null) first = i;
    if (value !== undefined && rows[i]?.value === value) return i;
  }
  return first;
}

/** Ближайшая выбираемая строка от `from` в направлении `step`; на краю — `from`. */
function step(rows: readonly Row[], from: number, delta: 1 | -1): number {
  for (let i = from + delta; i >= 0 && i < rows.length; i += delta) {
    if (!rows[i]?.header) return i;
  }
  return from;
}

/** Id строки списка (для прокрутки к выделенной). */
const rowId = (i: number): string => `picker-row-${i}`;

/** Выбор одного варианта из списка; `onPick(null)` — отмена (Esc). */
export function ChoiceModal(props: {
  title: string;
  items: readonly ChoiceItem[];
  current?: string;
  /** Показать фильтр; по умолчанию — для списка от `FILTER_FROM` вариантов. */
  filter?: boolean;
  /** Подсказка клавиш вместо стандартной (без фильтра). */
  hint?: string;
  onPick(value: string | null): void;
  onHighlight?(value: string): void;
}): ReactNode {
  const { color } = useTheme();
  const { height } = useTerminalDimensions();
  const pickable = props.items.filter((i) => i.value !== GROUP_HEADER).length;
  const filterable = props.filter ?? pickable >= FILTER_FROM;
  const [needle, setNeedle] = useState("");
  const rows = useMemo(() => rowsFor(props.items, needle), [props.items, needle]);
  const [index, setIndex] = useState<number | null>(() => indexOf(rows, props.current));
  const scroll = useRef<ScrollBoxRenderable>(null);

  /** Выделить строку `next`; о смене выделенного значения сообщить `onHighlight`. */
  const highlight = (next: number | null, from: readonly Row[]): void => {
    const before = index === null ? undefined : rows[index]?.value;
    setIndex(next);
    const value = next === null ? undefined : from[next]?.value;
    if (value !== undefined && value !== before) props.onHighlight?.(value);
  };

  const onFilter = (text: string): void => {
    setNeedle(text);
    const next = rowsFor(props.items, text);
    highlight(indexOf(next, undefined), next);
  };

  useModalKeys((key: KeyEvent) => {
    if (key.ctrl || key.meta) return;
    switch (key.name) {
      case "escape":
        key.preventDefault();
        props.onPick(null);
        return;
      case "up":
      case "down":
        key.preventDefault();
        if (index !== null) highlight(step(rows, index, key.name === "up" ? -1 : 1), rows);
        return;
      case "return":
      case "kpenter": {
        key.preventDefault();
        const row = index === null ? undefined : rows[index];
        if (row !== undefined && !row.header) props.onPick(row.value);
        return;
      }
      default:
        // без фильтра печатать некуда
        if (!filterable) key.preventDefault();
    }
  });

  useEffect(() => {
    if (index !== null) scroll.current?.scrollChildIntoView(rowId(index));
  });

  // список ограничен 40% высоты экрана; с фильтром — постоянной высоты (окно не прыгает)
  const cap = Math.max(1, Math.floor(height * 0.4));
  const lines = rows.reduce((n, row, i) => n + 1 + (row.header && i > 0 ? 1 : 0), 0);
  const listHeight = filterable ? cap : Math.max(1, Math.min(lines, cap));

  return (
    <box
      id="choice-modal"
      border={["left"]}
      customBorderChars={STRIPE_CHARS}
      borderColor={color.primary}
      backgroundColor={color.panel}
      flexDirection="column"
      paddingLeft={2}
      paddingRight={2}
      paddingTop={1}
      paddingBottom={1}
      width="60%"
      maxHeight="90%"
    >
      <box paddingBottom={1} flexShrink={0}>
        <text fg={color.text}>
          <strong>{literal(props.title)}</strong>
        </text>
      </box>
      {filterable ? (
        <box
          border
          borderStyle="rounded"
          borderColor={color.primary}
          paddingLeft={2}
          paddingRight={2}
          marginBottom={1}
          flexShrink={0}
        >
          <input
            focused
            placeholder="фильтр…"
            placeholderColor={color.muted}
            textColor={color.text}
            focusedTextColor={color.text}
            backgroundColor={color.panel}
            focusedBackgroundColor={color.panel}
            cursorColor={color.text}
            onInput={onFilter}
          />
        </box>
      ) : null}
      {rows.length > 0 ? (
        <QuietScrollbox
          scrollRef={scroll}
          frame={{ height: listHeight }}
          background="panel"
          scrollY
        >
          {rows.map((row, i) => {
            const lit = i === index;
            return (
              <box
                key={`${row.header ? "h" : "v"}:${row.value}:${row.label}`}
                id={rowId(i)}
                height={1}
                overflow="hidden"
                flexShrink={0}
                marginTop={row.header && i > 0 ? 1 : 0}
                {...(lit ? { backgroundColor: color.primary } : {})}
              >
                <text
                  fg={row.header ? color.muted : lit ? color.on_primary : color.text}
                  wrapMode="none"
                >
                  {row.header || lit ? <strong>{literal(row.label)}</strong> : literal(row.label)}
                </text>
              </box>
            );
          })}
        </QuietScrollbox>
      ) : (
        <box paddingTop={1} flexShrink={0}>
          <text fg={color.muted}>{NOTHING_FOUND}</text>
        </box>
      )}
      <box paddingTop={1} flexShrink={0}>
        <text fg={color.muted}>{filterable ? FILTER_HINT : (props.hint ?? CHOICE_HINT)}</text>
      </box>
    </box>
  );
}

/**
 * Выбор темы (Python `ThemeModal`): первая строка — «Авто (по фону терминала) — сейчас: …»,
 * затем темы. Выделение — живой просмотр (`onPreview`), Enter — `onPick(id)`, Esc возвращает
 * прежнюю тему (`onPreview(current)`) и отвечает `onPick(null)`.
 */
export function ThemeModal(props: {
  current: string;
  onPreview(id: string): void;
  onPick(id: string | null): void;
  /** Доступные темы; по умолчанию — встроенные и пользовательские (`loadThemes`). */
  themes?: readonly ThemeSpec[];
  /** Тёмный ли фон терминала (во что разрешается «Авто»); по умолчанию — по текущей теме. */
  darkTerminal?: boolean;
}): ReactNode {
  const theme = useTheme();
  // список и «сейчас: …» фиксируются при открытии: просмотр меняет тему, но не варианты
  const [items] = useState<ChoiceItem[]>(() => {
    const themes = props.themes ?? loadThemes(process.env).themes;
    const dark = props.darkTerminal ?? theme.spec.dark;
    const autoId = dark ? "moonlight" : "daymoon";
    const auto = themes.find((t) => t.id === autoId)?.title ?? autoId;
    return [
      { value: AUTO, label: `${AUTO_TITLE} — сейчас: ${auto}` },
      ...themes.map((t) => ({ value: t.id, label: t.title })),
    ];
  });
  return (
    <ChoiceModal
      title="Тема оформления"
      items={items}
      current={props.current}
      hint={THEME_HINT}
      onHighlight={props.onPreview}
      onPick={(id) => {
        if (id === null) props.onPreview(props.current);
        props.onPick(id);
      }}
    />
  );
}
