/** @jsxImportSource react */
import type { QueueItem } from "@luna/protocol";
import type { QueueControl, QueueView } from "@luna/react";
import {
  memo,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Icon } from "./Icon.tsx";
import "./message-queue.css";

const sources = { desktop: "Desktop", orb: "Мини", tui: "Терминал", telegram: "Telegram" };

/** При смене действия фокус с исчезающей кнопки возвращается в поле ввода. */
export function useQueueButtonRef(field: RefObject<HTMLTextAreaElement | null>) {
  const button = useRef<HTMLButtonElement | null>(null);
  return useCallback(
    (node: HTMLButtonElement | null) => {
      if (!node && button.current === document.activeElement) field.current?.focus();
      button.current = node;
    },
    [field],
  );
}

interface Props {
  field: RefObject<HTMLTextAreaElement | null>;
  view: QueueView;
  busy: boolean;
  onAction: (action: QueueControl) => void;
  onNow?: (() => void) | undefined;
  disabled?: boolean;
  onRefresh?: (() => void) | undefined;
}

const Row = memo(function Row({
  expanded,
  afterRemove,
  index,
  item,
  onAction,
  disabled,
}: Pick<Props, "onAction" | "disabled"> & {
  item: QueueItem;
  index: number;
  expanded: boolean;
  afterRemove: RefObject<HTMLElement | null>;
}) {
  const [edit, setEdit] = useState<{ original: string; text: string; submitted?: boolean } | null>(
    null,
  );
  const [removing, setRemoving] = useState<string | null>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);

  const editor = useRef<HTMLDivElement>(null);
  const remove = removing === item.content;
  const cancelEdit = () => {
    restoreFocus.current = true;
    setEdit(null);
  };
  useLayoutEffect(() => {
    if (edit === null && !remove && restoreFocus.current) {
      restoreFocus.current = false;
      editButton.current?.focus();
    }
  }, [edit, remove]);
  useEffect(() => {
    if (!expanded) setRemoving(null);
  }, [expanded]);
  const conflict = edit !== null && edit.original !== item.content;
  useLayoutEffect(() => {
    if (!edit?.submitted || edit.text !== item.content || disabled) return;
    // Пока сервер сохранял, пользователь мог перейти к другому полю.
    restoreFocus.current =
      expanded &&
      (document.activeElement === document.body ||
        !!editor.current?.contains(document.activeElement));
    setEdit(null);
  }, [edit, item.content, disabled, expanded]);
  const save = () => {
    if (!edit?.text.trim() || edit.text === item.content || disabled || conflict) return;
    setEdit({ ...edit, submitted: true });
    onAction({ action: "edit", id: item.id, content: edit.text });
  };
  return (
    <li data-editing={!!edit || undefined} data-removing={remove || undefined}>
      <span className="mq-index" aria-hidden="true">
        {index + 1}
      </span>
      <div className="mq-entry">
        {(item.source !== "desktop" || item.attachments > 0 || item.now) && (
          <span className="mq-source">
            {sources[item.source]}
            {item.attachments > 0 && ` · Вложений — ${item.attachments}`}
            {item.now && " · Следующее"}
          </span>
        )}
        {!edit && <p className="mq-copy">{item.content || "Без текста"}</p>}
      </div>
      {edit === null && !remove && (
        <div className="mq-actions">
          <button
            type="button"
            disabled={disabled || item.now}
            title="Прервать текущий ответ и отправить это сообщение. Остальные останутся на паузе."
            onClick={() => onAction({ action: "now", id: item.id })}
          >
            Отправить сейчас
          </button>
          <button
            ref={editButton}
            type="button"
            disabled={disabled}
            onClick={() => setEdit({ original: item.content, text: item.content })}
          >
            Изменить
          </button>
          <button type="button" disabled={disabled} onClick={() => setRemoving(item.content)}>
            Удалить
          </button>
        </div>
      )}
      {edit && (
        <div ref={editor} className="mq-editor">
          {conflict && (
            <>
              <span role="alert">Сообщение в очереди изменилось. Ваш текст сохранён в поле.</span>
              <p className="mq-copy">{item.content}</p>
            </>
          )}
          <textarea
            // biome-ignore lint/a11y/noAutofocus: редактирование начинается по явному действию
            autoFocus
            aria-label="Текст сообщения в очереди"
            value={edit.text}
            disabled={disabled}
            onChange={(e) => setEdit({ original: edit.original, text: e.currentTarget.value })}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                cancelEdit();
              }
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                save();
              }
            }}
          />
          <div className="mq-actions">
            {conflict ? (
              <button
                type="button"
                disabled={disabled}
                onClick={() => setEdit({ ...edit, original: item.content, submitted: false })}
              >
                Продолжить с моим текстом
              </button>
            ) : (
              <button
                type="button"
                disabled={disabled || !edit.text.trim() || edit.text === item.content}
                onClick={save}
              >
                Сохранить
              </button>
            )}
            <button type="button" disabled={disabled} onClick={cancelEdit}>
              Отмена
            </button>
          </div>
        </div>
      )}
      {remove && (
        <div className="mq-actions">
          <span>Удалить сообщение?</span>
          <button
            type="button"
            disabled={disabled}
            onClick={() => {
              afterRemove.current?.focus();
              onAction({ action: "remove", id: item.id });
            }}
          >
            Да, удалить
          </button>
          <button
            // biome-ignore lint/a11y/noAutofocus: после запроса удаления фокусируем безопасное действие.
            autoFocus
            type="button"
            disabled={disabled}
            onClick={() => {
              restoreFocus.current = true;
              setRemoving(null);
            }}
          >
            Отмена
          </button>
        </div>
      )}
    </li>
  );
});

