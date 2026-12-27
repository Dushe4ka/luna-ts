/** @jsxImportSource react */
import { useCallback, useRef, useState } from "react";
import "./message-queue.css";

// Пока сервер решает судьбу отправки, в поле уже может быть другой черновик.
// Поменять их местами можно только явно. Никакой автоматической повторной отправки.
export function useDraftRecovery(text: string, write: (value: string) => void, disabled = false) {
  const current = useRef({ text, write });
  current.current = { text, write };
  const [saved, setSaved] = useState<string[]>([]);
  const recover = useCallback((value: string) => {
    if (!value) return;
    const field = current.current;
    if (!field.text || field.text === value) {
      field.text = value;
      field.write(value);
    } else setSaved((messages) => [...messages, value]);
  }, []);
  const first = saved[0];
  const recovery = first !== undefined && (
    <section className="mq" aria-label="Неотправленные сообщения">
      <div className="mq-line">
        <span role="status">Не отправлено{saved.length > 1 && ` · ${saved.length}`}</span>
        <div className="mq-actions">
          <button
            type="button"
            disabled={disabled}
            onClick={() => {
              setSaved(text ? [...saved.slice(1), text] : saved.slice(1));
              write(first);
            }}
          >
            {text ? "Поменять местами" : "Вернуть в поле"}
          </button>
          <button type="button" disabled={disabled} onClick={() => setSaved(saved.slice(1))}>
            Убрать
          </button>
        </div>
      </div>
      <p className="mq-copy">{first}</p>
    </section>
  );
  return { recover, recovery };
}
