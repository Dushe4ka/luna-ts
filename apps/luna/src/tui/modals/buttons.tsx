/**
 * Строка кнопок решения (модалки подтверждения и «Да/Нет»; `.decision-row` в
 * `PY/luna/tui/luna.tcss`): компактные кнопки высотой в строку на токенах темы.
 *
 * - покой: фон `panel`, текст `text`;
 * - фокус: фон `primary`, текст `on_primary`, жирный (видимый фокус);
 * - акцент (`ok`/`err`/`warn`) — полоса слева этого цвета в любом состоянии; у нейтральной
 *   кнопки полоса цвета её фона, чтобы подписи стояли ровно;
 * - вокруг подписи по две колонки (Textual `padding: 0 1` + `line-pad: 1`), между кнопками —
 *   одна.
 */
import type { KeyEvent } from "@opentui/core";
import type { ReactNode } from "react";
import { STRIPE_CHARS } from "../blocks.tsx";
import { useTheme } from "../theme.ts";

/** Кнопка строки решения. */
export interface DecisionButton {
  id: string;
  label: string;
  accent?: "ok" | "err" | "warn";
}

/** Индекс после сдвига на `delta` по кругу из `n` кнопок. */
export function cycle(index: number, delta: number, n: number): number {
  return (((index + delta) % n) + n) % n;
}

/**
 * Навигация по строке кнопок: Tab/→ — следующая, Shift+Tab/← — предыдущая (по кругу),
 * Enter/пробел — нажать. Возвращает `true`, если клавиша обработана (и помечена
 * `preventDefault`).
 */
export function handleButtonKey(
  key: KeyEvent,
  state: { focus: number; count: number },
  actions: { move(index: number): void; press(index: number): void },
): boolean {
  if (key.ctrl || key.meta) return false;
  let next: number | null = null;
  if (key.name === "tab") next = cycle(state.focus, key.shift ? -1 : 1, state.count);
  else if (key.name === "right") next = cycle(state.focus, 1, state.count);
  else if (key.name === "left") next = cycle(state.focus, -1, state.count);
  if (next !== null) {
    key.preventDefault();
    actions.move(next);
    return true;
  }
  if (key.name === "return" || key.name === "kpenter" || key.name === "space") {
    key.preventDefault();
    actions.press(state.focus);
    return true;
  }
  return false;
}

/** Строка кнопок; `focus` — индекс кнопки с фокусом, клик мышью нажимает кнопку. */
export function DecisionRow(props: {
  buttons: readonly DecisionButton[];
  focus: number;
  onPress(index: number): void;
}): ReactNode {
  const { color } = useTheme();
  const last = props.buttons.length - 1;
  return (
    <box flexDirection="row" flexShrink={0} marginTop={1} height={1}>
      {props.buttons.map((button, i) => {
        const focused = i === props.focus;
        const bg = focused ? color.primary : color.panel;
        const bar = button.accent !== undefined ? color[button.accent] : bg;
        return (
          // biome-ignore lint/a11y/noStaticElementInteractions: терминальный `box`, не DOM — a11y-ролей нет
          <box
            key={button.id}
            id={button.id}
            border={["left"]}
            customBorderChars={STRIPE_CHARS}
            borderColor={bar}
            backgroundColor={bg}
            paddingLeft={2}
            paddingRight={2}
            marginRight={i === last ? 0 : 1}
            height={1}
            flexShrink={0}
            onMouseDown={() => props.onPress(i)}
          >
            <text fg={focused ? color.on_primary : color.text} wrapMode="none">
              {focused ? <strong>{button.label}</strong> : button.label}
            </text>
          </box>
        );
      })}
    </box>
  );
}
