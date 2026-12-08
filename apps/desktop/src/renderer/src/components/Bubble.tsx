/** @jsxImportSource react */
// Реплика ленты: пользователь справа, Luna слева (Markdown), ошибка — пузырь с красной
// кромкой, прочие уведомления — тихая строка.
import type { Item } from "@luna/react";
import { memo, type ReactNode } from "react";
import { Icon } from "./Icon.tsx";
import { Markdown } from "./Markdown.tsx";

/** Пометка ошибки загрузки в системных строках хранилища (`⚠ текст`). */
const WARN_MARK = /^⚠\s*/;

export function ErrorBubble({ text, children }: { text: string; children?: ReactNode }) {
  return (
    <div className="msg msg--luna msg--error">
      <Icon name="alert" size={18} />
      <div className="msg__body">
        <p className="msg__text">
          <span className="visually-hidden">Ошибка: </span>
          {text}
        </p>
        {children}
      </div>
    </div>
  );
}

/** Подсказка под ошибкой хода (например, «свой сервер модели недоступен»); `null` — нет. */
export type ErrorHint = (text: string) => ReactNode;

type BubbleItem = Exclude<Item, { kind: "tool" }>;

export const Bubble = memo(function Bubble({
  item,
  onLink,
  errorHint,
}: {
  item: BubbleItem;
  onLink: (url: string) => void;
  errorHint?: ErrorHint | undefined;
}): ReactNode {
  switch (item.kind) {
    case "user":
      return (
        <div className="msg msg--user">
          <p className="msg__text">{item.text}</p>
        </div>
      );
    case "assistant":
      if (item.text.trim() === "") return null;
      return (
        <div className="msg msg--luna">
          <Markdown text={item.text} streaming={!item.done} onLink={onLink} />
        </div>
      );
    case "notice":
      if (item.level === "error") {
        return <ErrorBubble text={item.text}>{errorHint?.(item.text)}</ErrorBubble>;
      }
      return <p className={`note note--${item.level}`}>{item.text}</p>;
    case "system":
      if (WARN_MARK.test(item.text)) return <ErrorBubble text={item.text.replace(WARN_MARK, "")} />;
      return <p className="note">{item.text}</p>;
  }
});
