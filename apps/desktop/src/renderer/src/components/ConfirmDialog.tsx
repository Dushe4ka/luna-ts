/** @jsxImportSource react */
// Модальное подтверждение: фокус заперт в диалоге, Esc — отмена, по умолчанию фокус на
// безопасной кнопке. Основа и для других диалогов (полный доступ и т. п.).
import { type ReactNode, useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";

/**
 * Открытые диалоги, верхний — последним. Слушатели клавиш висят на документе у каждого
 * диалога, а Esc и Tab обрабатывает только верхний: Esc закрывает один диалог, а не все.
 */
const openDialogs: symbol[] = [];

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export interface ConfirmDialogProps {
  title: string;
  message?: ReactNode;
  confirmLabel: string;
  confirmDisabled?: boolean;
  focusInput?: boolean;
  cancelLabel?: string;
  /** `danger` — опасное действие: кнопка подтверждения залита цветом ошибки. */
  tone?: "default" | "danger";
  onConfirm: () => void;
  onCancel: () => void;
  /** Дополнительное содержимое между текстом и кнопками (поля, галочки). */
  /** Для вложенного окна внутри нативного модального диалога. */
  host?: HTMLElement | null | undefined;
  children?: ReactNode;
}

export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  confirmDisabled,
  focusInput,
  cancelLabel = "Отмена",
  tone = "default",
  onConfirm,
  onCancel,
  children,
  host,
}: ConfirmDialogProps) {
  const titleId = useId();
  const messageId = useId();
  const dialog = useRef<HTMLDivElement>(null);
  const safe = useRef<HTMLButtonElement>(null);

  // свежий onCancel без переподписки слушателя
  const cancel = useRef(onCancel);
  cancel.current = onCancel;

  useEffect(() => {
    // фокус вернётся туда, откуда диалог открыли
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const me = Symbol("dialog");
    openDialogs.push(me);
    if (focusInput) {
      const field = dialog.current?.querySelector("input");
      field?.focus();
      field?.select();
    } else safe.current?.focus();
    // клавиши слушаем на всём документе: Esc и Tab работают, даже если фокус ушёл из диалога
    const onKeyDown = (event: KeyboardEvent) => {
      const box = dialog.current;
      if (box === null || openDialogs.at(-1) !== me) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        cancel.current();
        return;
      }
      if (event.key !== "Tab") return;
      const items = [...box.querySelectorAll<HTMLElement>(FOCUSABLE)];
      const first = items[0];
      const last = items.at(-1);
      if (first === undefined || last === undefined) return;
      const active = document.activeElement;
      const inside = active !== null && box.contains(active);
      if (event.shiftKey && (active === first || !inside)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !inside)) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      openDialogs.splice(openDialogs.indexOf(me), 1);
      before?.focus();
    };
  }, [focusInput]);

  // Портал в body: предок с backdrop-filter/transform (стеклянная карточка, панель настроек)
  // стал бы рамкой для position: fixed, и вуаль закрыла бы только его, а не всё окно.
  return createPortal(
    <div className="dialog-backdrop">
      <div
        ref={dialog}
        className="dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={message === undefined ? undefined : messageId}
      >
        <h2 id={titleId} className="dialog__title">
          {title}
        </h2>
        {message !== undefined && (
          <div id={messageId} className="dialog__message">
            {message}
          </div>
        )}
        {children}
        <div className="dialog__actions">
          <button ref={safe} type="button" className="btn" onClick={onCancel}>
            {cancelLabel}
          </button>
          <button
            type="button"
            className={tone === "danger" ? "btn btn--danger-solid" : "btn btn--primary"}
            disabled={confirmDisabled}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>,
    host ?? document.body,
  );
}
