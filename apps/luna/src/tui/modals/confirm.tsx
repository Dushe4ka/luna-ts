/**
 * Вопрос «да/нет» (перенос `PY/luna/tui/pickers.py` `ConfirmModal`; вид — `ConfirmModal` в
 * `PY/luna/tui/luna.tcss`). По умолчанию фокус на «Нет», чтобы случайный Enter не подтвердил;
 * Esc — «нет». Вопрос — литерал.
 */
import type { KeyEvent } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/react";
import { type ReactNode, useState } from "react";
import { STRIPE_CHARS } from "../blocks.tsx";
import { literal } from "../text.ts";
import { useTheme } from "../theme.ts";
import { type DecisionButton, DecisionRow, handleButtonKey } from "./buttons.tsx";
import { useModalKeys } from "./layer.tsx";

const BUTTONS: readonly DecisionButton[] = [
  { id: "confirm-yes", label: "Да", accent: "warn" },
  { id: "confirm-no", label: "Нет" },
];

/** Модалка «Да/Нет»; `onAnswer(true)` — «Да». */
export function ConfirmModal(props: { question: string; onAnswer(yes: boolean): void }): ReactNode {
  const { color } = useTheme();
  const { width, height } = useTerminalDimensions();
  const compact = height < 18;
  const [focus, setFocus] = useState(1);
  const press = (index: number): void => props.onAnswer(BUTTONS[index]?.id === "confirm-yes");

  useModalKeys((key: KeyEvent) => {
    if (key.name === "escape") {
      key.preventDefault();
      props.onAnswer(false);
      return;
    }
    if (!handleButtonKey(key, { focus, count: BUTTONS.length }, { move: setFocus, press })) {
      key.preventDefault();
    }
  });

  return (
    <box
      id="confirm-modal"
      border={["left"]}
      customBorderChars={STRIPE_CHARS}
      borderColor={color.primary}
      backgroundColor={color.panel}
      flexDirection="column"
      paddingLeft={2}
      paddingRight={2}
      paddingY={compact ? 0 : 1}
      maxWidth={width < 80 || compact ? "94%" : "60%"}
      minWidth={Math.min(40, width - 2)}
      maxHeight={compact ? "100%" : "70%"}
    >
      <box paddingBottom={1} flexShrink={0}>
        <text fg={color.text}>
          <strong>{literal(props.question)}</strong>
        </text>
      </box>
      <DecisionRow buttons={BUTTONS} focus={focus} onPress={press} />
    </box>
  );
}
