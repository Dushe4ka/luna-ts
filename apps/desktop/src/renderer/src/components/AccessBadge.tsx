/** @jsxImportSource react */
// Бейдж уровня доступа над полем ввода: выпадающий список из четырёх уровней.
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { accessLabel } from "../lib/access.ts";
import { ACCESS_ORDER, type AccessLevel } from "../state/commands.ts";

interface AccessBadgeProps {
  /** Текущий уровень; `null` — ещё не известен. */
  level: string | null;
  disabled: boolean;
  onPick: (level: AccessLevel) => void;
}

export function AccessBadge({ level, disabled, onPick }: AccessBadgeProps) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const items = useRef<(HTMLButtonElement | null)[]>([]);

  // щелчок мимо закрывает список
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (!(event.target instanceof Node) || !root.current?.contains(event.target)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  // открыли — фокус на текущем уровне
  useEffect(() => {
    if (!open) return;
    const at = Math.max(0, ACCESS_ORDER.indexOf(level as AccessLevel));
    items.current[at]?.focus();
  }, [open, level]);

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  const close = () => {
    setOpen(false);
    button.current?.focus();
  };

  const onMenuKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const list = items.current.filter((el): el is HTMLButtonElement => el !== null);
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Escape") {
      event.preventDefault();
      close();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      list[(at + step + list.length) % list.length]?.focus();
    } else if (event.key === "Tab") {
      setOpen(false);
    }
  };

  const full = level === "full";
  return (
    <div ref={root} className="access">
      <button
        ref={button}
        type="button"
        className={full ? "badge badge--full" : "badge"}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="visually-hidden">Доступ: </span>
        {level === null ? "Доступ…" : accessLabel(level)}
      </button>
      {open && (
        <div
          id={menuId}
          className="menu"
          role="menu"
          aria-label="Уровень доступа"
          onKeyDown={onMenuKey}
          tabIndex={-1}
        >
          {ACCESS_ORDER.map((value, index) => (
            <button
              key={value}
              ref={(el) => {
                items.current[index] = el;
              }}
              type="button"
              role="menuitemradio"
              aria-checked={value === level}
              className={value === "full" ? "menu__item menu__item--full" : "menu__item"}
              onClick={() => {
                close();
                if (value !== level) onPick(value);
              }}
            >
              {accessLabel(value)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
