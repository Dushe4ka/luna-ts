/** @jsxImportSource react */
// Реплика ленты: пользователь справа, Luna слева (Markdown), ошибка — пузырь с красным
// контуром и значком (полный текст ошибки модели — под «Подробнее»), прочие уведомления —
// тихая строка.
import type { Item } from "@luna/react";
import { memo, type ReactNode } from "react";
import { modelErrorText } from "../lib/model-error.ts";
import { selectionInMessage } from "../preview/selection.ts";
import { AttachedMaterials } from "./AttachmentCards.tsx";
import { Icon } from "./Icon.tsx";
import { Markdown } from "./Markdown.tsx";

/** Пометка ошибки загрузки в системных строках хранилища (`⚠ текст`). */
const WARN_MARK = /^⚠\s*/;

export function ErrorBubble({ text, children }: { text: string; children?: ReactNode }) {
  // имя провайдера и HTTP-код человеку не нужны: короткий текст, полный — под «Подробнее»
  const short = modelErrorText(text);
  return (
    <div className="msg msg--luna msg--error">
      <Icon name="alert" size={18} />
      <div className="msg__body">
        <p className="msg__text">
          <span className="visually-hidden">Ошибка: </span>
          {short ?? text}
        </p>
        {short !== null && (
          <details className="msg__details">
            <summary className="disclosure">Подробнее</summary>
            <p className="msg__details-text">{text}</p>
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
  onLink,
  errorHint,
  last = false,
}: {
  item: BubbleItem;
  onLink: (url: string) => void;
  errorHint?: ErrorHint | undefined;
  /** Реплика — последняя в ленте. */
  last?: boolean;
}): ReactNode {
  switch (item.kind) {
    case "user": {
      const suffix = /\n\n\[Холст Luna · [^\r\n]+\]$/.exec(item.text);
      const raw = suffix ? item.text.slice(0, suffix.index) : item.text;
      const selection = selectionInMessage(raw);
      const text = selection?.question ?? raw;
      return (
        <div className="msg msg--user">
          <AttachedMaterials materials={item.materials ?? []} />
          {text !== "" && <p className="msg__text">{text}</p>}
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
          <Markdown text={item.text} streaming={!item.done} onLink={onLink} />
        </div>
      );
    case "notice":
      if (item.level === "error") {
        return <ErrorBubble text={item.text}>{errorHint?.(item.text, last)}</ErrorBubble>;
      }
      return <p className={`note note--${item.level}`}>{item.text}</p>;
    case "system":
      if (WARN_MARK.test(item.text)) return <ErrorBubble text={item.text.replace(WARN_MARK, "")} />;
      return <p className="note">{item.text}</p>;
  }
});
