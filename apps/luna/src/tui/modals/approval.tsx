/**
 * Подтверждение мутирующего вызова (перенос `PY/luna/tui/approval_modal.py`; вид —
 * `ApprovalModal` и `.decision-row` в `PY/luna/tui/luna.tcss`).
 *
 * Кнопки «Разрешить», «Разрешить всегда», «Изменить» (только для `execute`), «Отклонить»;
 * Tab/стрелки — между ними, Enter — нажать. «Изменить» заменяет кнопки полем с командой:
 * Enter отправляет `{type: "edit", args}`, Esc возвращает кнопки. Длинное описание (дифф)
 * прокручивается, кнопки остаются на экране. Текст запроса — литерал (`literal`).
 */
import { checkRuleSafe, pyStr, suggestRule, UnsafeRule } from "@luna/core";
import type { ApprovalRequest, WireDecision } from "@luna/protocol";
import type { InputRenderable, KeyEvent, ScrollBoxRenderable } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { describeAction } from "../../ui/approve.ts";
import { STRIPE_CHARS } from "../blocks.tsx";
import { DiffView } from "../diff.tsx";
import { QuietScrollbox } from "../scroll.tsx";
import { literal } from "../text.ts";
import { useTheme } from "../theme.ts";
import { type DecisionButton, DecisionRow, handleButtonKey } from "./buttons.tsx";
import { useModalKeys } from "./layer.tsx";
import { ReviewModal } from "./management.tsx";
import { QuestionModal } from "./question.tsx";

/** Подсказка поля правки и отказ на пустую команду — дословно Python. */
export const EDIT_HINT = "Enter — выполнить изменённую команду · Esc — назад";
export const EDIT_EMPTY = "Команда пуста — введите команду или Esc — назад";
export const UNSAFE_HINT = "«Разрешить всегда»: правило не будет сохранено (небезопасно)";

/** Правило «Разрешить всегда»: из запроса или `suggestRule` (Python `suggested_rule or …`). */
function alwaysRule(request: ApprovalRequest): string {
  return request.suggested_rule || suggestRule(request.name, request.args);
}

/** Подсказка, какие правила сохранит «Разрешить всегда» (агент сохраняет их все). */
export function alwaysHint(request: ApprovalRequest): string {
  const listed = request.suggested_rules;
  const rules = listed !== undefined && listed.length > 0 ? [...listed] : [alwaysRule(request)];
  try {
    for (const rule of rules) checkRuleSafe(rule);
  } catch (err) {
    if (err instanceof UnsafeRule) return UNSAFE_HINT;
    throw err;
  }
  return `Будет сохранено: ${rules.join(", ")}`;
}

/** Ширина кнопки: полоса, по две колонки вокруг подписи. */
const buttonWidth = (b: DecisionButton): number => 1 + 2 + Bun.stringWidth(b.label) + 2;

/**
 * Ширина модалки по содержимому (Textual `width: auto; min-width: 50; max-width: 80%`):
 * самая длинная строка описания, подсказка или строка кнопок, плюс отступы `2` с боков,
 * полоса и полоса прокрутки, если описание не помещается. Ширина считается по запросу, а не
 * по отрисовке, поэтому в режиме правки (без кнопок) модалка не сжимается.
 */
function modalWidth(
  body: string,
  hint: string,
  buttons: readonly DecisionButton[],
  columns: number,
  scrollCap: number,
): number {
  const lines = body.split("\n");
  const row = buttons.reduce((n, b) => n + buttonWidth(b), 0) + buttons.length - 1;
  const content = Math.max(row, Bun.stringWidth(hint), ...lines.map((l) => Bun.stringWidth(l)));
  const scrollbar = lines.length > scrollCap ? 1 : 0;
  return Math.max(50, Math.min(content + 1 + 4 + scrollbar, Math.floor(columns * 0.8)));
}

/**
 * Оценка строк описания до первого замера: строки текста с переносом по ширине содержимого
 * (модалка без полосы, отступов и отступов по бокам).
 */
function estimateRows(body: string, width: number): number {
  const inner = Math.max(1, width - 1 - 4);
  return body
    .split("\n")
    .reduce((n, line) => n + Math.max(1, Math.ceil(Bun.stringWidth(line) / inner)), 0);
}

/** Модалка подтверждения; `onDecide` получает решение в форме провода. */
interface ApprovalProps {
  request: ApprovalRequest;
  sending?: boolean;
  onDecide(d: WireDecision): void;
}

export function ApprovalModal(props: ApprovalProps): ReactNode {
  if (props.request.name === "ask_user")
    return (
      <QuestionModal
        sending={!!props.sending}
        args={props.request.args}
        onDecide={props.onDecide}
      />
    );
  // Только сервер видит итоговое условие, источник и адресата частичной правки.
  if (props.request.name === "change_schedule") {
    return (
      <ReviewModal
        title="Изменение расписания"
        body={props.request.description}
        action="Разрешить"
        onDone={(yes) => props.onDecide(yes ? { type: "approve" } : { type: "reject" })}
      />
    );
  }
  return <ToolApproval {...props} />;
}

