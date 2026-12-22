/** @jsxImportSource react */
// Реплика ленты: пользователь справа, Luna слева (Markdown), ошибка — пузырь с красным
// контуром и значком (безопасная диагностика — под «Подробнее»), прочие уведомления —
// тихая строка.
import type { Item } from "@luna/react";
import { memo, type ReactNode } from "react";
import { describeTaskError } from "../../../shared/server-errors.ts";
import { cancellationText, modelErrorText } from "../lib/model-error.ts";
import { selectionInMessage } from "../preview/selection.ts";
import { AttachedMaterials } from "./AttachmentCards.tsx";
import { Icon } from "./Icon.tsx";
import { Markdown } from "./Markdown.tsx";

/** Пометка ошибки загрузки в системных строках хранилища (`⚠ текст`). */
const WARN_MARK = /^⚠\s*/;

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
    case "user": {
      const content = FAILED_BACKGROUND.test(item.text)
        ? "Фоновая задача завершилась с ошибкой. Проверьте чат агента."
        : item.text;
      const suffix = /\n\n\[Холст Luna · [^\r\n]+\]$/.exec(content);
      const raw = suffix ? content.slice(0, suffix.index) : content;
      const selection = selectionInMessage(raw);
      const text = selection?.question ?? raw;
      const specialist = /^@\[([^\]\r\n]{1,80})\]\(luna-agent:[a-zA-Z0-9_-]+\) /.exec(text);
      return (
        <div className="msg msg--user">
          <AttachedMaterials materials={item.materials ?? []} />
          {text !== "" && (
            <p className="msg__text">
              {specialist ? (
                <>
                  <strong>@{specialist[1]}</strong> {text.slice(specialist[0].length)}
                </>
              ) : (
                text
              )}
            </p>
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
        </div>
      );
    }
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
