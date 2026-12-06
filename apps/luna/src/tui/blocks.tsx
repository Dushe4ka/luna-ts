/**
 * Блоки «фон + полоса слева» (Textual `border-left: outer $цвет` в `PY/luna/tui/luna.tcss`):
 * сообщение пользователя, строка инструмента, модалка подтверждения, текущая сессия.
 *
 * Полоса — рамка OpenTUI только слева с символом `▌`: левая половина ячейки окрашена цветом
 * полосы, правая — фоном блока, как у Textual `outer`. Рамки сверху и снизу нет.
 */
import type { BorderCharacters } from "@opentui/core";
import type { ReactNode } from "react";
import type { ThemeToken } from "../ui/themes/index.ts";
import { useTheme } from "./theme.ts";

/** Символы рамки: используется только `vertical` (рисуется лишь левая сторона). */
export const STRIPE_CHARS: BorderCharacters = {
  topLeft: "▌",
  topRight: " ",
  bottomLeft: "▌",
  bottomRight: " ",
  horizontal: " ",
  vertical: "▌",
  topT: " ",
  bottomT: " ",
  leftT: "▌",
  rightT: " ",
  cross: " ",
};

/**
 * Блок с фоном `background` (по умолчанию `panel`) и полосой цвета `stripe` слева. Отступы
 * внутри — `paddingX`/`paddingY` (по умолчанию `0 1`, как `padding: 0 1` в `luna.tcss`).
 */
export function StripeBlock(props: {
  stripe: ThemeToken;
  background?: ThemeToken;
  paddingX?: number;
  paddingY?: number;
  children: ReactNode;
}): ReactNode {
  const { color } = useTheme();
  return (
    <box
      border={["left"]}
      customBorderChars={STRIPE_CHARS}
      borderColor={color[props.stripe]}
      backgroundColor={color[props.background ?? "panel"]}
      flexDirection="column"
      flexShrink={0}
      paddingLeft={props.paddingX ?? 1}
      paddingRight={props.paddingX ?? 1}
      paddingTop={props.paddingY ?? 0}
      paddingBottom={props.paddingY ?? 0}
    >
      {props.children}
    </box>
  );
}
