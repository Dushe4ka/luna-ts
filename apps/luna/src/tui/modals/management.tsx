import type { ScrollBoxRenderable, TextareaRenderable } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { STRIPE_CHARS } from "../blocks.tsx";
import { QuietScrollbox } from "../scroll.tsx";
import { literal } from "../text.ts";
import { useTheme } from "../theme.ts";
import { wrapWords } from "../wrap.tsx";
import { DecisionRow, handleButtonKey } from "./buttons.tsx";
import { useModalKeys } from "./layer.tsx";

function Panel(props: { title: string; children: ReactNode }) {
  const { color } = useTheme();
  const { width } = useTerminalDimensions();
  return (
    <box
      border={["left"]}
      customBorderChars={STRIPE_CHARS}
      borderColor={color.primary}
      backgroundColor={color.panel}
      flexDirection="column"
      paddingX={2}
      paddingY={1}
      width={Math.min(84, width - 2)}
    >
      <text fg={color.text}>
        <strong>{literal(props.title)}</strong>
      </text>
      {props.children}
    </box>
  );
}

/** Обычное поле. Для секретов используется исключительно KeyModal. */
export function FieldModal(props: {
  title: string;
  initial: string;
  hint: string;
  preserveWhitespace?: boolean;
  submitDisabled?: boolean;
  onDone(value: string | null): void;
}) {
  const { color } = useTheme();
  const field = useRef<TextareaRenderable>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    field.current?.gotoBufferEnd();
  }, []);
  useModalKeys((key) => {
    if (key.name === "escape") {
      key.preventDefault();
      props.onDone(null);
    } else if ((key.name === "return" || key.name === "kpenter") && !key.shift) {
      key.preventDefault();
      if (props.submitDisabled) return;
      const value = field.current?.plainText ?? "";
      if (value.trim()) props.onDone(props.preserveWhitespace ? value : value.trim());
      else setError(true);
    }
  });
  return (
    <Panel title={props.title}>
      {props.hint ? <text fg={color.muted}>{literal(props.hint)}</text> : null}
      <box marginY={1} border borderStyle="rounded" borderColor={color.primary} paddingX={1}>
        <textarea
          ref={field}
          focused
          initialValue={literal(props.initial)}
          minHeight={1}
          maxHeight={5}
          textColor={color.text}
          focusedTextColor={color.text}
          cursorColor={color.text}
        />
      </box>
      {error ? <text fg={color.err}>Заполните поле или нажмите Esc.</text> : null}
      <text fg={color.muted}>
        {props.submitDisabled ? "Esc выйти без сохранения" : "Enter продолжить · Esc отмена"}
      </text>
    </Panel>
  );
}

/** Предпросмотр длинных путей, данных и получателей перед подтверждением по SSH. */
export function ReviewModal(props: {
  title: string;
  body: string;
  action?: string;
  onDone(yes: boolean): void;
}) {
  const { color } = useTheme();
  const { width, height } = useTerminalDimensions();
  const scroll = useRef<ScrollBoxRenderable>(null);
  const [focus, setFocus] = useState(props.action ? 1 : 0);
  const buttons = props.action
    ? [
        { id: "apply", label: props.action },
        { id: "cancel", label: "Отмена" },
      ]
    : [{ id: "close", label: "Закрыть" }];
  const press = (index: number) => props.onDone(index === 0);
  const body = wrapWords(literal(props.body), Math.max(1, Math.min(84, width - 2) - 6));
  const rows = Math.max(1, Math.min(height - 10, body.split("\n").length));
  useModalKeys((key) => {
    key.preventDefault();
    if (key.name === "escape") return props.onDone(false);
    if (key.name === "up" || key.name === "down")
      scroll.current?.scrollBy(key.name === "up" ? -1 : 1);
    else if (key.name === "pageup" || key.name === "pagedown")
      scroll.current?.scrollBy(key.name === "pageup" ? -rows : rows);
    else handleButtonKey(key, { focus, count: buttons.length }, { move: setFocus, press });
  });
  return (
    <Panel title={props.title}>
      <box marginY={1}>
        <QuietScrollbox background="panel" scrollRef={scroll} frame={{ height: rows }} scrollY>
          <text fg={color.text}>{body}</text>
        </QuietScrollbox>
      </box>
      <text fg={color.muted}>{props.action ? "Tab выбор · " : ""}↑↓ прокрутка · Esc закрыть</text>
      <DecisionRow buttons={buttons} focus={focus} onPress={press} />
    </Panel>
  );
}
