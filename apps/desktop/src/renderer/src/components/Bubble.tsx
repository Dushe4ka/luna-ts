/** @jsxImportSource react */
// Реплика ленты: пользователь справа, Luna слева (Markdown), ошибка — пузырь с красным
// контуром и значком (безопасная диагностика — под «Подробнее»), прочие уведомления —
// тихая строка.
import { ServerError } from "@luna/client";
import type { Item } from "@luna/react";
import { memo, type ReactNode, useContext, useId, useLayoutEffect, useRef, useState } from "react";
import { describeTaskError } from "../../../shared/server-errors.ts";
import { cancellationText, modelErrorText } from "../lib/model-error.ts";
import { selectionInMessage } from "../preview/selection.ts";
import { AttachedMaterials } from "./AttachmentCards.tsx";
import { Icon } from "./Icon.tsx";
import { Markdown } from "./Markdown.tsx";
import { MessageActionsContext, MessageControls } from "./MessageActions.tsx";

/** Пометка ошибки загрузки в системных строках хранилища (`⚠ текст`). */
const WARN_MARK = /^⚠\s*/;

function actionError(error: unknown, editing: boolean) {
  switch (error instanceof ServerError ? error.code : undefined) {
    case "session_busy":
      return "Чат ещё занят. Дождитесь завершения работы.";
    case "turn_not_found":
      return editing
        ? "Вопрос больше недоступен. Откройте чат заново."
        : "Создать ветку можно только от завершённого ответа.";
    case "material_not_ready":
      return "Не удалось перенести вложения. Проверьте, доступны ли они в исходном сообщении.";
    case "profile_blocked":
    case "profile_conflict":
      return "Проверьте профиль чата перед отправкой.";
    case "denied":
      return "Проверьте, разрешено ли чтение вложений.";
    case "workdir_not_trusted":
      return "Сначала откройте папку проекта в Luna.";
    case "edit_unknown":
      return "Нет подтверждения отправки. Проверьте историю чата после восстановления связи.";
    default:
      return editing
        ? "Не удалось отправить правку. Попробуйте ещё раз."
        : "Не удалось создать ветку. Попробуйте ещё раз.";
  }
}

// На границе шагов ядро записывает итог фоновой задачи как user. Метка бывает многострочной.
const FAILED_BACKGROUND = /^\[background task bg-[a-f0-9]{6} · [\s\S]*? · failed\]\n/;

/** После префикса ядро передаёт исключение провайдера целиком. */
function noticeText(item: Extract<Item, { kind: "notice" }>): string {
  const prefix = "compaction failed: ";
  if (!item.text.startsWith(prefix)) return cancellationText(item) ?? item.text;
  const reason = item.text.slice(prefix.length);
  const hint = modelErrorText(reason) ?? "История сохранена без изменений.";
  return `Не удалось сжать историю. ${hint}`;
}

export function ErrorBubble({ text, children }: { text: string; children?: ReactNode }) {
  const { message, details } = describeTaskError(text);
  return (
    <div className="msg msg--luna msg--error">
      <Icon name="alert" size={18} />
      <div className="msg__body">
        <p className="msg__text">
          <span className="visually-hidden">Ошибка: </span>
          {message}
        </p>
        {details && (
          <details className="msg__details">
            <summary className="disclosure">Подробнее</summary>
            <p className="msg__details-text">{details}</p>
          </details>
        )}
        {children}
      </div>
    </div>
  );
}

/**
 * Подсказка под ошибкой хода (например, «свой сервер модели недоступен»); `null` — нет.
 * `last` — ошибка последняя в ленте: ей можно предложить «Повторить».
 */
export type ErrorHint = (text: string, last: boolean) => ReactNode;

type BubbleItem = Exclude<Item, { kind: "tool" }>;

export const Bubble = memo(function Bubble({
  item,
  children,
  onLink,
  errorHint,
  last = false,
}: {
  item: BubbleItem;
  /** Подготовленный ответ со ссылками на документы. */
  children?: ReactNode;
  onLink: (url: string) => void;
  errorHint?: ErrorHint | undefined;
  /** Реплика — последняя в ленте. */
  last?: boolean;
}): ReactNode {
  switch (item.kind) {
    case "user":
      return <UserBubble key={item.turnId ?? item.id} item={item} />;
    case "assistant":
      if (item.text.trim() === "") return null;
      return (
        <div className="msg msg--luna">
          {children ?? <Markdown text={item.text} streaming={!item.done} onLink={onLink} />}
        </div>
      );
    case "notice":
      if (item.level === "error") {
        return <ErrorBubble text={item.text}>{errorHint?.(item.text, last)}</ErrorBubble>;
      }
      return <p className={`note note--${item.level}`}>{noticeText(item)}</p>;
    case "system":
      if (WARN_MARK.test(item.text)) return <ErrorBubble text={item.text.replace(WARN_MARK, "")} />;
      return <p className="note">{item.text}</p>;
  }
});

