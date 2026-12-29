/** @jsxImportSource react */
import { UserQuestion } from "@luna/protocol";
import { createContext, useContext, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { QuestionDraft, SessionCache } from "../state/session-cache.ts";
import type { ApprovalCardProps } from "./ApprovalCard.tsx";
import { Icon } from "./Icon.tsx";
import type { ToolItem } from "./ToolSummary.tsx";
import "./question.css";

/** В чате ввод занимает место композера. В отдельной карточке он остаётся под вопросом. */
export const QuestionDock = createContext<{
  host: HTMLDivElement | null;
  cache: SessionCache | null;
  sessionKey: string;
} | null>(null);

export function QuestionCard({
  request,
  disabled,
  readOnly,
  autoFocus,
  hint,
  onDecide,
}: ApprovalCardProps) {
  const context = useContext(QuestionDock);
  const dock = context?.host;
  const id = useId();
  const input = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState<QuestionDraft>(
    () =>
      context?.cache?.questionDraft(context.sessionKey, request.call_id) ?? {
        callId: request.call_id,
        text: "",
        selected: [],
      },
  );
  const { text, selected } = draft;
  function update(next: QuestionDraft) {
    setDraft(next);
    context?.cache?.saveQuestionDraft(context.sessionKey, next);
  }
  const question = UserQuestion.safeParse(request.args).data;
  const multiple = question?.multiple && question.options.length > 0;

  useEffect(() => {
    const field = input.current;
    if (!field || !autoFocus || disabled) return;
    const active = document.activeElement;
    if (active === document.body || active?.closest(".chat__bottom [hidden]")) {
      field.focus({ preventScroll: !!dock });
    }
  }, [autoFocus, disabled, dock]);

  const answers = [...selected];
  const custom = text.trim();
  if (custom && !answers.includes(custom)) answers.push(custom);
  function submit(values: string[]) {
    if (disabled || readOnly || !values.length) return;
    onDecide(request.call_id, { type: "edit", args: { answers: values } });
  }
  function choose(value: string) {
    if (!multiple) return submit([value]);
    update({
      ...draft,
      selected: selected.includes(value)
        ? selected.filter((x) => x !== value)
        : [...selected, value],
    });
  }

  const field = (
    <div className="composer__field question__field">
      <textarea
        ref={input}
        rows={1}
        maxLength={4000}
        className="composer__input"
        aria-label="Свой ответ"
        aria-describedby={id}
        placeholder={multiple ? "Добавить свой ответ…" : "Свой ответ…"}
        value={text}
        disabled={disabled}
        onChange={(event) => update({ ...draft, text: event.currentTarget.value })}
        onKeyDown={(event) => {
          if (
            event.key !== "Enter" ||
            event.shiftKey ||
            event.nativeEvent.isComposing ||
            event.keyCode === 229
          )
            return;
          event.preventDefault();
          if (!event.repeat) submit(answers);
        }}
      />
      <button
        type="button"
        className="composer__btn composer__btn--send"
        aria-label="Отправить ответ"
        title="Отправить ответ (Enter)"
        disabled={disabled || !answers.length}
        onClick={() => submit(answers)}
      >
        <Icon name="send" />
      </button>
    </div>
  );

  return (
    <fieldset className="question" aria-labelledby={id}>
      <p id={id} className="question__text">
        {question?.question ?? "Не удалось прочитать вопрос."}
      </p>
      {readOnly ? (
        <p className="question__hint">В режиме чтения ответ недоступен.</p>
      ) : (
        <>
          {multiple && (
            <p className="question__hint">
              Можно выбрать несколько вариантов и добавить свой ответ.
            </p>
          )}
          <div className="question__options" aria-busy={disabled}>
            {question?.options.map((option) => (
              <button
                key={option}
                type="button"
                disabled={disabled}
                aria-pressed={multiple ? selected.includes(option) : undefined}
                onClick={() => choose(option)}
              >
                {multiple && <Icon name={selected.includes(option) ? "check" : "plus"} size={16} />}
                <span>{option}</span>
              </button>
            ))}
            <button
              type="button"
              className="question__skip"
              disabled={disabled}
              onClick={() => onDecide(request.call_id, "reject")}
            >
              Пропустить
            </button>
          </div>
          {hint && (
            <p className="question__hint" role="status">
              {hint}
            </p>
          )}
          {question && (dock ? createPortal(field, dock) : field)}
        </>
      )}
    </fieldset>
  );
}

/** Завершённое уточнение остаётся частью разговора и не предлагает ответить повторно. */
export function QuestionHistory({ item }: { item: ToolItem }) {
  const failed = item.status === "failed";
  const skipped = item.answers?.length === 0 || item.detail === "Вопрос пропущен";
  return (
    <div className="question">
      <p className="question__text">{item.preview || "Вопрос Luna"}</p>
      {failed || skipped || !item.answers ? (
        <p className="question__hint">
          {failed ? "Без ответа" : skipped ? "Вопрос пропущен" : "Ответ получен"}
        </p>
      ) : (
        <p className="question__answer">
          <span className="visually-hidden">Ваш ответ </span>
          {item.answers.join("\n")}
        </p>
      )}
    </div>
  );
}