function ToolApproval(props: ApprovalProps): ReactNode {
  const { color } = useTheme();
  const { width: columns, height } = useTerminalDimensions();
  const { request } = props;
  const tool = request.name;
  const buttons: DecisionButton[] = [
    { id: "approve-button", label: "Разрешить", accent: "ok" },
    { id: "always-button", label: "Разрешить всегда" },
    ...(tool === "execute" ? [{ id: "edit-button", label: "Изменить" }] : []),
    { id: "reject-button", label: "Отклонить", accent: "err" },
  ];
  const [focus, setFocus] = useState(0);
  const [editing, setEditing] = useState(false);
  const [editHint, setEditHint] = useState(EDIT_HINT);
  const field = useRef<InputRenderable>(null);

  const startEdit = (): void => {
    setEditHint(EDIT_HINT);
    setEditing(true);
  };

  const stopEdit = (): void => {
    setEditing(false);
    setFocus(0);
  };

  const press = (index: number): void => {
    switch (buttons[index]?.id) {
      case "approve-button":
        props.onDecide({ type: "approve" });
        return;
      case "always-button":
        props.onDecide({ type: "approve", always: alwaysRule(request) });
        return;
      case "edit-button":
        startEdit();
        return;
      case "reject-button":
        props.onDecide({ type: "reject", message: "rejected in TUI" });
        return;
    }
  };

  const submitEdit = (): void => {
    const command = (field.current?.value ?? "").trim();
    if (command === "") {
      setEditHint(EDIT_EMPTY);
      return;
    }
    props.onDecide({ type: "edit", args: { ...request.args, command } });
  };

  useModalKeys((key: KeyEvent) => {
    if (editing) {
      if (key.name === "escape") {
        key.preventDefault();
        stopEdit();
      } else if ((key.name === "return" || key.name === "kpenter") && !key.shift) {
        key.preventDefault();
        submitEdit();
      }
      // остальное — полю правки (слой передаёт клавишу фокусному полю)
      return;
    }
    if (handleButtonKey(key, { focus, count: buttons.length }, { move: setFocus, press })) {
      return;
    }
    // кнопки — не поле ввода: прочие клавиши никуда не идут
    key.preventDefault();
  });

  // поле правки: курсор в конце команды, без выделения (ввод правит команду, а не заменяет)
  useEffect(() => {
    if (editing) field.current?.gotoBufferEnd();
  }, [editing]);

  // пустые строки в начале описания не показываются: модалка начинается с сути
  const body = literal(describeAction({ name: request.name, args: request.args })).replace(
    /^(?:[ \t]*\n)+/,
    "",
  );
  const hint = literal(alwaysHint(request));
  const scrollCap = Math.max(1, Math.floor(height * 0.6));
  const width = modalWidth(body, hint, buttons, columns, scrollCap);
  // высота описания — по содержимому (B2): сначала оценка по тексту, затем замер раскладки
  const [measured, setMeasured] = useState<number | null>(null);
  const scroll = useRef<ScrollBoxRenderable>(null);
  useEffect(() => {
    const box = scroll.current;
    if (box === null) return;
    const update = (): void => {
      if (!box.isDestroyed && box.scrollHeight > 0) setMeasured(box.scrollHeight);
    };
    box.content.onSizeChange = update;
    update();
    return () => {
      box.content.onSizeChange = undefined;
    };
  }, []);
  const bodyRows = Math.max(1, Math.min(scrollCap, measured ?? estimateRows(body, width)));
  // Python `str(args.get("command", ""))`
  const command = pyStr(Object.hasOwn(request.args, "command") ? request.args.command : "");

  return (
    <box
      id="approval-modal"
      border={["left"]}
      customBorderChars={STRIPE_CHARS}
      borderColor={color.warn}
      backgroundColor={color.element}
      flexDirection="column"
      paddingLeft={2}
      paddingRight={2}
      paddingTop={1}
      paddingBottom={1}
      width={width}
      maxHeight="80%"
    >
      {/* длинный дифф прокручивается здесь, кнопки ниже остаются на экране */}
      <QuietScrollbox
        scrollRef={scroll}
        frame={{ height: bodyRows, flexShrink: 1 }}
        background="element"
        scrollY
      >
        {tool === "edit_file" ? <DiffView text={body} /> : <text fg={color.text}>{body}</text>}
      </QuietScrollbox>
      <box paddingTop={1} flexShrink={0}>
        <text fg={color.muted}>{hint}</text>
      </box>
      {editing ? (
        <>
          <box
            border
            borderStyle="rounded"
            borderColor={color.primary}
            paddingLeft={2}
            paddingRight={2}
            marginTop={1}
            flexShrink={0}
          >
            <input
              ref={field}
              focused
              value={command}
              textColor={color.text}
              focusedTextColor={color.text}
              backgroundColor={color.element}
              focusedBackgroundColor={color.element}
              cursorColor={color.text}
            />
          </box>
          <box paddingTop={1} flexShrink={0}>
            <text fg={color.muted}>{editHint}</text>
          </box>
        </>
      ) : (
        <DecisionRow buttons={buttons} focus={focus} onPress={press} />
      )}
    </box>
  );
}
