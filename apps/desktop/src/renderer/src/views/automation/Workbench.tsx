/** @jsxImportSource react */
import type { AutomationCard } from "@luna/protocol";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { EditorTools } from "./Editor.tsx";
import { BlockIcon, Glyph } from "./Glyph.tsx";

export type ToolPanel =
  | "Помощник"
  | "Проба"
  | "Библиотека и доступ"
  | "Шаблоны"
  | "Таблицы"
  | "Запуски"
  | "Статистика";
export type View = "Схема" | "Шаги" | "Конструктор";
const tabs = ["Редактор", "Запуски", "Статистика"] as const;
const tools = ["Помощник", "Проба", "Библиотека и доступ", "Шаблоны", "Таблицы"] as const;
const icons = {
  Редактор: "automation",
  Запуски: "history",
  Статистика: "bars",
  Помощник: "spark",
  Проба: "flask",
  "Библиотека и доступ": "shield",
  Шаблоны: "sidebar",
  Таблицы: "table",
} as const;

export function More({
  tab,
  panel,
  open,
  actions,
  standard,
  root,
}: {
  tab: EditorTools["tab"];
  panel: ToolPanel | null;
  open: (name: ToolPanel | null) => void;
  actions?: React.ReactNode;
  standard: boolean;
  root: boolean;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    if (!expanded) return;
    function outside(e: PointerEvent) {
      if (ref.current && e.target instanceof Node && !ref.current.contains(e.target))
        ref.current.open = false;
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [expanded]);
  function close() {
    const menu = ref.current;
    if (menu) {
      menu.open = false;
      menu.querySelector("summary")?.focus();
    }
  }
  function choose(name: ToolPanel | "Редактор") {
    close();
    open(name === "Редактор" || name === panel ? null : name);
  }
  return (
    <details
      className="ae-more"
      ref={ref}
      onToggle={(e) => setExpanded(e.currentTarget.open)}
      onBlur={(e) => {
        if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget))
          e.currentTarget.open = false;
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && e.currentTarget.open) {
          e.preventDefault();
          e.stopPropagation();
          close();
        }
      }}
    >
      <summary aria-label="Ещё" title="Действия со сценарием">
        <Glyph name="dot" size={20} />
      </summary>
      <div className="ae-menu">
        {actions}
        <div role="tablist" aria-label="Автоматизация" aria-orientation="vertical">
          {tabs.map((name, i) => (
            <button
              key={name}
              type="button"
              role="tab"
              aria-label={name}
              aria-selected={tab === name}
              tabIndex={tab === name ? 0 : -1}
              onClick={() => choose(name)}
              onKeyDown={(e) => {
                const offset =
                  e.key === "ArrowRight" || e.key === "ArrowDown"
                    ? 1
                    : e.key === "ArrowLeft" || e.key === "ArrowUp"
                      ? -1
                      : 0;
                const index =
                  e.key === "Home"
                    ? 0
                    : e.key === "End"
                      ? tabs.length - 1
                      : offset
                        ? (i + offset + tabs.length) % tabs.length
                        : -1;
                const next = tabs[index];
                if (!next) return;
                e.preventDefault();
                if (ref.current) ref.current.open = true;
                open(next === "Редактор" ? null : next);
                e.currentTarget.parentElement?.querySelectorAll("button")[index]?.focus();
              }}
            >
              <Glyph name={icons[name]} />
              {name === "Запуски" ? "История запусков" : name}
            </button>
          ))}
        </div>
        {tools.map(
          (name) =>
            (name === "Шаблоны" ? root : standard) && (
              <button
                key={name}
                type="button"
                aria-expanded={panel === name}
                onClick={() => choose(name)}
              >
                <Glyph name={icons[name]} />
                {name}
              </button>
            ),
        )}
      </div>
    </details>
  );
}

export function ToolPane({
  name,
  close,
  children,
}: {
  name: ToolPanel;
  close: () => void;
  children: React.ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    if (
      !heading.current
        ?.closest(".ae-shell")
        ?.querySelector(".ae-menu")
        ?.contains(document.activeElement)
    )
      heading.current?.focus();
  }, []);
  const label =
    name === "Запуски"
      ? "История запусков"
      : name === "Проба"
        ? "Проверка на примере"
        : name === "Помощник"
          ? "С Луной"
          : name;
  return (
    <aside className="ae-pane ae-tools" aria-label={label}>
      <div className="ae-pane-head">
        <h2 tabIndex={-1} ref={heading}>
          {label}
        </h2>
        <button type="button" className="ae-icon" aria-label="Закрыть панель" onClick={close}>
          <Glyph name="close" size={20} />
        </button>
      </div>
      <div className="ae-tool-body">{children}</div>
    </aside>
  );
}

export function Empty({
  cards,
  first,
  assistant,
  templates,
  pick,
}: {
  cards: AutomationCard[];
  first: () => void;
  assistant: (() => void) | undefined;
  templates: () => void;
  pick: (card: AutomationCard) => void;
}) {
  const description = useId();
  return (
    <div className="ae-empty">
      <div>
        <span className="ae-planet" aria-hidden="true" />
        <h2>Что запустит сценарий?</h2>
        <p>Начните с события или готового шаблона.</p>
        <div className="ae-choices">
          <button
            type="button"
            className="btn btn--primary"
            onClick={first}
            aria-label="Выбрать событие"
            aria-describedby={description}
          >
            <Glyph name="plus" />
            Выбрать событие
            <span id={description} className="ae-description">
              Добавить первый блок
            </span>
          </button>
          {assistant && (
            <button className="ae-control" type="button" onClick={assistant}>
              <Glyph name="spark" />С Луной
            </button>
          )}
        </div>
        <button className="ae-examples" type="button" onClick={templates}>
          <Glyph name="sidebar" />
          Выбрать из шаблонов
        </button>
        <div className="ae-choices ae-suggestions">
          {["file", "schedule", "manual"].map((type) => {
            const card = cards.find((c) => c.type === type && c.trigger && !c.unavailable);
            return (
              card && (
                <button type="button" key={type} onClick={() => pick(card)}>
                  <BlockIcon type={type} size={17} />
                  {type === "file" ? "Новый файл" : card.title}
                </button>
              )
            );
          })}
        </div>
      </div>
    </div>
  );
}
