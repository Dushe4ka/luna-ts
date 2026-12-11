/** @jsxImportSource react */
// Поле ввода задачи: Enter — отправить, Shift+Enter — перенос; «/» — команды, «@» — файлы;
// над полем — бейджи доступа и модели, под ним — «Офлайн», если он включён. Во время хода —
// «Стоп».
import type { CommandResultWire, LunaClient } from "@luna/client";
import { readable } from "@luna/react";
import {
  type ChangeEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { accessLabel } from "../lib/access.ts";
import {
  type AccessLevel,
  type AccessScope,
  accessCommand,
  allowedWhileBusy,
  commandName,
  matchCommands,
  mentionAt,
  raisesAccess,
  SCOPE_LABELS,
  scopeOf,
  useCommands,
  useTaskState,
} from "../state/commands.ts";
import { NARROW_QUERY, useMediaQuery } from "../state/media.ts";
import { rememberTitle } from "../state/pending-titles.ts";
import { type TaskStatus, WORKING_STATUSES } from "../state/projects.ts";
import type { SessionApi } from "../state/session.ts";
import { AccessBadge } from "./AccessBadge.tsx";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { FullAccessDialog } from "./FullAccessDialog.tsx";
import { Icon } from "./Icon.tsx";
import { ModelPicker } from "./ModelPicker.tsx";
import { StatusLine } from "./StatusLine.tsx";

/** Пауза перед запросом файлов для «@», мс: не спрашивать на каждую букву. */
export const FILES_DEBOUNCE_MS = 150;

/** Подсказка: повысить уровень посреди хода нельзя (сервер разрешает только понижение). */
export const RAISE_LATER = "Повысить доступ можно после ответа.";
export const WAIT_ANSWER = "Дождитесь окончания ответа.";
export const WINDOW_ONLY = "Эта команда работает только в терминале.";
/** Подсказка в пустом поле; в узком окне — короче, чтобы не переносилась. */
export const PLACEHOLDER = "Напишите задачу… / — команды, @ — файл";
export const PLACEHOLDER_SHORT = "Напишите задачу…";

/** Лента ещё загружается: текст остаётся в поле, отправить можно следующим Enter. */
export const NOT_READY = "Лента ещё загружается — отправьте чуть позже.";

/** Диалог «Полного доступа»: область заранее и текст отмены (ответ сервера на `/access full`). */
interface FullAsk {
  scope: AccessScope;
  cancelled: string | null;
}

export interface ComposerProps {
  /** `null` — связь потеряна: поле недоступно. */
  client: LunaClient | null;
  session: SessionApi;
  sessionId: string;
  workdir: string;
  /** Папка пропала: только история. */
  readOnly: boolean;
  status: TaskStatus | null;
  listFiles: (workdir: string, prefix: string) => Promise<string[]>;
  /** Пауза перед `listFiles`, мс (тесты укорачивают). */
  debounceMs?: number;
}

interface Option {
  value: string;
  label: string;
  hint?: string;
}

/** Открытый список подсказок: что заменить в тексте при выборе. */
interface Popup {
  kind: "commands" | "files";
  options: Option[];
  /** Заменяемый кусок текста `[from, to)`. */
  from: number;
  to: number;
}

/** Ответ команды, который ждёт выбора варианта. */
interface Note {
  level: "info" | "error";
  lines: string[];
  choice: { title: string; options: [string, string][]; resubmit: string } | null;
}

export function Composer({
  client,
  session,
  sessionId,
  workdir,
  readOnly,
  status,
  listFiles,
  debounceMs = FILES_DEBOUNCE_MS,
}: ComposerProps) {
  const { view, send, cancel } = session;
  const working = view.busy || (status !== null && WORKING_STATUSES.has(status));
  // конец хода и смена статуса — повод перечитать модель, доступ и расход
  const { state, reload } = useTaskState(
    client,
    sessionId,
    workdir,
    readOnly,
    `${status}:${view.busy}`,
  );
  const commands = useCommands(client, workdir);
  const compact = useMediaQuery(NARROW_QUERY);

  const [text, setText] = useState("");
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  /** Текст, для которого список закрыли Esc: до следующей правки не открывается. */
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [files, setFiles] = useState<{ from: number; query: string; list: string[] } | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const [note, setNote] = useState<Note | null>(null);
  const [modelChoice, setModelChoice] = useState<CommandResultWire["choice"]>(null);
  const [fullAsk, setFullAsk] = useState<FullAsk | null>(null);
  const [confirm, setConfirm] = useState<CommandResultWire["confirm"]>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const modelButton = useRef<HTMLButtonElement>(null);
  const nextCaret = useRef<number | null>(null);
  const listId = useId();
  const reasonId = useId();

  const reason =
    client === null
      ? "Нет связи с Luna — писать можно после переподключения."
      : readOnly
        ? "Папка проекта не найдена — задача открыта только для чтения."
        : null;
  const disabled = reason !== null;

  // ---------- подсказки ----------

  const mention = mentionAt(text, caret);
  const mentionFrom = mention?.start ?? null;
  const mentionQuery = mention?.query ?? null;

  useEffect(() => {
    if (mentionFrom === null || mentionQuery === null || disabled) return;
    let alive = true;
    const timer = setTimeout(() => {
      listFiles(workdir, mentionQuery).then(
        (list) => {
          if (alive) setFiles({ from: mentionFrom, query: mentionQuery, list });
        },
        () => {
          if (alive) setFiles({ from: mentionFrom, query: mentionQuery, list: [] });
        },
      );
    }, debounceMs);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [mentionFrom, mentionQuery, workdir, listFiles, debounceMs, disabled]);

  let popup: Popup | null = null;
  const matched = matchCommands(text, commands);
  if (matched.length > 0 && !(matched.length === 1 && matched[0]?.name === text)) {
    popup = {
      kind: "commands",
      options: matched.map((c) => ({ value: c.name, label: c.name, hint: c.help })),
      from: 0,
      to: text.length,
    };
  } else if (
    mention !== null &&
    files !== null &&
    files.from === mention.start &&
    files.query === mention.query &&
    files.list.length > 0
  ) {
    popup = {
      kind: "files",
      options: files.list.map((path) => ({ value: path, label: path })),
      from: mention.start,
      to: caret,
    };
  }
  if (dismissed === text || disabled) popup = null;
  const shownActive = popup === null ? 0 : Math.min(active, popup.options.length - 1);
  const popupKey =
    popup === null ? "" : `${popup.kind}:${popup.options.map((o) => o.value).join("|")}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: новый список — выделение снова на первом
  useEffect(() => setActive(0), [popupKey]);

  // каретка после вставки подсказки
  useLayoutEffect(() => {
    const at = nextCaret.current;
    if (at === null || field.current === null) return;
    nextCaret.current = null;
    field.current.setSelectionRange(at, at);
  });

  const edit = (value: string, at: number) => {
    setText(value);
    setCaret(at);
  };

  const accept = (current: Popup, index: number) => {
    const option = current.options[index];
    if (option === undefined) return;
    const insert = current.kind === "commands" ? `${option.value} ` : `@${option.value} `;
    const before = current.kind === "commands" ? "" : text.slice(0, current.from);
    const value = before + insert + text.slice(current.to);
    const at = before.length + insert.length;
    nextCaret.current = at;
    edit(value, at);
    setFiles(null);
    field.current?.focus();
  };

  // ---------- команды и доступ ----------

  /**
   * Выполнить команду. `access` — смена уровня бейджем или диалогом: вместо ответа сервера
   * (он по-английски) — русская строка.
   */
  const run = useCallback(
    async (line: string, access?: { level: AccessLevel; scope: AccessScope }) => {
      if (client === null) return;
      const modelCommand = line === "/model" || line.startsWith("/model ");
      setNote(null);
      if (modelCommand) setModelChoice(null);
      let result: CommandResultWire;
      try {
        result = await client.runCommand(sessionId, line, workdir);
      } catch (err) {
        setNote({
          level: "error",
          lines: [readable(err instanceof Error ? err : String(err))],
          choice: null,
        });
        return;
      }
      const failed = result.notices.filter((n) => n.level === "error").map((n) => n.text);
      let lines = [...result.notices.map((n) => n.text), result.text].filter((t) => t !== "");
      if (access !== undefined) {
        lines =
          failed.length > 0
            ? failed
            : [`Доступ: ${accessLabel(access.level)} (${SCOPE_LABELS[access.scope]})`];
      }
      if (result.confirm?.resubmit.startsWith("/access full")) {
        setFullAsk({
          scope: scopeOf(result.confirm.resubmit),
          cancelled: result.confirm.cancelled,
        });
      } else if (result.confirm !== null) {
        setConfirm(result.confirm);
      }
      if (modelCommand) {
        if (result.choice !== null) setModelChoice(result.choice);
        if (failed.length > 0) setNote({ level: "error", lines: failed, choice: null });
      } else if (lines.length > 0 || result.choice !== null) {
        setNote({
          level: access !== undefined && failed.length > 0 ? "error" : "info",
          lines,
          choice: result.choice,
        });
      }
      if (result.prompt) {
        await send(result.prompt, {
          echo: false,
          reloadAfter: result.effects.reload_after_turn === true,
        });
      }
      reload();
    },
    [client, sessionId, workdir, send, reload],
  );

  const pickLevel = (level: AccessLevel) => {
    setHint(null);
    if (working && raisesAccess(state?.access ?? null, level)) {
      setHint(RAISE_LATER);
      return;
    }
    if (level === "full") {
      setFullAsk({ scope: "task", cancelled: null });
      return;
    }
    void run(accessCommand(level), { level, scope: "task" });
  };

  const enableFull = (scope: AccessScope) => {
    setFullAsk(null);
    if (working) {
      setHint(RAISE_LATER);
      return;
    }
    void run(accessCommand("full", scope), { level: "full", scope });
  };

  const cancelFull = () => {
    const cancelled = fullAsk?.cancelled ?? null;
    setFullAsk(null);
    if (cancelled !== null && cancelled !== "") {
      setNote({ level: "info", lines: [cancelled], choice: null });
    }
  };

  // ход закончился — подсказка про «после ответа» больше не нужна
  useEffect(() => {
    if (!working) setHint((h) => (h === RAISE_LATER || h === WAIT_ANSWER ? null : h));
  }, [working]);

  // лента готова — подсказка «ещё загружается» больше не нужна
  useEffect(() => {
    if (session.live) setHint((h) => (h === NOT_READY ? null : h));
  }, [session.live]);

  // ---------- отправка ----------

  const submit = () => {
    if (disabled) return;
    const line = text.trim();
    if (line === "") return;
    setModelChoice(null);
    setHint(null);
    if (line.startsWith("/")) {
      const name = commandName(line);
      if (commands.some((c) => c.name === name && c.kind === "ui")) {
        setNote({ level: "info", lines: [WINDOW_ONLY], choice: null });
        return;
      }
      if (working && !allowedWhileBusy(line, commands)) {
        // как в TUI: меняющие команды — после ответа; строка остаётся в поле
        setHint(WAIT_ANSWER);
        return;
      }
      edit("", 0);
      void run(line);
      return;
    }
    if (working) {
      // текст остаётся в поле: отправить можно после ответа
      setHint(WAIT_ANSWER);
      return;
    }
    if (!session.live) {
      // хранилище ленты ещё не готово: текст не теряется, отправит следующий Enter
      setHint(NOT_READY);
      return;
    }
    edit("", 0);
    setNote(null);
    rememberTitle(sessionId, text);
    void send(text);
  };

  const stop = () => {
    if (view.busy) void cancel();
    else void client?.cancel(sessionId).catch(() => {});
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // набор через IME: Enter подтверждает слово, а не отправляет
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (popup !== null) {
      const count = popup.options.length;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setActive((shownActive + step + count) % count);
        return;
      }
      if ((event.key === "Enter" && !event.shiftKey) || event.key === "Tab") {
        event.preventDefault();
        accept(popup, shownActive);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setDismissed(text);
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      submit();
    }
  };

  const onChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    const el = event.currentTarget;
    edit(el.value, el.selectionStart ?? el.value.length);
    setDismissed(null);
  };

  const onSelect = () => {
    const el = field.current;
    if (el !== null) setCaret(el.selectionStart ?? el.value.length);
  };

  const full = state?.access === "full";
  const closeModel = useCallback(() => setModelChoice(null), []);
  const optionId = (index: number) => `${listId}-${index}`;
  return (
    <div className="composer" data-access={state?.access || undefined}>
      <div className="composer__meta">
        <AccessBadge
          level={state === null ? null : state.access || null}
          disabled={disabled}
          onPick={pickLevel}
        />
        {state !== null && state.model !== "" && (
          // щелчок — /model: список моделей подключённых провайдеров, текущий — первым
          <button
            ref={modelButton}
            type="button"
            className="badge badge--model"
            aria-label={`Сменить модель: ${state.model}`}
            aria-expanded={modelChoice !== null}
            title="Сменить модель"
            disabled={disabled || working}
            onClick={() => {
              if (modelChoice !== null) setModelChoice(null);
              else void run("/model");
            }}
          >
            {state.model}
          </button>
        )}
        {hint !== null && (
          <span className="composer__hint" role="status">
            {hint}
          </span>
        )}
      </div>
      <div className={full ? "composer__field composer__field--full" : "composer__field"}>
        {popup !== null && (
          <div
            id={listId}
            className="suggest"
            role="listbox"
            aria-label={popup.kind === "commands" ? "Команды" : "Файлы"}
          >
            {popup.options.map((option, index) => (
              <div
                key={option.value}
                id={optionId(index)}
                role="option"
                aria-selected={index === shownActive}
                tabIndex={-1}
                className="suggest__item"
                onMouseDown={(event) => {
                  // фокус остаётся в поле
                  event.preventDefault();
                  if (popup !== null) accept(popup, index);
                }}
              >
                <span className="suggest__label">{option.label}</span>
                {option.hint !== undefined && <span className="suggest__hint">{option.hint}</span>}
              </div>
            ))}
          </div>
        )}
        <textarea
          ref={field}
          className="composer__input"
          rows={1}
          value={text}
          placeholder={compact ? PLACEHOLDER_SHORT : PLACEHOLDER}
          aria-label="Сообщение для Luna"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={popup !== null}
          aria-controls={popup === null ? undefined : listId}
          aria-activedescendant={popup === null ? undefined : optionId(shownActive)}
          aria-describedby={reason === null ? undefined : reasonId}
          disabled={disabled}
          onChange={onChange}
          onSelect={onSelect}
          onKeyDown={onKeyDown}
        />
        {working ? (
          <button
            type="button"
            className="composer__btn composer__btn--stop"
            aria-label="Стоп"
            title="Стоп"
            disabled={client === null}
            onClick={stop}
          >
            <Icon name="stop" />
          </button>
        ) : (
          <button
            type="button"
            className="composer__btn composer__btn--send"
            aria-label="Отправить"
            title="Отправить (Enter)"
            disabled={disabled || text.trim() === ""}
            onClick={submit}
          >
            <Icon name="send" />
          </button>
        )}
      </div>
      {modelChoice !== null && state !== null && (
        <ModelPicker
          choice={modelChoice}
          current={state.model}
          anchor={modelButton}
          onPick={(value) => {
            const resubmit = modelChoice.resubmit;
            setModelChoice(null);
            void run(resubmit.replaceAll("{value}", value));
          }}
          onClose={closeModel}
        />
      )}
      {reason !== null && (
        <p id={reasonId} className="composer__reason">
          {reason}
        </p>
      )}
      {note !== null && (
        <div className={`composer__note composer__note--${note.level}`} role="status">
          {note.lines.map((line, index) => (
            // строки ответа команды не меняются местами
            // biome-ignore lint/suspicious/noArrayIndexKey: порядок строк постоянен
            <p key={index}>{line}</p>
          ))}
          {note.choice !== null && (
            <fieldset className="composer__choice">
              <legend>{note.choice.title}</legend>
              {note.choice.options.map(([value, label]) =>
                value === "" ? (
                  <span key={`h-${label}`} className="composer__choice-head">
                    {label}
                  </span>
                ) : (
                  <button
                    key={value}
                    type="button"
                    className="btn"
                    onClick={() => {
                      const resubmit = note.choice?.resubmit ?? "";
                      void run(resubmit.replaceAll("{value}", value));
                    }}
                  >
                    {label}
                  </button>
                ),
              )}
            </fieldset>
          )}
          <button type="button" className="link" onClick={() => setNote(null)}>
            Скрыть
          </button>
        </div>
      )}
      <StatusLine state={state} />
      {fullAsk !== null && (
        <FullAccessDialog
          initialScope={fullAsk.scope}
          onConfirm={enableFull}
          onCancel={cancelFull}
        />
      )}
      {confirm !== null && (
        <ConfirmDialog
          title={confirm.question}
          confirmLabel="Да"
          onCancel={() => {
            setNote({ level: "info", lines: [confirm.cancelled], choice: null });
            setConfirm(null);
          }}
          onConfirm={() => {
            const line = confirm.resubmit;
            setConfirm(null);
            void run(line);
          }}
        />
      )}
    </div>
  );
}
