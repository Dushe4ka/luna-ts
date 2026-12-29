/** @jsxImportSource react */
import type { AutomationCard, UserQuestion } from "@luna/protocol";
import {
  type KeyboardEvent,
  type RefObject,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { cardKey } from "./Catalog.tsx";
import type { Draft } from "./Editor.tsx";
import { BlockIcon, Glyph } from "./Glyph.tsx";
import "./assistant-composer.css";

interface Props {
  draft: Draft;
  cards: AutomationCard[];
  input: RefObject<HTMLTextAreaElement | null>;
  scope: string | null;
  question: UserQuestion | undefined;
  text: string;
  setText: (text: string) => void;
  choices: string[];
  setChoices: (choices: string[]) => void;
  sending: boolean;
  staleQuestion: boolean;
  conflict: boolean;
  connectionLost: boolean;
  send: (message: string, keepText?: boolean) => void;
  stop: () => void;
  skip: () => void;
  openTools: () => void;
}

const maxLength = 8000;

type Idea = [
  label: string,
  icon: "file" | "clock" | "table" | "spark" | "bell" | "info",
  prompt?: string,
];

function ideas({ draft, scope, cards }: Props) {
  const { nodes } = draft.content.graph;
  const examples: Idea[] = [];
  if (!nodes.length) {
    if (
      cards.some((c) => c.type === "notify" && !c.unavailable && c.telegramUnavailable === false)
    ) {
      examples.push([
        "Пример с PDF и Telegram",
        "file",
        "Автоматизируй проверку новых PDF в папке «Договоры». Если сумма превышает 500 000 рублей, отправляй мне уведомление в Telegram.",
      ]);
    }
    examples.push(
      ["Уведомляй меня о новых PDF в папке", "bell"],
      ["Напоминай о планёрке по будням в 9 утра", "clock"],
      ["Записывай ответы из формы в таблицу", "table"],
    );
    return examples;
  }
  if (scope)
    examples.push(
      ["Объясни выбранный шаг", "info"],
      ["Добавь обработку ошибки для выбранного шага", "spark"],
    );
  if (nodes.some((n) => n.type === "read")) examples.push(["Добавь распознавание сканов", "file"]);
  examples.push(["Добавь паузу на 5 минут", "clock"], ["Добавь уведомление в Luna", "bell"]);
  if (!scope) examples.push(["Объясни схему", "info"]);
  return examples;
}

function AvailableBlocks({ cards, back }: { cards: AutomationCard[]; back: () => void }) {
  const [query, setQuery] = useState("");
  const term = query.trim().toLowerCase();
  const matches = cards.filter(
    (card) =>
      !card.unavailable &&
      [card.title, card.category, card.type].join(" ").toLowerCase().includes(term),
  );
  return (
    <div className="ae-assist-catalog">
      <button type="button" onClick={back} aria-label="Назад к действиям">
        <Glyph name="back" size={16} />
        Доступные блоки
      </button>
      <input
        type="search"
        aria-label="Поиск доступных блоков"
        placeholder="Название или категория"
        value={query}
        onInput={(e) => setQuery(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && query && !e.nativeEvent.isComposing) {
            e.preventDefault();
            e.stopPropagation();
            setQuery("");
          }
        }}
      />
      <ul aria-label="Блоки каталога">
        {matches.map((card) => (
          <li key={cardKey(card)}>
            <BlockIcon type={card.type} category={card.category} size={16} />
            <span>
              {card.title}
              <small>
                {card.category}
                {card.requires.length > 0 && ` · ${card.requires.join(", ")}`}
              </small>
            </span>
          </li>
        ))}
      </ul>
      {!matches.length && <small role="status">Нет доступных блоков по этому запросу.</small>}
    </div>
  );
}

