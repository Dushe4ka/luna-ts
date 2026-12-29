import { UserQuestion, type WireDecision } from "@luna/protocol";
import type { InputRenderable, ScrollBoxRenderable } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { visible } from "../../ui/approve.ts";
import { STRIPE_CHARS } from "../blocks.tsx";
import { QuietScrollbox } from "../scroll.tsx";
import { useTheme } from "../theme.ts";
import { wrapWords } from "../wrap.tsx";
import { useModalKeys } from "./layer.tsx";

/** Вопрос не предоставляет прав. Даже повреждённый запрос можно только пропустить. */
export function QuestionModal(props: {
  args: Record<string, unknown>;
  sending: boolean;
  onDecide(decision: WireDecision): void;
}): ReactNode {
  const { color } = useTheme();
  const { width, height } = useTerminalDimensions();
  const parsed = UserQuestion.safeParse(props.args);
  const { question, options, multiple } = parsed.success
    ? parsed.data
    : { question: "Не удалось прочитать вопрос.", options: [], multiple: false };
  const [focus, setFocus] = useState(0);
  const [checked, setChecked] = useState<number[]>([]);
  const [error, setError] = useState("");
  const field = useRef<InputRenderable>(null);
  const body = useRef<ScrollBoxRenderable>(null);
  const list = useRef<ScrollBoxRenderable>(null);
  const custom = focus === options.length;
  const multi = multiple && options.length > 0;

  function toggle(index: number) {
    setError("");
    setChecked((ids) => (ids.includes(index) ? ids.filter((i) => i !== index) : [...ids, index]));
  }

  useModalKeys((key) => {
    const enter = key.name === "return" || key.name === "kpenter";
    if (props.sending) {
      key.preventDefault();
    } else if (key.name === "escape" || (!parsed.success && enter)) {
      key.preventDefault();
      props.onDecide({ type: "reject" });
    } else if (key.name === "pageup" || key.name === "pagedown") {
      key.preventDefault();
      body.current?.scrollBy(key.name === "pageup" ? -1 : 1, "viewport");
    } else if (key.name === "up" || key.name === "down" || key.name === "tab") {
      key.preventDefault();
      setError("");
      const step = key.name === "up" || key.shift ? -1 : 1;
      const count = options.length + 1;
      setFocus((i) => (i + step + count) % count);
    } else if (multi && !custom && key.name === "space") {
      key.preventDefault();
      toggle(focus);
    } else if (!custom && (key.name === "left" || key.name === "right")) {
      key.preventDefault();
      list.current?.scrollBy(key.name === "left" ? -1 : 1, "viewport");
    } else if (enter) {
      key.preventDefault();
      const answers = options.filter((_, i) => (multi ? checked.includes(i) : focus === i));
      const own = field.current?.value.trim();
      if ((custom || multi) && own && !answers.includes(own)) answers.push(own);
      if (answers.some((answer) => answer.length > 4000))
        setError("Сократите ответ до 4000 символов");
      else if (!answers.length)
        setError(multi ? "Отметьте вариант или введите ответ" : "Введите ответ или нажмите Esc");
      else props.onDecide({ type: "edit", args: { answers } });
    } else if (!custom) key.preventDefault();
  });
  useEffect(() => {
    if (!custom) list.current?.scrollChildIntoView(`question-option-${focus}`);
  });

  const compact = height < 18 || width < 60;
  const columns = Math.min(80, width - (compact ? 0 : 4));
  const inner = Math.max(1, columns - (compact ? 4 : 6));
  const heading = wrapWords(visible(question), inner);
  const rows = options.map((option) => ({
    option,
    text: wrapWords(visible(option).replaceAll("\n", "\\n"), Math.max(1, inner - (multi ? 6 : 2))),
  }));
  const lines = (s: string) => s.split("\n").length;
  const listRows = rows.reduce((n, row) => n + lines(row.text), 0);
  const room = height - (compact ? 1 : 7);
  const hint = !parsed.success
    ? "Enter или Esc · пропустить"
    : [
        options.length ? "↑↓ выбор" : "",
        multi ? "Пробел отметить" : "",
        "Enter ответить",
        "Esc пропустить",
      ]
        .filter(Boolean)
        .join(" · ");
  const heightForList = (space: number) => Math.min(listRows, Math.max(1, Math.floor(space * 0.6)));
  const free = room - lines(wrapWords(hint, inner));
  const scrollHints = [
    lines(heading) > free - heightForList(free) ? "PgUp/PgDn вопрос" : "",
    listRows > heightForList(free) ? "←→ список" : "",
  ].filter(Boolean);
  const footer = wrapWords(
    props.sending ? "Отправляю ответ…" : error || [...scrollHints, hint].join(" · "),
    inner,
  );
  const space = Math.max(2, room - lines(footer));
  const listHeight = heightForList(space);
  const titleHeight = Math.min(lines(heading), space - listHeight);

  return (
    <box
      id="question-modal"
      border={["left"]}
      customBorderChars={STRIPE_CHARS}
      borderColor={color.primary}
      backgroundColor={color.panel}
      flexDirection="column"
      width={columns}
      paddingX={compact ? 1 : 2}
      paddingY={compact ? 0 : 1}
    >
      <QuietScrollbox scrollRef={body} frame={{ height: titleHeight }} background="panel" scrollY>
        <text fg={color.text}>
          <strong>{heading}</strong>
        </text>
      </QuietScrollbox>
      {rows.length ? (
        <QuietScrollbox scrollRef={list} frame={{ height: listHeight }} background="panel" scrollY>
          {rows.map((row, i) => (
            // biome-ignore lint/a11y/noStaticElementInteractions: OpenTUI, клавиши обрабатывает useModalKeys
            <box
              flexDirection="row"
              onMouseDown={() => {
                if (props.sending) return;
                setFocus(i);
                if (multi) toggle(i);
              }}
              key={row.option}
              id={`question-option-${i}`}
              backgroundColor={focus === i ? color.primary : color.panel}
              flexShrink={0}
            >
              <text fg={focus === i ? color.on_primary : color.text}>
                {`${focus === i ? "› " : "  "}${multi ? (checked.includes(i) ? "[x] " : "[ ] ") : ""}`}
              </text>
              <text fg={focus === i ? color.on_primary : color.text}>{row.text}</text>
            </box>
          ))}
        </QuietScrollbox>
      ) : null}
      {parsed.success ? (
        // biome-ignore lint/a11y/noStaticElementInteractions: OpenTUI, клавиши обрабатывает useModalKeys
        <box
          flexDirection="row"
          marginY={compact ? 0 : 1}
          onMouseDown={() => setFocus(options.length)}
        >
          <text fg={custom ? color.primary : color.muted}>
            {custom ? "› Свой ответ " : "  Свой ответ "}
          </text>
          <input
            ref={field}
            focused={custom && !props.sending}
            flexGrow={1}
            textColor={color.text}
            focusedTextColor={color.text}
            backgroundColor={color.element}
            focusedBackgroundColor={color.element}
            cursorColor={color.text}
            onInput={() => setError("")}
          />
        </box>
      ) : null}
      <text fg={error ? color.warn : color.muted}>{footer}</text>
    </box>
  );
}
