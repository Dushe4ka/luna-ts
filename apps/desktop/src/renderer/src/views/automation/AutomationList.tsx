/** @jsxImportSource react */
import type { AutomationSummary } from "@luna/protocol";
import { type RefObject, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "../../components/Icon.tsx";

const states = {
  active: "Активен",
  draft: "Черновик",
  paused: "На паузе",
  attention: "Требует внимания",
  archived: "В архиве",
};

interface Props {
  chat: string | null;
  hasChats: boolean;
  creating: boolean;
  restore: string | null | undefined;
  search: RefObject<HTMLInputElement | null>;
  query: string;
  onQuery: (query: string) => void;
  items: readonly AutomationSummary[] | undefined;
  error: string | null;
  onRetry: () => void;
  onOpen: (item?: AutomationSummary) => void;
  onClose: () => void;
  onCreateChat: () => void;
}

/** Показывает сохранённые схемы чата, включая уже опубликованные в планировщике. */
export function AutomationList({
  chat,
  hasChats,
  creating,
  restore,
  search,
  query,
  onQuery,
  items,
  error,
  onRetry,
  onOpen,
  onClose,
  onCreateChat,
}: Props) {
  const heading = useRef<HTMLHeadingElement>(null);
  const previous = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    (previous.current ?? heading.current)?.focus();
  }, []);
  const [filter, setFilter] = useState("Все");
  const term = query.trim().toLowerCase();
  const rows = items?.filter(
    (item) =>
      item.title.toLowerCase().includes(term) &&
      (filter === "Все" ||
        (filter === "Черновики"
          ? item.state === "draft" || !!item.draftId
          : item.state === "active")),
  );

  return (
    <section className="planner ae-home" aria-label="Автоматизации">
      <div className="planner-list">
        <header className="planner-bar">
          <button type="button" className="planner-button" onClick={onClose} aria-label="К чату">
            <Icon name="back" />
            <span>К чату</span>
          </button>
          {chat && (
            <span className="ae-chat" title={chat}>
              Чат · {chat}
            </span>
          )}
        </header>
        <div className="planner-scroll">
          <div className="planner-desk">
            <div className="planner-head">
              <h1 ref={heading} tabIndex={-1}>
                Автоматизации
              </h1>
              {chat ? (
                <button
                  type="button"
                  className="btn btn--primary"
                  ref={restore === null ? previous : undefined}
                  onClick={() => onOpen()}
                  disabled={!items || !!error}
                >
                  <Icon name="plus" size={18} />
                  Новый сценарий
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn--primary"
                  onClick={onCreateChat}
                  disabled={creating}
                >
                  <Icon name="chat" size={18} />
                  Создать чат
                </button>
              )}
            </div>
            {!chat ? (
              <p>
                {hasChats
                  ? "Выберите чат слева или создайте новый."
                  : "Создайте чат для первого сценария."}{" "}
                В нём появятся результаты запусков.
              </p>
            ) : error ? (
              <p role="alert" className="planner-error">
                {error}{" "}
                <button type="button" className="link" onClick={onRetry}>
                  Повторить
                </button>
              </p>
            ) : !rows ? (
              <p role="status">Загружаю сценарии…</p>
            ) : items?.length === 0 ? (
              <p>
                В этом чате пока нет сценариев. Начните с таймера или события, затем добавьте
                действие.
              </p>
            ) : (
              <>
                <div className="ae-filters">
                  <div className="ae-switch">
                    {["Все", "Черновики", "Включены"].map((label) => (
                      <button
                        type="button"
                        key={label}
                        aria-pressed={filter === label}
                        onClick={() => setFilter(label)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <label className="planner-search ae-search">
                    <Icon name="search" size={17} />
                    <input
                      ref={search}
                      type="search"
                      aria-label="Поиск сценариев"
                      placeholder="Найти сценарий"
                      value={query}
                      onChange={(event) => onQuery(event.currentTarget.value)}
                    />
                  </label>
                </div>
                {rows.length === 0 && (
                  <p role="status">Нет подходящих сценариев. Измените фильтр или запрос.</p>
                )}
                {rows.map((item) => (
                  <div key={item.automationId} className="planner-row">
                    <button
                      ref={restore === item.automationId ? previous : undefined}
                      type="button"
                      className="planner-open"
                      onClick={() => onOpen(item)}
                    >
                      <span className="planner-mark" data-state={item.state}>
                        <Icon name="automation" size={18} />
                      </span>
                      <span className="planner-name">
                        <strong>{item.title}</strong>
                        {item.currentVersion > 0 && <small>Версия {item.currentVersion}</small>}
                      </span>
                      <small className="ae-summary" data-state={item.state}>
                        {states[item.state]}
                        {item.draftId && item.currentVersion > 0 ? " · Есть черновик" : ""}
                      </small>
                      <Icon name="back" size={16} />
                    </button>
                  </div>
                ))}
              </>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