function ComposerMenu(props: Props) {
  const { cards, input, text, setText, openTools, staleQuestion, conflict } = props;
  const [menu, setMenu] = useState<"actions" | "catalog" | null>(null);
  const wrapper = useRef<HTMLElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const menuId = useId();
  useLayoutEffect(() => {
    if (!menu) return;
    const target = menu === "catalog" ? "input" : "button";
    popup.current?.querySelector<HTMLElement>(target)?.focus();
    function outside(event: Event) {
      if (!wrapper.current?.contains(event.target as Node)) setMenu(null);
    }
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [menu]);

  function keydown(e: KeyboardEvent) {
    if (e.nativeEvent.isComposing) return;
    if (!menu) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMenu("actions");
      }
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      setMenu(null);
      input.current?.focus();
      return;
    }
    if (menu !== "actions" || !popup.current) return;
    const buttons = [...popup.current.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
    const index = e.target instanceof HTMLButtonElement ? buttons.indexOf(e.target) : -1;
    const moves: Record<string, number> = {
      ArrowDown: index + 1,
      ArrowUp: index > 0 ? index - 1 : -1,
      Home: 0,
      End: -1,
    };
    const next = moves[e.key];
    if (next === undefined || !buttons.length) return;
    e.preventDefault();
    buttons.at(next % buttons.length)?.focus();
  }

  function insert(example: string) {
    setText(text.trim() ? `${text}\n${example}` : example);
    setMenu(null);
    input.current?.focus();
  }

  return (
    <section
      ref={wrapper}
      className="ae-assist-more"
      aria-label="Меню помощника"
      onKeyDown={keydown}
    >
      <button
        type="button"
        aria-label="Действия и примеры"
        title="Действия и примеры"
        aria-expanded={!!menu}
        aria-controls={menu ? menuId : undefined}
        onClick={() => setMenu(menu ? null : "actions")}
      >
        <Glyph name={menu ? "close" : "plus"} size={21} />
      </button>
      {menu && (
        <div className="ae-assist-menu" id={menuId} ref={popup} tabIndex={-1}>
          {menu === "catalog" ? (
            <AvailableBlocks cards={cards} back={() => setMenu("actions")} />
          ) : (
            <>
              <button type="button" onClick={() => setMenu("catalog")}>
                <Glyph name="plugin" size={16} />
                Доступные блоки
              </button>
              <button
                type="button"
                onClick={() => {
                  setMenu(null);
                  openTools();
                }}
              >
                <Glyph name="settings" size={16} />
                Локальные инструменты
              </button>
              {ideas(props).map(([label, icon, prompt]) => (
                <button
                  type="button"
                  key={label}
                  disabled={staleQuestion || conflict}
                  onClick={() => insert(prompt ?? label)}
                >
                  <Glyph name={icon} size={16} />
                  {label}
                </button>
              ))}
            </>
          )}
        </div>
      )}
    </section>
  );
}

export function AssistantComposer(props: Props) {
  const {
    input,
    question,
    text,
    setText,
    choices,
    setChoices,
    sending,
    staleQuestion,
    conflict,
    send,
    stop,
    skip,
  } = props;
  const active = sending || staleQuestion ? undefined : question;
  const offline = !!active && props.cards.some((c) => c.type === "notify" && c.telegramUnavailable);
  const options =
    active?.options.filter(
      (option) => !offline || !/^(?:в\s+)?(?:telegram|телеграм(?:м)?|тг)$/iu.test(option),
    ) ?? [];
  const answer = [
    ...(active?.multiple ? choices.filter((choice) => options.includes(choice)) : []),
    text.trim(),
  ]
    .filter(Boolean)
    .join(", ");
  const tooLong = answer.length > maxLength;
  const disabled = !answer || tooLong || conflict || props.connectionLost || staleQuestion;
  const questionId = useId();
  const [firstFocus, setFirstFocus] = useState(true);

  return (
    <div className="ae-assist-footer">
      {active && (
        <fieldset className="ae-assist-replies" aria-labelledby={questionId}>
          <div id={questionId} className="ae-assist-question">
            {active.question}
          </div>
          {options.map((option) => {
            const checked = choices.includes(option);
            return (
              <button
                type="button"
                key={option}
                className="ae-assist-option"
                disabled={conflict}
                aria-disabled={(!active.multiple && props.connectionLost) || undefined}
                aria-pressed={active.multiple ? checked : undefined}
                onClick={() => {
                  if (!active.multiple && props.connectionLost) return;
                  if (!active.multiple) send(option, true);
                  else
                    setChoices(
                      checked ? choices.filter((v) => v !== option) : [...choices, option],
                    );
                }}
              >
                {active.multiple ? (
                  <span className="ae-assist-box" aria-hidden="true">
                    {checked && <Glyph name="check" size={14} />}
                  </span>
                ) : /^(в )?telegram$/i.test(option) ? (
                  <Glyph name="send" size={16} />
                ) : /^(в )?(чат )?luna$/i.test(option) ? (
                  <Glyph name="chat" size={16} />
                ) : null}
                {option}
              </button>
            );
          })}
          <button type="button" className="ae-assist-skip" title="Пропустить вопрос" onClick={skip}>
            Пропустить
          </button>
        </fieldset>
      )}
      {tooLong && <small role="alert">Сократите ответ до 8 000 символов.</small>}
      <div className="ae-assist-compose">
        <ComposerMenu {...props} />
        <textarea
          ref={input}
          aria-label={active ? "Свой ответ" : "Сообщение Луне"}
          aria-describedby={active ? questionId : undefined}
          aria-invalid={tooLong}
          data-first-focus={firstFocus || undefined}
          onBlur={() => setFirstFocus(false)}
          rows={1}
          placeholder={sending ? "Следующее сообщение…" : active ? "Свой ответ…" : "Напишите Луне…"}
          maxLength={maxLength}
          readOnly={staleQuestion && !sending}
          value={text}
          onInput={(e) => setText(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (!sending && !disabled && !e.repeat) send(answer);
            }
          }}
        />
        <button
          type="button"
          className="ae-assist-send"
          aria-label={sending ? "Остановить запрос" : "Отправить"}
          disabled={!sending && disabled}
          onClick={() => (sending ? stop() : send(answer))}
        >
          <Glyph name={sending ? "stop" : "send"} size={19} />
        </button>
      </div>
    </div>
  );
}
