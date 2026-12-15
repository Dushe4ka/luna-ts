/** @jsxImportSource react */
import { useRef, useState } from "react";
import type { OrbAction, OrbStatus, QuickProps } from "../../../shared/orb.ts";
import { Icon } from "../components/Icon.tsx";
import { Markdown } from "../components/Markdown.tsx";
import "./QuickPanel.css";

const statuses: Record<OrbStatus, string> = {
  idle: "В покое",
  working: "Работает",
  waiting: "Ждёт вас",
  done: "Готово",
  error: "Ошибка",
  paused: "На паузе",
};

const paths = {
  spark: "M10 3Q10 12 2 13Q10 14 10 22Q11 14 19 13Q11 12 10 3M19 2v6m-3-3h6",
  send: "M12 20V4M5 11l7-7 7 7",
  attach: "M20 11 11 20A6 6 0 0 1 3 12L13 2a4 4 0 0 1 6 6L9 18a2 2 0 0 1-3-3l9-9",
  mic: "M9 5a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0z M5 10v1a7 7 0 0 0 14 0v-1 M12 18v4m-4 0h8",
};

function Glyph({ name }: { name: keyof typeof paths }) {
  return (
    <svg
      aria-hidden="true"
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}

const textTools = [
  ["Перевести", "Переведи на английский"],
  ["Сократить", "Сократи до трёх предложений"],
  ["Объяснить", "Объясни простыми словами"],
] as const;
const fileTools = [
  ["Итоги", "Подведи итоги встречи"],
  ["Задачи", "Выдели задачи и сроки"],
  ["Перевести", "Переведи заметки на английский"],
] as const;

// Мост открытия внешних ссылок доступен только основному окну.
// Здесь по клику показываем адрес для ручного копирования.
function Answer({ text, streaming }: { text: string; streaming: boolean }) {
  const [url, setUrl] = useState("");
  return (
    <div className="oq-answer" aria-live="polite">
      <Markdown text={text} streaming={streaming} onLink={setUrl} />
      {url && (
        <div className="oq-link">
          <input
            aria-label="Адрес ссылки"
            readOnly
            value={url}
            onFocus={(e) => e.currentTarget.select()}
          />
          <button type="button" aria-label="Скрыть адрес" onClick={() => setUrl("")}>
            <Icon name="close" />
          </button>
        </div>
      )}
    </div>
  );
}

export function QuickPanel(props: QuickProps) {
  const { prefs, status, view, text, onText, file, answer, micAvailable, preview, onAction } =
    props;
  const [tools, setTools] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const menu = view === "menu";
  const paused = status === "paused";
  const busy = status === "working" || status === "waiting";
  const mic = prefs.mic && micAvailable;
  const listening = mic && props.listening;
  const canSend = !busy && !paused && !listening && Boolean(text.trim() || file);
  const shortcuts = !listening && status === "idle" && (tools || !!file);
  function button(action: OrbAction, label: string) {
    return (
      <button type="button" data-action={action} onClick={() => onAction(action)}>
        {label}
      </button>
    );
  }

  const close = (
    <button
      type="button"
      aria-label="Свернуть панель"
      title="Свернуть панель · Esc"
      onClick={() => onAction("close")}
    >
      <Icon name="close" />
    </button>
  );

  const shell = {
    className: "orb-quick",
    "data-theme": "dark",
    "data-status": status,
    "data-animate": prefs.motion && prefs.intensity > 0,
    style: {
      width: menu ? 264 : prefs.width,
      maxHeight: preview ? `min(${prefs.height}px, 100dvh)` : prefs.height,
    },
  };

  if (menu) {
    return (
      <section {...shell} aria-label="Меню Луны" data-view="menu">
        <div className="oq-head">
          <strong>Луна</strong>
          <span>{statuses[status]}</span>
          {close}
        </div>
        {button("history", "Память и задачи")}
        {button("input", "Написать текстом")}
        {button("settings", "Настройки")}
        <hr />
        {button("pause", paused ? "Возобновить быстрые запросы" : "Приостановить быстрые запросы")}
        {button("window", "Открыть окно ↗")}
        {button("quit", "Выйти из Луны")}
      </section>
    );
  }

  return (
    <section {...shell} aria-label="Быстрая панель" data-view="input">
      <div className="oq-head">
        <strong>Luna</strong>
        <span aria-live="polite">{listening ? "Слушаю" : statuses[status]}</span>
        {answer && !paused && (
          <button
            type="button"
            data-action="copy"
            aria-label="Копировать"
            title="Копировать ответ"
            onClick={() => onAction("copy")}
          >
            <Icon name="copy" />
          </button>
        )}
        {answer && !paused && !busy && (
          <button
            type="button"
            data-action="new"
            aria-label="Новый запрос"
            title="Новый запрос"
            onClick={() => onAction("new")}
          >
            <Icon name="plus" />
          </button>
        )}
        <button
          type="button"
          aria-label="Меню Луны"
          title="Меню Луны"
          onClick={() => onAction("menu")}
        >
          •••
        </button>
        {close}
      </div>
      {listening && (
        <div className="oq-wave" aria-hidden="true">
          {[6, 12, 8, 16, 24, 14, 30, 18, 32, 22, 34, 20, 28, 10, 19, 14, 6].map(
            (height, index) => (
              <span
                key={`${height}-${index < 8 ? "left" : "right"}`}
                style={{ height, animationDelay: `-${index * 73}ms` }}
              />
            ),
          )}
        </div>
      )}
      {answer && <Answer text={answer} streaming={status === "working"} />}
      {(status === "waiting" || paused) && (
        <div className="oq-row">
          {paused && button("pause", "Возобновить быстрые запросы")}
          {status === "waiting" && button("window", "Открыть окно ↗")}
        </div>
      )}
      {file && (
        <div className="oq-file">
          <Glyph name="attach" />
          <span title={file}>{file}</span>
          <button type="button" aria-label="Убрать файл" onClick={() => onAction("remove")}>
            <Icon name="close" />
          </button>
        </div>
      )}
      {shortcuts && (
        <div className="oq-row">
          {(file ? fileTools : textTools).map(([label, prompt]) => (
            <button
              key={label}
              type="button"
              onClick={() => {
                onText(text ? `${prompt}:\n${text}` : prompt);
                setTools(false);
                if (!preview) field.current?.focus();
              }}
            >
              {label}
            </button>
          ))}
          {!file && button("paste", "Из буфера")}
        </div>
      )}
      <div className="oq-prompt">
        <button
          type="button"
          aria-label="Прикрепить файл"
          title="Прикрепить файл"
          onClick={() => onAction("attach")}
        >
          <Glyph name="attach" />
        </button>
        {!file && status === "idle" && !listening && (
          <button
            type="button"
            aria-expanded={tools}
            aria-label="Быстрые действия"
            title="Быстрые действия"
            onClick={() => setTools(!tools)}
          >
            <Glyph name="spark" />
          </button>
        )}
        <textarea
          ref={field}
          aria-label="Сообщение для Luna"
          placeholder={answer ? "Уточнить…" : "Спросите Луну…"}
          rows={prefs.rows}
          value={text}
          // biome-ignore lint/a11y/noAutofocus: пользователь явно открыл быстрый ввод.
          autoFocus={!preview}
          onChange={(e) => onText(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
            e.preventDefault();
            if (canSend && !e.repeat) onAction("send");
          }}
        />
        {mic && (
          <button
            type="button"
            data-action="mic"
            aria-pressed={!!listening}
            aria-label={listening ? "Остановить диктовку" : "Начать диктовку"}
            title={listening ? "Остановить диктовку" : "Начать диктовку"}
            disabled={paused && !listening}
            onClick={() => onAction("mic")}
          >
            {listening ? <Icon name="stop" /> : <Glyph name="mic" />}
          </button>
        )}
        {busy ? (
          <button
            type="button"
            data-action="stop"
            aria-label="Остановить запрос"
            title="Остановить запрос"
            onClick={() => onAction("stop")}
          >
            <Icon name="stop" />
          </button>
        ) : (
          <button
            type="button"
            data-action="send"
            aria-label="Отправить"
            title="Отправить · Enter"
            disabled={!canSend}
            onClick={() => onAction("send")}
          >
            <Glyph name="send" />
          </button>
        )}
      </div>
    </section>
  );
}