/** У панели, счётчика и действий черновика один снимок и одна подписка на чат. */
export function useQueuePanel(props: Props | null, mini = false) {
  const id = useId();
  const region = useRef<HTMLElement>(null);
  const focusPanel = useRef(false);
  const clearButton = useRef<HTMLButtonElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const queue = props?.view.queue;
  const session = queue?.items.length ? queue.sessionId : null;
  const [opened, setOpened] = useState<{ session: string; expanded: boolean } | null>(null);
  const [clear, setClear] = useState<readonly QueueItem[] | null>(null);
  const mounted = opened !== null && opened.session === session;
  const expanded = mounted && opened.expanded;
  // Список выше счётчика в DOM. При открытии с клавиатуры Tab должен вести к действиям.
  useLayoutEffect(() => {
    if (expanded && focusPanel.current) region.current?.focus();
    focusPanel.current = false;
  }, [expanded]);
  useEffect(() => {
    if (!mounted) {
      setOpened(null);
      setClear(null);
    }
  }, [mounted]);
  if (!props) return null;
  const { view, busy, onAction, disabled, onNow, onRefresh } = props;
  const { error, pending } = view;
  const items = queue?.items ?? [];
  const paused = queue?.paused;
  const locked = pending || !!disabled || !!view.stale;
  const toggle = () => {
    if (session === null) return;
    setClear(null);
    setOpened({ session, expanded: !expanded });
  };
  const badge = session !== null && (
    <button
      ref={button}
      type="button"
      className="mq-count"
      data-paused={paused || undefined}
      aria-expanded={expanded}
      aria-controls={mounted ? id : undefined}
      aria-live="polite"
      title={expanded ? "Свернуть очередь" : "Показать очередь"}
      onClick={(e) => {
        focusPanel.current = !expanded && e.detail === 0;
        toggle();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && expanded) {
          e.preventDefault();
          e.stopPropagation();
          toggle();
        }
      }}
    >
      <Icon name={paused ? "pause" : "memory"} size={17} />
      {paused ? "На паузе" : "В очереди"} · {items.length}
    </button>
  );
  const panel = mounted && (
    <section
      id={id}
      ref={region}
      tabIndex={-1}
      className="mq"
      hidden={!expanded}
      aria-label="Очередь сообщений"
      aria-busy={pending}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
        e.preventDefault();
        e.stopPropagation();
        toggle();
        button.current?.focus();
      }}
    >
      <div className="mq-line mq-heading">
        <strong>
          <Icon name="memory" size={17} />В очереди · {items.length}
        </strong>
        <div className="mq-actions">
          <button
            type="button"
            disabled={locked}
            onClick={() => onAction({ action: paused ? "resume" : "pause" })}
          >
            <Icon name={paused ? "play" : "pause"} size={15} />
            {paused ? "Возобновить" : "Пауза"}
          </button>
          <button ref={clearButton} type="button" disabled={locked} onClick={() => setClear(items)}>
            Очистить
          </button>
        </div>
      </div>
      {paused && <div role="status">{queue?.reason || "Очередь на паузе."}</div>}
      {clear === items && !view.stale && (
        <div className="mq-actions">
          <span>Удалить все сообщения из очереди?</span>
          <button
            type="button"
            disabled={locked}
            onClick={() => {
              props.field.current?.focus();
              setClear(null);
              onAction({ action: "clear" });
            }}
          >
            Да, очистить
          </button>
          <button
            type="button"
            disabled={locked}
            onClick={() => {
              setClear(null);
              clearButton.current?.focus();
            }}
          >
            Отмена
          </button>
        </div>
      )}
      <ol aria-label="Сообщения в очереди">
        {items.map((item, index) => (
          <Row
            key={item.id}
            expanded={expanded}
            afterRemove={items.length === 1 ? props.field : button}
            index={index}
            item={item}
            disabled={locked}
            onAction={onAction}
          />
        ))}
      </ol>
    </section>
  );
  const stopping = busy && items[0]?.now;
  const resumeEmpty = paused && !items.length;
  const strip =
    error || stopping || resumeEmpty || onNow || (mini && badge) ? (
      <div className="mq-strip">
        {error && (
          <div role="alert" className="mq-actions">
            {error}
            {onRefresh && (
              <button type="button" onClick={onRefresh} disabled={pending || disabled}>
                Обновить
              </button>
            )}
          </div>
        )}
        {stopping && <div role="status">Останавливаю текущий ответ…</div>}
        {resumeEmpty && (
          <div className="mq-actions">
            <span role="status">{queue?.reason || "Очередь на паузе."}</span>
            <button type="button" disabled={locked} onClick={() => onAction({ action: "resume" })}>
              Возобновить
            </button>
          </div>
        )}
        {onNow && queue?.mode === "interrupt" && (
          <span role="status">Новое сообщение прервёт ответ</span>
        )}
        {onNow && queue?.mode === "queue" && (
          <button
            type="button"
            className="mq-now"
            disabled={locked}
            title="Прервать текущий ответ и отправить текст из поля. Остальные сообщения останутся на паузе."
            onClick={onNow}
          >
            {items.length ? "Отправить черновик сейчас" : "Отправить сейчас"}
          </button>
        )}
        {mini && badge}
      </div>
    ) : null;
  return { panel, badge, strip };
}