function UserBubble({ item }: { item: Extract<Item, { kind: "user" }> }) {
  const context = useContext(MessageActionsContext);
  const failed = FAILED_BACKGROUND.test(item.text);
  const actions = item.turnId && !failed ? context : null;
  const content = failed
    ? "Фоновая задача завершилась с ошибкой. Проверьте чат агента."
    : item.text;
  const suffix = /\n\n\[Холст Luna · [^\r\n]+\]$/.exec(content);
  const raw = suffix ? content.slice(0, suffix.index) : content;
  const selection = selectionInMessage(raw);
  const text = selection?.question ?? raw;
  const specialist = /^@\[([^\]\r\n]{1,80})\]\(luna-agent:[a-zA-Z0-9_-]+\) /.exec(text);
  const prefix = specialist?.[0] ?? "";
  const question = text.slice(prefix.length);

  const editHint = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const editing = draft !== null && !!actions;
  const disabled = pending || !!actions?.disabled;
  const value = draft?.trim() ?? "";
  const canSubmit = !disabled && !!value && value !== question.trim();

  useLayoutEffect(() => {
    const input = field.current;
    if (editing && input) {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    } else if (restoreFocus.current) {
      editButton.current?.focus();
      restoreFocus.current = false;
    }
  }, [editing]);

  function cancel() {
    if (pending) return;
    restoreFocus.current = true;
    setError("");
    setDraft(null);
  }

  async function submit() {
    if (!actions || disabled || (editing && !canSubmit)) return;
    setPending(true);
    setError("");
    try {
      if (editing) {
        // Меняется только вопрос. Адресат, фрагмент и команда холста остаются в исходном виде.
        await actions.edit(item, prefix + value + content.slice(text.length));
        setDraft(null);
      } else {
        await actions.fork(item);
      }
    } catch (error) {
      setError(actionError(error, editing));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="user-message" data-editing={editing || undefined}>
      <div className="msg msg--user">
        <AttachedMaterials materials={item.materials ?? []} />
        {editing ? (
          <>
            {specialist && <strong>@{specialist[1]}</strong>}
            <textarea
              ref={field}
              aria-label="Изменить сообщение"
              aria-describedby={editHint}
              rows={3}
              value={draft}
              readOnly={pending}
              onChange={(event) => {
                setError("");
                setDraft(event.currentTarget.value);
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  cancel();
                } else if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  if (!event.repeat) void submit();
                }
              }}
            />
          </>
        ) : (
          text !== "" && (
            <p className="msg__text">
              {specialist && (
                <>
                  <strong>@{specialist[1]}</strong>{" "}
                </>
              )}
              {question}
            </p>
          )
        )}
        {selection && (
          <details className="canvas-prompt">
            <summary>
              Фрагмент
              {selection.source && (
                <>
                  {" "}
                  · <bdi>{selection.source}</bdi>
                </>
              )}
            </summary>
            <p className="msg__text">{selection.quote}</p>
          </details>
        )}
        {suffix && (
          <details className="canvas-prompt">
            <summary>Холст Luna</summary>
            {suffix[0].trim()}
          </details>
        )}
        {editing && (
          <div className="message-edit-bar">
            <small id={editHint}>
              Прежний диалог сохранится в версиях. Правка не отменит изменения файлов и результаты
              команд.
            </small>
            <button
              type="button"
              className="btn btn--small btn--ghost"
              disabled={pending}
              onClick={cancel}
            >
              Отмена
            </button>
            <button
              type="button"
              className="btn btn--small btn--primary"
              disabled={!canSubmit}
              aria-label="Отправить"
              aria-busy={pending}
              onClick={submit}
            >
              {pending ? "Отправляем…" : "Отправить"}
            </button>
          </div>
        )}
      </div>
      {!editing && !failed && (
        <MessageControls
          text={specialist ? `@${specialist[1]} ${question}` : text}
          versions={actions?.versions(item) ?? null}
          disabled={disabled}
          pending={pending}
          editRef={editButton}
          onEdit={() => {
            setError("");
            setDraft(question);
          }}
          onFork={actions ? submit : undefined}
        />
      )}
      {error && (
        <p className="message-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
