/** @jsxImportSource react */
// Поле ввода задачи: Enter — отправить, Shift+Enter — перенос; «/» — команды, «@» — файлы;
// над полем — бейджи доступа и модели, под ним — «Офлайн», если он включён. Во время хода —
// «Стоп».
import { type CommandResultWire, type LunaClient, ServerError } from "@luna/client";
import { MAX_MESSAGE_FILES, type Material } from "@luna/protocol";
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
import { listenForExtensionDraft } from "../state/extension-draft.ts";
import { rememberTitle } from "../state/pending-titles.ts";
import { type TaskStatus, type TextDraft, WORKING_STATUSES } from "../state/projects.ts";
import { listenForReviewComment } from "../state/review-comment.ts";
import type { SessionApi } from "../state/session.ts";
import { AccessBadge } from "./AccessBadge.tsx";
import { AttachmentCards } from "./AttachmentCards.tsx";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { FullAccessDialog } from "./FullAccessDialog.tsx";
import { Icon } from "./Icon.tsx";
import { ModelPicker } from "./ModelPicker.tsx";
import { StatusLine } from "./StatusLine.tsx";
import { type DraftCard, FILE_ACCEPT, useAttachmentDraft } from "./useAttachmentDraft.ts";

/** Пауза перед запросом файлов для «@», мс: не спрашивать на каждую букву. */
export const FILES_DEBOUNCE_MS = 150;

/** Подсказка: повысить уровень посреди хода нельзя (сервер разрешает только понижение). */
export const RAISE_LATER = "Повысить доступ можно после ответа.";
export const WAIT_ANSWER = "Дождитесь окончания ответа.";
export const WINDOW_ONLY = "Эта команда работает только в терминале.";
/** Подсказка в пустом поле; в узком чате — короче, чтобы не переносилась. */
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
  creating?: boolean;
  textDraft?: TextDraft | undefined;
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

export function Composer(props: ComposerProps) {
  if (props.creating && props.textDraft) return <CreatingComposer draft={props.textDraft} />;
  return <SessionComposer key={props.sessionId} {...props} />;
}

function useDraftFocus(textDraft: TextDraft | undefined, creating: boolean) {
  const field = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const input = field.current;
    if (!input || !textDraft) return;
    if (textDraft.focus) {
      textDraft.focus = false;
      input.focus();
      const end = input.value.length;
      input.setSelectionRange(...(textDraft.selection ?? [end, end]));
      delete textDraft.selection;
    }
    return () => {
      if (creating && document.activeElement === input) {
        textDraft.focus = true;
        textDraft.selection = [input.selectionStart, input.selectionEnd];
      }
    };
  }, [creating, textDraft]);
  return field;
}

/** Пока у задачи нет id, можно только печатать. Не подключаем команды и файлы другой сессии. */
export function CreatingComposer({ draft }: { draft: TextDraft }) {
  const field = useDraftFocus(draft, true);
  return (
    <div className="composer">
      <div className="composer__field">
        <button
          type="button"
          className="composer__btn composer__btn--attach"
          aria-label="Добавить файлы"
          disabled
        >
          <Icon name="plus" size={18} />
        </button>
        <textarea
          ref={field}
          className="composer__input"
          rows={1}
          defaultValue={draft.text}
          placeholder={PLACEHOLDER_SHORT}
          aria-label="Сообщение для Luna"
          role="combobox"
          aria-expanded={false}
          onChange={(event) => {
            draft.text = event.currentTarget.value;
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing)
              event.preventDefault();
          }}
        />
        <button
          type="button"
          className="composer__btn composer__btn--send"
          aria-label="Отправить"
          disabled
        >
          <Icon name="send" />
        </button>
      </div>
    </div>
  );
}

interface SubmissionDraft {
  key: string;
  text: string;
  ids: string[];
}

const pendingSubmissions = new Map<string, SubmissionDraft>();

