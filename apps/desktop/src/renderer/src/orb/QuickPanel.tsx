/** @jsxImportSource react */
import { type ReactNode, useRef, useState } from "react";
import {
  MAIN_AUTHOR,
  type OrbAction,
  type OrbStatus,
  type QuickProps,
} from "../../../shared/orb.ts";
import { MaterialDetails } from "../components/AttachmentCards.tsx";
import {
  AttachmentGroup,
  FilePreviewButton,
  FileThumbnail,
} from "../components/AttachmentGroup.tsx";
import { Icon } from "../components/Icon.tsx";
import { Markdown } from "../components/Markdown.tsx";
import { useQueueButtonRef, useQueuePanel } from "../components/MessageQueue.tsx";
import { ViewedFiles } from "../components/SourceLink.tsx";
import { OrbName, OrbProfilePicker } from "./OrbProfilePicker.tsx";
import "./QuickPanel.css";

export const orbStatusLabel: Record<OrbStatus, string> = {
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
function Answer({
  text,
  streaming,
  citations,
  viewedSources,
  onSource,
}: { text: string; streaming: boolean } & Pick<
  QuickProps,
  "citations" | "viewedSources" | "onSource"
>) {
  const [url, setUrl] = useState("");
  return (
    <div className="oq-answer" aria-live="polite">
      <Markdown
        text={text}
        citations={citations}
        onSource={onSource}
        streaming={streaming}
        onLink={setUrl}
      />
      {!streaming && (
        <ViewedFiles files={viewedSources} open={onSource} additional={!!citations?.length} />
      )}
      {url && (
        <div className="oq-link">
          <input
            aria-label="Адрес ссылки"
            readOnly
            value={url}
            onFocus={(e) => e.currentTarget.select()}
          />
          <button
            type="button"
            aria-label="Скрыть адрес"
            title="Скрыть адрес"
            onClick={() => setUrl("")}
          >
            <Icon name="close" />
          </button>
        </div>
      )}
    </div>
  );
}

// У двух вставленных снимков часто одно и то же имя image.png.
const fileIds = new WeakMap<File, string>();
function fileId(file: File) {
  let id = fileIds.get(file);
  if (!id) {
    id = crypto.randomUUID();
    fileIds.set(file, id);
  }
  return id;
}

export function QuickPanel(props: QuickProps & { recovery?: ReactNode }) {
  const { prefs, status, view, text, onText, files, answer, micAvailable, preview, onAction } =
    props;
  const [tools, setTools] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const queueButton = useQueueButtonRef(field);
  const menu = view === "menu";
  const paused = status === "paused";
  const busy = status === "working" || status === "waiting";
  const lead = props.speakers?.lead ?? MAIN_AUTHOR;
  const author = answer && status !== "error" ? props.speakers?.author : undefined;
  const different =
    author &&
    (author.ref.id !== lead.ref.id ||
      author.ref.scope !== lead.ref.scope ||
      author.name !== lead.name ||
      author.avatar !== lead.avatar);
  const picker = (
    <OrbProfilePicker
      key={String(props.panelVisible)}
      lead={lead}
      disabled={busy || paused || !!preview}
      load={props.onProfiles}
      openChat={() => onAction("history")}
      focusInput={() => field.current?.focus()}
    />
  );
  const mic = prefs.mic && micAvailable;
  const listening = mic && props.listening;
  const previous = different && !busy && !paused && !listening;
  const attachments = files.map((file) => ({
    key: fileId(file),
    name: file.name,
    size: file.size,
    file,
  }));
  const hasFiles = attachments.length > 0;
  const queue = props.queue?.queue;
  const queueing = !!props.queue && (busy || !!queue?.items.length || queue?.paused);
  const waitingForMode = queueing && (!queue || props.queue?.stale);
  const canSend =
    (!busy || !!queue) &&
    !waitingForMode &&
    !props.sending &&
    !props.queue?.pending &&
    !paused &&
    !listening &&
    Boolean(text.trim() || hasFiles);
  const label =
    queueing && !waitingForMode && queue
      ? queue?.mode === "interrupt"
        ? "Прерывать и отправлять"
        : "В очередь"
      : "Отправить";
  const controls = useQueuePanel(
    props.queue && props.onQueue && !paused && !menu
      ? {
          field,
          view: props.queue,
          busy,
          onAction: props.onQueue,
          onRefresh: props.onRefreshQueue,
          onNow: queueing && canSend ? () => onAction("now") : undefined,
        }
      : null,
    true,
  );
  const shortcuts = !listening && status === "idle" && (tools || hasFiles);
  function button(action: OrbAction, label: string) {
    return (
      <button type="button" data-action={action} onClick={() => onAction(action)}>
        {label}
      </button>
    );
  }

  const close = (
    <button type="button" aria-label="Свернуть панель" onClick={() => onAction("close")}>
      <Icon name="close" />
      <span aria-hidden="true" className="oq-tip">
        Свернуть панель · Esc
      </span>
    </button>
  );

  const shell = {
    className: "orb-quick",
    "data-theme": "dark",
    "data-status": status,
    "data-animate": prefs.motion && prefs.intensity > 0,
    style: {
      "--quick-height": `${prefs.height}px`,
      width: menu ? 264 : prefs.width,
      maxHeight: preview ? `min(${prefs.height}px, 100dvh)` : prefs.height,
    },
  };

  if (menu) {
    return (
      <section {...shell} aria-label="Меню Луны" data-view="menu">
        <div className="oq-head">
          <strong>Луна</strong>
          <span>{orbStatusLabel[status]}</span>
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
        {!different && <strong>Luna</strong>}
        {different && (
          <div className="oq-author" title={author.name}>
            {previous && <small>Прошлый ответ</small>}
            <OrbName person={author} />
          </div>
        )}
        {!previous && (
          <span aria-live="polite">{listening ? "Слушаю" : orbStatusLabel[status]}</span>
        )}
        {!different && picker}
        {answer && !paused && (
          <button
            type="button"
            data-action="copy"
            aria-label="Копировать"
            onClick={() => onAction("copy")}
          >
            <Icon name="copy" />
            <span aria-hidden="true" className="oq-tip">
              Копировать ответ
            </span>
          </button>
        )}
        {answer && !paused && !busy && (
          <button
            type="button"
            data-action="new"
            aria-label="Новый запрос"
            onClick={() => onAction("new")}
          >
            <Icon name="plus" />
            <span aria-hidden="true" className="oq-tip">
              Новый запрос
            </span>
          </button>
        )}
        <button type="button" aria-label="Меню Луны" onClick={() => onAction("menu")}>
          •••
          <span aria-hidden="true" className="oq-tip">
            Меню Луны
          </span>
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
      {answer && (
        <Answer
          text={answer}
          viewedSources={props.viewedSources}
          citations={props.citations}
          onSource={props.onSource}
          streaming={status === "working"}
        />
      )}
      {(status === "waiting" || paused) && (
        <div className="oq-row">
          {paused && button("pause", "Возобновить быстрые запросы")}
          {status === "waiting" && button("window", "Открыть окно ↗")}
        </div>
      )}
      {hasFiles && (
        <AttachmentGroup files={attachments} label="Вложения">
          {attachments.map(({ key, name, size, file }, index) => (
            <li key={key} className="oq-file">
              <FilePreviewButton name={name} size={size} file={file} title={name}>
                <FileThumbnail name={name} file={file} />
                <MaterialDetails compact name={name} size={size} />
              </FilePreviewButton>
              <button
                type="button"
                className="btn btn--small material__remove"
                title={`Убрать ${name}`}
                aria-label={`Убрать файл ${name}`}
                onClick={(event) => {
                  const row = event.currentTarget.parentElement;
                  const next = row?.nextElementSibling ?? row?.previousElementSibling;
                  (
                    next?.querySelector<HTMLButtonElement>(".material__remove") ?? field.current
                  )?.focus();
                  onAction("remove", index);
                }}
              >
                <Icon name="close" size={16} />
              </button>
            </li>
          ))}
        </AttachmentGroup>
      )}
      {shortcuts && (
        <div className="oq-row">
          {(hasFiles ? fileTools : textTools).map(([label, prompt]) => (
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
          {!hasFiles && button("paste", "Из буфера")}
        </div>
      )}
      {different && (
        <div className="oq-next">
          <span>Ответит</span>
          {picker}
        </div>
      )}
      {props.recovery}
      {controls?.panel}
      {controls?.strip}
      <div className="oq-prompt">
        <button
          type="button"
          aria-label="Прикрепить файл"
          title="Прикрепить файл"
          onClick={() => onAction("attach")}
        >
          <Glyph name="attach" />
        </button>
        {!hasFiles && !queueing && status === "idle" && !listening && (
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
          placeholder="Спросите Луну…"
          rows={prefs.rows}
          value={text}
          // biome-ignore lint/a11y/noAutofocus: пользователь явно открыл быстрый ввод.
          autoFocus={!preview}
          onChange={(e) => onText(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229)
              return;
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
        {/* Нажатие и отпускание клавиши должны относиться к одному действию. */}
        {busy && !canSend ? (
          <button
            key="stop"
            ref={queueButton}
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
            key={label}
            ref={queueButton}
            type="button"
            data-action="send"
            aria-label={label}
            title={`${label} · Enter`}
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
