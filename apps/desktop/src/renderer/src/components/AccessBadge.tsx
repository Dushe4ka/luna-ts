/** @jsxImportSource react */
import { type KeyboardEvent, useId, useLayoutEffect, useRef, useState } from "react";
import { ACCESS_CHOICES, ACCESS_HINTS, ACCESS_LABELS, accessLabel } from "../lib/access.ts";
import type { AccessLevel } from "../state/commands.ts";
import { Icon } from "./Icon.tsx";

interface AccessBadgeProps {
  level: string | null;
  disabled: boolean;
  onPick: (level: AccessLevel) => void;
}

export function AccessBadge({ level, disabled, onPick }: AccessBadgeProps) {
  const [open, setOpen] = useState(false);
  const [details, setDetails] = useState(false);
  const menuId = useId();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const panel = menu.current;
    const trigger = button.current;
    if (!open || !panel || !trigger) return;
    // В узком чате кнопка может перенестись на следующую строку.
    const position = () => {
      const parent = panel.offsetParent;
      if (!parent) return;
      const frame = parent.getBoundingClientRect();
      const offset = trigger.getBoundingClientRect().left - frame.left;
      panel.style.left = `${Math.max(0, Math.min(offset, frame.width - panel.offsetWidth))}px`;
      const room = frame.top - 16;
      const height = Math.max(120, room);
      panel.style.maxHeight = `${height}px`;
      panel.style.bottom = `calc(100% + var(--space-1) - ${height - room}px)`;
    };
    position();
    const selected = panel.querySelector<HTMLButtonElement>('[aria-checked="true"]');
    (selected ?? panel.querySelector<HTMLButtonElement>('[role="menuitemradio"]'))?.focus();
    const outside = (event: Event) => {
      if (!(event.target instanceof Node) || !root.current?.contains(event.target)) setOpen(false);
    };
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(position) : null;
    if (panel.offsetParent) observer?.observe(panel.offsetParent);
    window.addEventListener("resize", position);
    document.addEventListener("mousedown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", position);
      document.removeEventListener("mousedown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  const close = () => {
    setOpen(false);
    button.current?.focus();
  };
  const show = () => {
    setDetails(false);
    setOpen(true);
  };
  const onMenuKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab") {
      // Дальше браузер сам перейдёт от кнопки к следующему или предыдущему полю.
      close();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    const items = Array.from(event.currentTarget.querySelectorAll("button"));
    const at = items.indexOf(event.target as HTMLButtonElement);
    let next: number;
    switch (event.key) {
      case "Home":
        next = 0;
        break;
      case "End":
        next = items.length - 1;
        break;
      case "ArrowDown":
        next = (at + 1) % items.length;
        break;
      case "ArrowUp":
        next = (at + items.length - 1) % items.length;
        break;
      default:
        return;
    }
    event.preventDefault();
    items[next]?.focus();
  };

  return (
    <div ref={root} className="access">
      <button
        ref={button}
        type="button"
        className={level === "full" ? "badge badge--full" : "badge"}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        disabled={disabled}
        onClick={() => (open ? close() : show())}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            show();
          }
        }}
      >
        <span className="visually-hidden">Доступ: </span>
        {level === null ? "Доступ…" : accessLabel(level)}
      </button>
      {open && (
        <div
          ref={menu}
          id={menuId}
          className="menu access-menu"
          role="menu"
          aria-labelledby={`${menuId}-title`}
          onKeyDown={onMenuKey}
        >
          <div className="access-menu__head">
            <span id={`${menuId}-title`}>Как подтверждать действия Luna?</span>
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="access-menu__more"
              aria-expanded={details}
              aria-controls={details ? `${menuId}-details` : undefined}
              onClick={() => setDetails((shown) => !shown)}
            >
              {details ? "Скрыть" : "Подробнее"}
            </button>
          </div>
          {details && (
            <p className="access-menu__details" id={`${menuId}-details`}>
              У этого чата один режим на всех устройствах. Запреты действуют при любом режиме.
              Изменить правила и режим по умолчанию можно в «Настройки → Доступ».
            </p>
          )}
          {level === "edits" && (
            <p className="access-menu__details">
              {ACCESS_LABELS.edits}. {ACCESS_HINTS.edits}
            </p>
          )}
          {ACCESS_CHOICES.map((value) => (
            <button
              key={value}
              type="button"
              role="menuitemradio"
              tabIndex={-1}
              aria-checked={value === level}
              aria-labelledby={`${menuId}-${value}`}
              aria-describedby={`${menuId}-${value}-hint`}
              className={value === "full" ? "menu__item menu__item--full" : "menu__item"}
              onClick={() => {
                close();
                if (value !== level) onPick(value);
              }}
            >
              <span className="access-menu__copy">
                <span id={`${menuId}-${value}`}>{ACCESS_LABELS[value]}</span>
                <span id={`${menuId}-${value}-hint`}>{ACCESS_HINTS[value]}</span>
              </span>
              {value === level && <Icon name="check" size={18} />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