function SessionComposer({
  client,
  textDraft,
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
  const [compact, setCompact] = useState(true);

  const draft = useAttachmentDraft(readOnly ? null : client, sessionId);
  const pending = pendingSubmissions.get(sessionId);
  const [text, setText] = useState(() => pending?.text ?? textDraft?.text ?? "");
  const [sendingFiles, setSendingFiles] = useState(false);
  const [unknown, setUnknown] = useState(() => pending ?? null);
  const [retryKey, setRetryKey] = useState<SubmissionDraft | null>(null);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const filePicker = useRef<HTMLInputElement>(null);
  const replacement = useRef<DraftCard | null>(null);
  const submissionBusy = useRef(false);
  const attachButton = useRef<HTMLButtonElement>(null);
  const [caret, setCaret] = useState(() => textDraft?.selection?.[0] ?? text.length);
  const [active, setActive] = useState(0);
  /** Текст, для которого список закрыли Esc: до следующей правки не открывается. */
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [files, setFiles] = useState<{ from: number; query: string; list: string[] } | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const [note, setNote] = useState<Note | null>(null);
  const [modelChoice, setModelChoice] = useState<CommandResultWire["choice"]>(null);
  const [fullAsk, setFullAsk] = useState<FullAsk | null>(null);
  const [confirm, setConfirm] = useState<CommandResultWire["confirm"]>(null);
  const field = useDraftFocus(textDraft, false);

  // Панели меняют доступную ширину текста даже при неизменном размере окна.
  useLayoutEffect(() => {
    const input = field.current;
    if (!input || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setCompact(entry.contentRect.width < 320);
    });
    observer.observe(input);
    return () => observer.disconnect();
  }, [field]);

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
  const overLimit = draft.cards.length > MAX_MESSAGE_FILES;
  const attachmentsReady = !overLimit && draft.cards.every((card) => card.phase === "ready");
  const draftLocked = sendingFiles || unknown !== null;
  const edit = useCallback(
    (value: string, at: number) => {
      if (textDraft) textDraft.text = value;
      setText(value);
      setCaret(at);
    },
    [textDraft],
  );
  const pendingComment = useRef<{ text: string; key: string; id: string } | null>(null);
  useEffect(() => {
    if (disabled || draftLocked || working || !session.live) return;
    return listenForReviewComment(
      sessionId,
      (comment) =>
        new Promise<boolean>((resolve) => {
          const prev = pendingComment.current;
          const current =
            prev?.text === comment && prev.id === sessionId
              ? prev
              : { text: comment, key: crypto.randomUUID(), id: sessionId };
          pendingComment.current = current;
          const accepted = () => {
            if (pendingComment.current === current) pendingComment.current = null;
            resolve(true);
          };
          void send(comment, { clientMessageId: current.key, onAccepted: accepted }).then(
            (result) => {
              if (result?.status === "accepted") accepted();
              else resolve(false);
            },
            () => resolve(false),
          );
        }),
    );
  }, [disabled, draftLocked, working, session.live, sessionId, send]);
  useEffect(() => {
    if (disabled || draftLocked) return;
    return listenForExtensionDraft(sessionId, (prompt) => {
      const value = text ? `${text}\n\n${prompt}` : prompt;
      edit(value, value.length);
      nextCaret.current = value.length;
      requestAnimationFrame(() => field.current?.focus());
    });
  }, [disabled, draftLocked, sessionId, text, edit, field]);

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
  if (dismissed === text || disabled || draft.cards.length > 0) popup = null;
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
      if (access?.level === "full") {
        // Полный доступ уже виден по бейджу и рамке поля.
        lines = failed;
      } else if (access !== undefined) {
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

  const acceptSubmission = (ids: readonly string[]) => {
    pendingSubmissions.delete(sessionId);
    draft.accepted(ids);
    setUnknown(null);
    setRetryKey(null);
    setHint(null);
    edit("", 0);
  };

  const checkSubmission = async () => {
    if (client === null || unknown === null || submissionBusy.current) return;
    submissionBusy.current = true;
    setSendingFiles(true);
    try {
      const result = await client.getSubmission(sessionId, unknown.key);
      if (result.status === "accepted") {
        acceptSubmission(unknown.ids);
        await session.reloadHistory?.();
      } else if (result.status === "interrupted") {
        pendingSubmissions.delete(sessionId);
        setUnknown(null);
        setRetryKey(null);
        setHint("Отправка прервалась. Можно отправить сообщение снова.");
      } else {
        setHint("Luna ещё принимает сообщение. Проверьте отправку чуть позже.");
      }
    } catch (error) {
      if (error instanceof ServerError && error.status === 404) {
        pendingSubmissions.delete(sessionId);
        setRetryKey(unknown);
        setUnknown(null);
        setHint("Приём сообщения не подтверждён. Можно повторить отправку.");
      } else {
        setHint("Не удалось проверить отправку. Повторите проверку.");
      }
    } finally {
      submissionBusy.current = false;
      setSendingFiles(false);
    }
  };

  const submitFiles = async (materials: Material[]) => {
    const ids = materials.map((file) => file.id);
    const previous = retryKey;
    const same = previous?.text === text && previous.ids.join() === ids.join();
    const submission = { key: same ? previous.key : crypto.randomUUID(), text, ids };
    pendingSubmissions.set(sessionId, submission);
    submissionBusy.current = true;
    setSendingFiles(true);
    setNote(null);
    rememberTitle(sessionId, text.trim() ? text : (draft.cards[0]?.name ?? ""));
    try {
      const result = await send(text, {
        materialIds: ids,
        clientMessageId: submission.key,
        materials,
      });
      if (result?.status === "accepted") acceptSubmission(result.materialIds);
      else if (result?.status === "rejected") {
        pendingSubmissions.delete(sessionId);
        setRetryKey(null);
        setHint(
          result.error?.status === 422
            ? "Эта модель не принимает изображения. Смените модель или удалите изображения."
            : "Не удалось отправить вложения. Черновик сохранён.",
        );
      } else {
        setUnknown(submission);
        setHint("Нужно проверить, приняла ли Luna сообщение.");
      }
    } catch {
      setUnknown(submission);
      setHint("Нужно проверить, приняла ли Luna сообщение.");
    } finally {
      submissionBusy.current = false;
      setSendingFiles(false);
    }
  };

  const submit = () => {
    if (disabled || draftLocked || submissionBusy.current) return;
    const line = text.trim();
    if (line === "" && draft.cards.length === 0) return;
    setModelChoice(null);
    setHint(null);
    if (draft.cards.length === 0 && line.startsWith("/")) {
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
    if (draft.loading) {
      setHint("Загружается черновик вложений. Попробуйте чуть позже.");
      return;
    }
    if (draft.cards.length > 0) {
      if (overLimit) return;
      if (!attachmentsReady) {
        setHint("Дождитесь обработки файлов или удалите вложения с ошибками.");
        return;
      }
      const materials = draft.cards.flatMap((card) => (card.material ? [card.material] : []));
      void submitFiles(materials);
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
    // biome-ignore lint/a11y/noStaticElementInteractions: выбор и удаление доступны с клавиатуры через кнопки
    <div
      className="composer"
      data-access={state?.access || undefined}
      data-file-drag={draggingFiles || undefined}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        event.stopPropagation();
        const accepts = !disabled && !draftLocked;
        event.dataTransfer.dropEffect = accepts ? "copy" : "none";
        setDraggingFiles(accepts);
      }}
      onDragLeave={(event) => {
        if (
          !(event.relatedTarget instanceof Node) ||
          !event.currentTarget.contains(event.relatedTarget)
        ) {
          setDraggingFiles(false);
        }
      }}
      onDrop={(event) => {
        event.preventDefault();
        setDraggingFiles(false);
        if (!disabled && !draftLocked) draft.add(Array.from(event.dataTransfer.files));
      }}
    >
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
      {overLimit && (
        <p className="material__error" role="alert">
          В одном сообщении можно отправить до {MAX_MESSAGE_FILES} файлов. Уберите лишние вложения.
        </p>
      )}
      {draft.notice && (
        <p className="material__error" role="alert">
          {draft.notice}
        </p>
      )}
      {draft.failed && (
        <div className="material__actions">
          <span className="material__error" role="alert">
            Не удалось загрузить черновик файлов.
          </span>
          <button type="button" className="btn btn--small material__action" onClick={draft.reload}>
            Обновить
          </button>
        </div>
      )}
      {unknown && (
        <button
          type="button"
          className="btn btn--small material__action"
          disabled={disabled || sendingFiles}
          onClick={() => void checkSubmission()}
        >
          Проверить отправку
        </button>
      )}
      <div className={full ? "composer__field composer__field--full" : "composer__field"}>
        <AttachmentCards
          cards={sendingFiles ? [] : draft.cards}
          disabled={disabled || draftLocked}
          onRemove={(card) => {
            attachButton.current?.focus();
            draft.remove(card);
          }}
          onRetry={(card) => {
            if (card.file) draft.retry(card);
            else {
              replacement.current = card;
              filePicker.current?.click();
            }
          }}
        />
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
        <input
          ref={filePicker}
          type="file"
          multiple
          hidden
          accept={FILE_ACCEPT}
          onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? []);
            const card = replacement.current;
            replacement.current = null;
            if (!disabled && !draftLocked) {
              if (card) {
                draft.retry(card, files[0]);
                draft.add(files.slice(1));
              } else draft.add(files);
            }
            event.currentTarget.value = "";
          }}
        />
        <button
          ref={attachButton}
          type="button"
          className="composer__btn composer__btn--attach"
          aria-label="Добавить файлы"
          title="Добавить файлы"
          disabled={disabled || draftLocked}
          onClick={() => {
            replacement.current = null;
            filePicker.current?.click();
          }}
        >
          <Icon name="plus" size={18} />
        </button>
        <textarea
          ref={field}
          className="composer__input"
          onPointerDown={(event) => {
            event.currentTarget.dataset.pointerFocus = "";
          }}
          onBlur={(event) => {
            delete event.currentTarget.dataset.pointerFocus;
          }}
          rows={1}
          value={sendingFiles ? "" : text}
          placeholder={compact ? PLACEHOLDER_SHORT : PLACEHOLDER}
          aria-label="Сообщение для Luna"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={popup !== null}
          aria-controls={popup === null ? undefined : listId}
          aria-activedescendant={popup === null ? undefined : optionId(shownActive)}
          aria-describedby={reason === null ? undefined : reasonId}
          disabled={reason !== null}
          onChange={onChange}
          onSelect={onSelect}
          readOnly={draftLocked}
          onKeyDown={onKeyDown}
          onPaste={(event) => {
            const data = event.clipboardData;
            const files = Array.from(data.files ?? []);
            if (files.length === 0) {
              for (const item of data.items ?? []) {
                const file = item.kind === "file" ? item.getAsFile() : null;
                if (file) files.push(file);
              }
            }
            if (files.length === 0) return;
            event.preventDefault();
            if (!disabled && !draftLocked) draft.add(files);
          }}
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
            disabled={
              disabled ||
              draftLocked ||
              !attachmentsReady ||
              ((!session.live || draft.loading) && !text.trimStart().startsWith("/")) ||
              (text.trim() === "" && draft.cards.length === 0)
            }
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
