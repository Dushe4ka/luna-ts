/** @jsxImportSource react */
// Поле ввода задачи: Enter — отправить, Shift+Enter — перенос; «/» — команды, «@» — файлы и исполнители;
// над полем — бейджи доступа и модели, под ним — «Офлайн», если он включён. Во время хода —
// «Стоп» и действия очереди.

import { type CommandResultWire, type LunaClient, ServerError } from "@luna/client";
import { MAX_MESSAGE_FILES, type Material } from "@luna/protocol";
import { readable, type SendTurnOptions } from "@luna/react";
import {
  type ChangeEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useCanvas } from "../canvas/context.ts";
import { accessLabel } from "../lib/access.ts";
import { ocrDraft } from "../preview/ocr-draft.ts";
import { previewAccept } from "../preview/sources.ts";
import { suggestAutomations } from "../state/automationSuggestions.ts";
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
import { useMessageQueue } from "../state/message-queue.ts";
import { rememberTitle } from "../state/pending-titles.ts";
import { type TaskStatus, type TextDraft, WORKING_STATUSES } from "../state/projects.ts";
import { listenForReviewComment } from "../state/review-comment.ts";
import type { SessionApi } from "../state/session.ts";
import { AccessBadge } from "./AccessBadge.tsx";
import {
  type Assignment,
  addressOf,
  type Specialist,
  useAssignable,
  useAssignmentDraft,
} from "./assignment-draft.ts";
import "./assignment-suggestions.css";
import { useAssignmentActions } from "./AssignmentActions.tsx";
import { AttachmentCards } from "./AttachmentCards.tsx";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { useDraftRecovery } from "./DraftRecovery.tsx";
import { FullAccessDialog } from "./FullAccessDialog.tsx";
import { Icon } from "./Icon.tsx";
import { useQueueButtonRef, useQueuePanel } from "./MessageQueue.tsx";
import { ModelPicker } from "./ModelPicker.tsx";
import { type ProfileActions, ProfilePicker } from "./ProfilePicker.tsx";
import { ProfileRecipients } from "./ProfileTransfer.tsx";
import { StatusLine } from "./StatusLine.tsx";
import { type DraftCard, FILE_ACCEPT, useAttachmentDraft } from "./useAttachmentDraft.ts";

/** Пауза перед запросом файлов для «@», мс: не спрашивать на каждую букву. */
export const FILES_DEBOUNCE_MS = 150;

/** Подсказка: повысить уровень посреди хода нельзя (сервер разрешает только понижение). */
export const RAISE_LATER = "Повысить доступ можно после ответа.";
export const WAIT_ANSWER = "Дождитесь окончания ответа.";
export const WINDOW_ONLY = "Эта команда работает только в терминале.";
/** Подсказка в пустом поле; в узком чате — короче, чтобы не переносилась. */
export const PLACEHOLDER = "Напишите задачу… / — команды, @ — файл или специалист";
export const PLACEHOLDER_SHORT = "Напишите задачу…";

/** Лента ещё загружается: текст остаётся в поле, отправить можно следующим Enter. */
export const NOT_READY = "Лента ещё загружается — отправьте чуть позже.";

/** Диалог «Полного доступа»: область заранее и текст отмены (ответ сервера на `/access full`). */
interface FullAsk {
  scope: AccessScope;
  cancelled: string | null;
}

export interface ComposerProps extends ProfileActions {
  openAutomation?: (id: string) => void;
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
  queueRevision?: number | undefined;
  telegramActive?: boolean;
  listFiles: (workdir: string, prefix: string) => Promise<string[]>;
  /** Пауза перед `listFiles`, мс (тесты укорачивают). */
  debounceMs?: number;
}

interface Option {
  value: string;
  label: string;
  hint?: string;
  agent?: Specialist;
}

function optionKey(option: Option) {
  return option.agent ? `agent:${option.value}` : `item:${option.value}`;
}

const rightLabels = new Map([
  ["read", "чтение"],
  ["write", "запись"],
  ["shell", "команды"],
  ["canvas", "холст"],
]);
function specialistHint(agent: Specialist) {
  const scopes = { builtin: "Встроенный", user: "Личный", project: "Проектный" };
  return [
    scopes[agent.ref.scope],
    ...agent.rights.map((right) => rightLabels.get(right) ?? right),
  ].join(" · ");
}

/** Открытый список подсказок: что заменить в тексте при выборе. */
interface Popup {
  kind: "commands" | "files" | "assignments";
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

function AddMenu({
  busy,
  onFiles,
  onCreate,
  onBrowse,
  onView,
  close,
}: {
  busy: boolean;
  onFiles: () => void;
  onCreate: () => void;
  onBrowse: () => void;
  onView: () => void;
  close: (restoreFocus?: boolean) => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    menu.current?.querySelector("button")?.focus();
  }, []);
  return (
    <div
      ref={menu}
      role="menu"
      aria-label="Добавить"
      className="menu canvas-add"
      tabIndex={-1}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) close(false);
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          close();
        } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          const buttons = Array.from(
            event.currentTarget.querySelectorAll<HTMLButtonElement>("button"),
          ).filter((b) => !b.disabled);
          const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
          buttons[
            (index + buttons.length + (event.key === "ArrowDown" ? 1 : -1)) % buttons.length
          ]?.focus();
        }
      }}
    >
      <button type="button" className="menu__item" role="menuitem" onClick={onFiles}>
        <Icon name="paperclip" size={18} /> Добавить файлы
      </button>
      <button
        type="button"
        className="menu__item"
        role="menuitem"
        disabled={busy}
        onClick={onCreate}
      >
        <Icon name="journal" size={18} /> Создать пустой холст
      </button>
      <button type="button" className="menu__item" role="menuitem" onClick={onView}>
        <Icon name="search" size={18} />
        Открыть для просмотра
      </button>
      <button type="button" className="menu__item" role="menuitem" onClick={onBrowse}>
        <Icon name="sidebar" size={18} />
        Локальный сайт
      </button>
    </div>
  );
}

const noSelection = () => null;
const noSubscribe = () => () => {};
interface SubmissionDraft {
  ocrIds?: readonly string[];
  originalId?: string;
  // При возврате в чат результат принимает уже новое поле ввода.
  resumed?: (accepted: readonly string[] | null) => void;
  readingKey: string | undefined;
  key: string;
  text: string;
  ids: string[];
  message: string;
}

const pendingSubmissions = new Map<string, SubmissionDraft>();

function SessionComposer({
  client,
  openAutomation,
  textDraft,
  session,
  sessionId,
  workdir,
  readOnly,
  status,
  queueRevision,
  telegramActive,
  listFiles,
  debounceMs = FILES_DEBOUNCE_MS,
  onProfiles,
  startProfileChat,
  profileRequest,
  onRequestHandled,
}: ComposerProps) {
  const { view, send, cancel } = session;
  const context = useCanvas();
  const canvas = context?.sessionId === sessionId ? context : null;
  const previewFile = useRef<HTMLInputElement>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [detached, setDetached] = useState<string | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [summary, setSummary] = useState(!!textDraft?.literalSummary);
  const finishSummary = () => {
    if (textDraft) delete textDraft.literalSummary;
    setSummary(false);
  };
  const pending = pendingSubmissions.get(sessionId);
  const assignment = useAssignmentDraft(textDraft, pending?.text);
  const { text, prefix, repeating, write } = assignment;
  const [reassign, setReassign] = useState<Assignment | null>(null);
  const target =
    !summary && !repeating && canvas?.active && canvas.active.id !== detached ? canvas : null;
  const working = view.busy || (status !== null && WORKING_STATUSES.has(status));
  const { store: queueStore, view: queueView } = useMessageQueue(
    readOnly ? null : client,
    sessionId,
    queueRevision,
  );
  const { queue } = queueView;
  const queueing = !!queueStore && (working || !!queue?.items.length || !!queue?.paused);
  const waitingForMode = queueing && (!queue || queueView.stale === true);
  const deliver = (message: string, now: boolean, opts?: SendTurnOptions) => {
    const options =
      !openAutomation || opts?.literalSummary
        ? opts
        : { ...opts, automationSuggestions: suggestAutomations() };
    return queueStore
      ? queueStore.send({
          source: "desktop",
          workdir,
          text: message,
          busy: working,
          expectedMode: queue?.mode,
          now,
          ...(options && { options }),
          direct: send,
        })
      : send(message, options);
  };
  // конец хода и смена статуса — повод перечитать модель, доступ и расход
  const { state, reload, profileReady } = useTaskState(
    client,
    sessionId,
    workdir,
    readOnly,
    `${status}:${view.busy}`,
  );
  const profile = state?.leadProfile;
  const expectedProfile = profileReady ? (profile?.reviewId ?? null) : undefined;
  const commands = useCommands(client, workdir);
  const [compact, setCompact] = useState(true);

  const readings = repeating ? undefined : canvas?.readings;
  const selection = !summary && readings ? ocrDraft(readings) : null;
  const ocr = useSyncExternalStore(
    selection?.subscribe ?? noSubscribe,
    selection?.snapshot ?? noSelection,
  );
  const attachments = useAttachmentDraft(readOnly ? null : client, sessionId, ocr);
  const draft = repeating
    ? { ...attachments, cards: [], loading: false, failed: false, notice: null }
    : attachments;
  const original = draft.ocr.original;
  useLayoutEffect(() => {
    if (!readings) return;
    for (const { file, material } of draft.cards)
      if (file && material) readings.bind(file, material.id);
  }, [readings, draft.cards]);
  const [sendingFiles, setSendingFiles] = useState(false);
  const [unknown, setUnknown] = useState(() => pending ?? null);
  const [retryKey, setRetryKey] = useState<SubmissionDraft | null>(null);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const filePicker = useRef<HTMLInputElement>(null);
  const replacement = useRef<DraftCard | null>(null);
  const submissionBusy = useRef(false);
  const attachButton = useRef<HTMLButtonElement>(null);
  const [caret, setCaret] = useState(() => textDraft?.selection?.[0] ?? text.length);
  const [active, setActive] = useState<string | null>(null);
  /** Текст, для которого список закрыли Esc: до следующей правки не открывается. */
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [files, setFiles] = useState<{ from: number; query: string; list: string[] } | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const [note, setNote] = useState<Note | null>(null);
  const [modelChoice, setModelChoice] = useState<CommandResultWire["choice"]>(null);
  const [fullAsk, setFullAsk] = useState<FullAsk | null>(null);
  const [confirm, setConfirm] = useState<CommandResultWire["confirm"]>(null);
  const field = useDraftFocus(textDraft, false);
  const queueButton = useQueueButtonRef(field);

  // Панели меняют доступную ширину текста даже при неизменном размере окна.
  useLayoutEffect(() => {
    const input = field.current;
    if (!input || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setCompact(entry.contentRect.width < 410);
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
  const imageConflict =
    !!ocr &&
    !draft.ocr.pending &&
    !draft.ocr.failed &&
    draft.cards.some(
      (card) => card.phase === "ready" && card.material?.mediaType.startsWith("image/"),
    );
  const blocked = overLimit || draft.ocr.pending || draft.ocr.failed || imageConflict;
  const attachmentsReady = !blocked && draft.cards.every((card) => card.phase === "ready");
  const needsText = !!prefix || (!ocr && !draft.cards.length);
  const draftLocked = switching || preparing || sendingFiles || unknown !== null;
  // За время сохранения можно сменить документ или потерять соединение с задачей.
  const recipient = useRef<string | undefined>(undefined);
  const recipientId =
    session.live && !disabled && (!working || queueStore) ? target?.active?.id : undefined;
  useLayoutEffect(() => {
    recipient.current = recipientId;
    return () => {
      recipient.current = undefined;
    };
  }, [recipientId]);
  const pickFiles = () => {
    replacement.current = null;
    filePicker.current?.click();
  };
  const closeAdd = (restoreFocus = true) => {
    setAddOpen(false);
    if (restoreFocus) attachButton.current?.focus();
  };
  const edit = useCallback(
    (value: string, at: number, address = prefix) => {
      write(address + value);
      setCaret(at);
    },
    [write, prefix],
  );
  const pendingComment = useRef<{ text: string; key: string; id: string } | null>(null);
  const { recover, recovery } = useDraftRecovery(
    assignment.raw,
    write,
    disabled || draftLocked || summary || repeating,
  );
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
          void send(comment, {
            clientMessageId: current.key,
            onAccepted: accepted,
            ...(expectedProfile === undefined ? {} : { expectedProfile }),
          }).then(
            (result) => {
              if (result?.status === "accepted") accepted();
              else resolve(false);
            },
            () => resolve(false),
          );
        }),
    );
  }, [disabled, draftLocked, working, session.live, sessionId, send, expectedProfile]);
  useEffect(() => {
    if (disabled || draftLocked) return;
    return listenForExtensionDraft(sessionId, (prompt) => {
      const value = text ? `${text}\n\n${prompt}` : prompt;
      edit(value, value.length);
      nextCaret.current = value.length;
      requestAnimationFrame(() => field.current?.focus());
    });
  }, [disabled, draftLocked, sessionId, text, edit, field]);

  const actions = useAssignmentActions();
  const handled = useRef<NonNullable<typeof actions>["pending"]>(null);
  const [leadRequest, setLeadRequest] = useState(false);
  useEffect(() => {
    const request = actions?.pending;
    if (!actions || !request || handled.current === request) return;
    handled.current = request;
    const { run, kind } = request;
    if (run.sessionId === sessionId && !summary && !disabled && run.assignment) {
      if (draftLocked || (kind === "lead" && working)) {
        setHint("Дождитесь окончания работы и повторите выбор.");
      } else if (kind === "lead") {
        setReassign(null);
        setDismissed(text);
        setLeadRequest(true);
      } else if (repeating) {
        setHint("Сначала отправьте текущее поручение или вернитесь к исходному черновику.");
      } else {
        setAddOpen(false);
        setActive(null);
        setHint(null);
        setReassign(run.assignment);
      }
    }
    actions.clear();
  }, [actions, sessionId, summary, disabled, draftLocked, working, repeating, text]);

  // После того как мастерская вернула фокус кнопке закрытой панели.
  useEffect(() => {
    if (reassign) field.current?.focus();
  }, [reassign, field]);

  // ---------- подсказки ----------

  const canSuggest = !summary && !disabled && !draftLocked && !addOpen && dismissed !== text;
  const mention = !canSuggest || reassign ? null : mentionAt(text, caret);
  const showAgents =
    !disabled &&
    !draftLocked &&
    !summary &&
    (reassign !== null || (!prefix && mention?.start === 0));
  const catalog = useAssignable(showAgents ? client : null, sessionId, profile?.reviewId);
  const query = mention?.query.toLowerCase() ?? "";
  const specialists =
    showAgents && catalog
      ? catalog.list.filter(
          (item) =>
            item.name.toLowerCase().includes(query) || item.key.toLowerCase().includes(query),
        )
      : [];
  const assignmentStatus = !showAgents
    ? null
    : !catalog
      ? "Загружаю исполнителей…"
      : catalog.failed
        ? "Не удалось загрузить исполнителей. Откройте список ещё раз."
        : reassign && !specialists.length
          ? "У ведущего нет доступных исполнителей."
          : null;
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
  const matched = canSuggest && !prefix && !reassign ? matchCommands(text, commands) : [];
  if (
    !ocr &&
    !draft.cards.length &&
    matched.length > 0 &&
    !(matched.length === 1 && matched[0]?.name === text)
  ) {
    popup = {
      kind: "commands",
      options: matched.map((c) => ({ value: c.name, label: c.name, hint: c.help })),
      from: 0,
      to: text.length,
    };
  } else if (mention || (reassign && showAgents)) {
    const options: Option[] = specialists.map((agent) => ({
      agent,
      value: agent.key,
      label: agent.name,
      hint: agent.issue || specialistHint(agent),
    }));
    if (
      mention &&
      !draft.cards.length &&
      files?.from === mention.start &&
      files.query === mention.query
    ) {
      options.push(...files.list.map((path) => ({ value: path, label: path })));
    }
    if (options.length) {
      popup = {
        kind: specialists.length ? "assignments" : "files",
        options,
        from: mention?.start ?? 0,
        to: caret,
      };
    }
  }
  const enabled = popup?.options.filter((o) => !o.agent?.issue) ?? [];
  const selected = enabled.find((o) => optionKey(o) === active) ?? enabled[0];
  const shownActive = selected && popup ? popup.options.indexOf(selected) : -1;
  const selectedId = shownActive < 0 ? undefined : `${listId}-${shownActive}`;
  useEffect(() => {
    if (selectedId) document.getElementById(selectedId)?.scrollIntoView?.({ block: "nearest" });
  }, [selectedId]);

  // каретка после вставки подсказки
  useLayoutEffect(() => {
    const at = nextCaret.current;
    if (at === null || field.current === null) return;
    nextCaret.current = null;
    field.current.setSelectionRange(at, at);
  });

  const accept = (current: Popup, index: number) => {
    const option = current.options[index];
    if (!option || option.agent?.issue) return;
    if (option.agent) {
      if (reassign) {
        assignment.startRepeat(option.agent, reassign);
        setReassign(null);
        setCaret(0);
      } else {
        edit(text.slice(current.to), 0, addressOf(option.agent));
      }
      nextCaret.current = 0;
      setFiles(null);
      setActive(null);
      field.current?.focus();
      return;
    }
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
        result = await client.runCommand(sessionId, line, workdir, expectedProfile);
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
          ...(expectedProfile === undefined ? {} : { expectedProfile }),
          echo: false,
          reloadAfter: result.effects.reload_after_turn === true,
        });
      }
      reload();
    },
    [client, sessionId, workdir, expectedProfile, send, reload],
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
    const accepted = pendingSubmissions.get(sessionId);
    if (accepted?.ocrIds) selection?.clear(accepted.ocrIds);
    pendingSubmissions.delete(sessionId);
    if (!repeating) draft.accepted(accepted?.originalId ? [...ids, accepted.originalId] : ids);
    if (summary) finishSummary();
    setUnknown(null);
    setRetryKey(null);
    setHint(null);
    if (repeating) assignment.restore();
    else edit("", 0, "");
  };

  useLayoutEffect(() => {
    if (!unknown || pendingSubmissions.get(sessionId) !== unknown) return;
    unknown.resumed = (ids) => {
      if (ids) acceptSubmission(ids);
      else {
        setUnknown(null);
        setHint("Сообщение не отправлено. Черновик сохранён.");
      }
    };
    return () => {
      delete unknown.resumed;
    };
  });

  const checkSubmission = async () => {
    if (client === null || unknown === null || submissionBusy.current) return;
    submissionBusy.current = true;
    setSendingFiles(true);
    try {
      const result = await client.getSubmission(sessionId, unknown.key);
      if (pendingSubmissions.get(sessionId) !== unknown) return;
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
      if (pendingSubmissions.get(sessionId) !== unknown) return;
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

  const submitFiles = async (materials: Material[], message: string, now: boolean) => {
    const ids = materials.map((file) => file.id);
    const previous = retryKey;
    if (readings?.pendingFor(ids)) {
      setHint("Применяем настройки таблицы. Отправьте сообщение ещё раз через несколько секунд.");
      return;
    }
    const materialReadings = readings?.forTurn(ids);
    const readingKey = JSON.stringify([materialReadings, ocr?.ids]);
    const same =
      previous?.message === message &&
      previous.ids.join() === ids.join() &&
      previous.readingKey === readingKey;
    const submission: SubmissionDraft = {
      key: same ? previous.key : crypto.randomUUID(),
      text: assignment.raw,
      ids,
      message,
      readingKey,
      ...(original ? { originalId: original.id } : {}),
      ...(ocr ? { ocrIds: ocr.ids } : {}),
    };
    pendingSubmissions.set(sessionId, submission);
    submissionBusy.current = true;
    setSendingFiles(true);
    setNote(null);
    rememberTitle(
      sessionId,
      text.trim() ? text : (original?.displayName ?? draft.cards[0]?.name ?? ocr?.label ?? ""),
    );
    try {
      const result = await deliver(message, now, {
        onAccepted: () => {
          if (pendingSubmissions.get(sessionId) !== submission) return;
          (submission.resumed ?? acceptSubmission)(ids);
          submissionBusy.current = false;
          setSendingFiles(false);
        },
        ...(expectedProfile === undefined ? {} : { expectedProfile }),
        ...(summary ? { literalSummary: true } : {}),
        materialIds: ids,
        ...(ocr ? { ocrIds: ocr.ids } : {}),
        ...(materialReadings ? { materialReadings } : {}),
        clientMessageId: submission.key,
        materials,
      });
      if (pendingSubmissions.get(sessionId) !== submission) return;
      if (result?.status === "accepted") {
        if (submission.resumed && submission.ocrIds) selection?.clear(submission.ocrIds);
        (submission.resumed ?? acceptSubmission)(result.materialIds);
      } else if (result?.status === "rejected") {
        if (prefix) reload();
        pendingSubmissions.delete(sessionId);
        submission.resumed?.(null);
        setRetryKey(queueStore?.getSnapshot().error ? submission : null);
        setHint(
          queueStore?.getSnapshot().error
            ? "Сообщение не добавлено. Черновик сохранён."
            : summary
              ? "Не удалось отправить сводку. Проверьте профиль. Черновик сохранён."
              : prefix && !materials.length
                ? "Не удалось отправить поручение. Проверьте исполнителя. Черновик сохранён."
                : ocr
                  ? "Не удалось отправить распознанный текст. Проверьте документ и выберите страницы заново."
                  : result.error?.status === 422
                    ? "Эта модель не принимает изображения. Смените модель или удалите изображения."
                    : "Не удалось отправить вложения. Черновик сохранён.",
        );
      } else {
        setUnknown(submission);
        setHint("Нужно проверить, приняла ли Luna сообщение.");
      }
    } catch {
      if (pendingSubmissions.get(sessionId) === submission) {
        setUnknown(submission);
        setHint("Нужно проверить, приняла ли Luna сообщение.");
      }
    } finally {
      if (!pendingSubmissions.has(sessionId) || pendingSubmissions.get(sessionId) === submission) {
        submissionBusy.current = false;
        setSendingFiles(false);
      }
    }
  };

  const submit = async (now = false) => {
    if (disabled || draftLocked || submissionBusy.current || reassign || queueView.pending) return;
    const line = text.trim();
    if (line === "" && needsText) return;
    setModelChoice(null);
    setHint(null);
    if (onProfiles && !profileReady) {
      reload();
      setHint("Уточняю профиль чата. Текст сохранён, отправьте ещё раз.");
      return;
    }
    if (summary && (!profileReady || !profile || text.length > 8000 || draft.cards.length)) {
      setHint("Для сводки нужен активный профиль и до 8 000 символов без вложений.");
      return;
    }
    if (profile?.status === "blocked") {
      setHint("Проверьте модель и подключения профиля перед отправкой.");
      reload();
      return;
    }
    if (!ocr && !summary && !prefix && draft.cards.length === 0 && line.startsWith("/")) {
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
    if (working && !queueStore) {
      setHint(WAIT_ANSWER);
      return;
    }
    if (waitingForMode) return;
    if (!session.live) {
      // хранилище ленты ещё не готово: текст не теряется, отправит следующий Enter
      setHint(NOT_READY);
      return;
    }
    if (draft.loading) {
      setHint("Загружается черновик вложений. Попробуйте чуть позже.");
      return;
    }
    if (blocked) return;
    if (!attachmentsReady) {
      setHint("Дождитесь обработки файлов или удалите вложения с ошибками.");
      return;
    }
    let message = text;
    if (target) {
      if (target.busy) {
        setHint("Дождитесь завершения операции с холстом.");
        return;
      }
      submissionBusy.current = true;
      setPreparing(true);
      try {
        message = await target.prepare(text);
        if (recipient.current !== target.active?.id) return;
      } catch (error) {
        setHint(
          error instanceof Error
            ? error.message
            : "Не удалось подготовить холст. Повторите попытку.",
        );
        return;
      } finally {
        submissionBusy.current = false;
        setPreparing(false);
      }
    }
    if (selection && selection.snapshot() !== ocr) {
      setHint("Выбор страниц изменился. Проверьте вложения и отправьте ещё раз.");
      return;
    }
    if (ocr && prefix) {
      setHint("Отправьте распознанные страницы в основной чат или уберите их из запроса.");
      return;
    }
    if (prefix) message = prefix + message;
    if (summary || prefix || ocr || draft.cards.length > 0) {
      const materials = draft.cards.flatMap((card) => (card.material ? [card.material] : []));
      void submitFiles(materials, message, now);
      return;
    }
    setNote(null);
    rememberTitle(sessionId, text);
    try {
      const sent = deliver(
        message,
        now,
        expectedProfile === undefined || !onProfiles ? undefined : { expectedProfile },
      );
      edit("", 0);
      const result = await sent;
      if (result?.status === "rejected") {
        recover(text);
        reload();
        setHint(
          queueStore?.getSnapshot().error
            ? "Сообщение не добавлено. Проверьте очередь."
            : "Профиль изменился. Проверьте получателя и повторите отправку.",
        );
      }
    } catch {
      // Не затираем следующий черновик, если пользователь уже начал печатать.
      recover(text);
      setHint("Не удалось отправить сообщение. Повторите попытку.");
    }
  };

  const stop = () => {
    if (view.busy) void cancel();
    else void client?.cancel(sessionId).catch(() => {});
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // набор через IME: Enter подтверждает слово, а не отправляет
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if ((popup || reassign || showAgents) && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setReassign(null);
      setDismissed(text);
      return;
    }
    if (popup && selected) {
      const count = enabled.length;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        const next = enabled[(enabled.indexOf(selected) + step + count) % count];
        if (next) setActive(optionKey(next));
        return;
      }
      if ((event.key === "Enter" && !event.shiftKey) || event.key === "Tab") {
        event.preventDefault();
        accept(popup, shownActive);
        return;
      }
    }
    if (reassign || (showAgents && (!catalog || popup))) {
      if (event.key === "Enter" && !event.shiftKey) event.preventDefault();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (!event.repeat) void submit();
    }
  };

  const onChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    const el = event.currentTarget;
    setReassign(null);
    setActive(null);
    edit(el.value, el.selectionStart ?? el.value.length);
    setDismissed(null);
  };

  const onSelect = () => {
    const el = field.current;
    if (el !== null) setCaret(el.selectionStart ?? el.value.length);
  };

  const removeLabel = repeating
    ? "Вернуть исходный черновик"
    : `Убрать исполнителя «${assignment.name}»`;
  const full = state?.access === "full";
  const command =
    !ocr && !summary && !prefix && !draft.cards.length && text.trimStart().startsWith("/");
  const cannotSend =
    disabled ||
    draftLocked ||
    ((waitingForMode || (working && !queueStore)) && !command) ||
    queueView.pending ||
    !!reassign ||
    (!!onProfiles && !profileReady) ||
    !attachmentsReady ||
    ((!session.live || draft.loading) && !command) ||
    (!text.trim() && needsText);
  const sendLabel =
    queueing && !waitingForMode && queue && !command
      ? queue?.mode === "interrupt"
        ? "Прерывать и отправлять"
        : "В очередь"
      : "Отправить";
  const closeModel = useCallback(() => setModelChoice(null), []);
  const controls = useQueuePanel(
    queueStore && {
      field,
      view: queueView,
      busy: working,
      onAction: queueStore.act,
      disabled: !session.live,
      onRefresh: queueStore.refresh,
      onNow: queueing && !cannotSend && !command ? () => void submit(true) : undefined,
    },
  );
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
        const accepts = !summary && !repeating && !disabled && !draftLocked;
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
        if (!summary && !repeating && !disabled && !draftLocked)
          draft.add(Array.from(event.dataTransfer.files));
      }}
    >
      {controls?.panel}
      <div className="composer__meta">
        {client && onProfiles && !readOnly && (
          <ProfilePicker
            client={client}
            sessionId={sessionId}
            disabled={disabled || working || (draftLocked && !switching)}
            ready={profileReady}
            current={profile}
            currentModel={state?.model}
            reload={reload}
            onBusy={setSwitching}
            onSettings={onProfiles}
            startProfileChat={startProfileChat}
            openRequest={leadRequest ? () => setLeadRequest(false) : undefined}
            profileRequest={profileRequest}
            onRequestHandled={onRequestHandled}
          />
        )}
        {summary && (
          <button
            type="button"
            className="badge"
            title="Убрать сводку и очистить поле"
            disabled={draftLocked}
            onClick={() => {
              finishSummary();
              edit("", 0);
            }}
          >
            Сводка · только текст <Icon name="close" size={14} />
          </button>
        )}
        {summary && profile?.recipients?.length ? (
          <details className="profile-summary">
            <summary className="disclosure">Получатели сводки</summary>
            <ProfileRecipients recipients={profile.recipients} />
          </details>
        ) : null}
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
            aria-label={
              profile ? `Модель профиля: ${state.model}` : `Сменить модель: ${state.model}`
            }
            aria-expanded={modelChoice !== null}
            title={profile ? "Модель задаётся в профиле" : "Сменить модель"}
            disabled={disabled || working}
            onClick={() => {
              if (profile) {
                onProfiles?.();
                return;
              }
              if (modelChoice !== null) setModelChoice(null);
              else void run("/model");
            }}
          >
            {state.model}
          </button>
        )}
        {original && canvas?.preview && (
          <button
            type="button"
            className="canvas-target"
            aria-label={`Открыть оригинал · ${original.displayName}`}
            onClick={() => canvas.preview?.({ kind: "material", material: original })}
          >
            <span>Открыть оригинал</span>
          </button>
        )}
        {ocr && (
          <button
            type="button"
            className="canvas-target"
            title={`Убрать распознанный текст · ${ocr.label}`}
            aria-label={`Убрать распознанный текст · ${ocr.label}`}
            disabled={disabled || draftLocked}
            onClick={() => {
              selection?.set(null);
              field.current?.focus();
            }}
          >
            <Icon name="pin" size={16} />
            <span>Распознано · {ocr.label}</span>
            <Icon name="close" size={14} />
          </button>
        )}
        {assignment.name && (
          <button
            type="button"
            className="canvas-target"
            aria-label={removeLabel}
            title={repeating ? `${assignment.name} · ${removeLabel}` : removeLabel}
            disabled={disabled || draftLocked}
            onClick={() => {
              setHint(null);
              if (repeating) assignment.restore();
              else edit(text, caret, "");
              field.current?.focus();
            }}
          >
            <Icon name="personal" size={16} />
            <span>@{assignment.name}</span>
            <Icon name="close" size={14} />
          </button>
        )}
        {repeating && (
          <span role="status">Исходный черновик сохранён. Поручение без вложений и холста.</span>
        )}
        {assignmentStatus && (
          <span role="status">
            {assignmentStatus}
            {reassign && catalog && " Esc — вернуться к черновику."}
          </span>
        )}
        {!summary && !repeating && canvas?.active && (
          <button
            type="button"
            className="canvas-target"
            aria-pressed={!!target}
            aria-label={`Адресовать запрос холсту «${canvas.active.title}»`}
            title={`${target ? "Отключить" : "Подключить"} холст «${canvas.active.title}»`}
            disabled={disabled || draftLocked}
            onClick={() => {
              setDetached(target && canvas.active ? canvas.active.id : null);
              field.current?.focus();
            }}
          >
            <Icon name={target ? "pin" : "plus"} size={16} />
            <span>
              {target ? "Холст" : "Подключить холст"} · {canvas.active.title}
            </span>
            {target && <Icon name="close" size={14} />}
          </button>
        )}
        {telegramActive && working && hint === null ? (
          <span className="composer__hint" role="status">
            {status === "waiting"
              ? "Запрос из Telegram ждёт подтверждения."
              : "Luna отвечает в Telegram."}
          </span>
        ) : (
          hint !== null && (
            <span className="composer__hint" role="status">
              {hint}
            </span>
          )
        )}
        {controls?.badge}
      </div>
      {overLimit && (
        <p className="material__error" role="alert">
          В одном сообщении можно отправить до {MAX_MESSAGE_FILES} файлов. Уберите лишние вложения.
        </p>
      )}
      {draft.ocr.pending && (
        <span className="composer__hint" role="status">
          Проверяю страницы…
        </span>
      )}
      {draft.ocr.failed && (
        <p className="material__error" role="alert">
          Не удалось проверить оригинал. Уберите распознанный текст и выберите страницы заново.
        </p>
      )}
      {imageConflict && (
        <p className="material__error" role="alert">
          Отправьте изображение отдельно или уберите распознанный текст.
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
      {recovery}
      {controls?.strip}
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
            className={popup.kind === "assignments" ? "suggest suggest--assignments" : "suggest"}
            role="listbox"
            aria-label={
              popup.kind === "commands"
                ? "Команды"
                : popup.kind === "files"
                  ? "Файлы"
                  : reassign
                    ? "Выберите исполнителя"
                    : "Исполнители и файлы"
            }
          >
            {popup.options.map((option, index) => (
              // biome-ignore lint/a11y/useKeyWithClickEvents: у combobox фокус и клавиши остаются на поле, Enter и Tab вызывают accept
              <div
                key={optionKey(option)}
                id={optionId(index)}
                role="option"
                aria-selected={index === shownActive}
                tabIndex={-1}
                aria-disabled={option.agent?.issue ? true : undefined}
                className={option.agent ? "suggest__item suggest__specialist" : "suggest__item"}
                onMouseDown={(event) => {
                  // фокус остаётся в поле
                  event.preventDefault();
                  if (event.button === 0 && popup !== null) accept(popup, index);
                }}
                onClick={(event) => {
                  // Активация без mousedown, например экранным диктором.
                  if (event.detail === 0 && popup) accept(popup, index);
                }}
              >
                {option.agent && <Icon name="personal" size={16} />}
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
            if (!disabled && !draftLocked && !repeating) {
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
          aria-label={canvas ? "Добавить файлы или холст" : "Добавить файлы"}
          title={canvas ? "Добавить файлы или холст" : "Добавить файлы"}
          aria-haspopup={canvas ? "menu" : undefined}
          aria-expanded={canvas ? addOpen : undefined}
          onMouseDown={(event) => {
            // При повторном клике меню закрывает onClick, без гонки с onBlur.
            if (addOpen) event.preventDefault();
          }}
          disabled={disabled || draftLocked || summary || repeating}
          onClick={() => {
            if (canvas) setAddOpen(!addOpen);
            else pickFiles();
          }}
        >
          <Icon name="plus" size={18} />
        </button>
        {canvas && (
          <input
            hidden
            type="file"
            aria-label="Файл для просмотра"
            ref={previewFile}
            accept={previewAccept}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) canvas.preview?.({ kind: "local", file });
              e.target.value = "";
            }}
          />
        )}
        {canvas && addOpen && !disabled && !draftLocked && (
          <AddMenu
            onView={() => {
              closeAdd();
              previewFile.current?.click();
            }}
            onBrowse={() => {
              closeAdd();
              canvas.preview?.({ kind: "site", url: "" });
            }}
            busy={canvas.busy}
            close={closeAdd}
            onFiles={() => {
              closeAdd();
              pickFiles();
            }}
            onCreate={() => {
              closeAdd();
              canvas.create();
            }}
          />
        )}
        <textarea
          ref={field}
          className="composer__input"
          onPointerDown={(event) => {
            event.currentTarget.dataset.pointerFocus = "";
          }}
          onBlur={(event) => {
            delete event.currentTarget.dataset.pointerFocus;
            if (reassign || showAgents) {
              setReassign(null);
              setDismissed(text);
            }
          }}
          rows={1}
          value={sendingFiles ? "" : text}
          placeholder={target ? "Как изменить холст?" : compact ? PLACEHOLDER_SHORT : PLACEHOLDER}
          aria-label="Сообщение для Luna"
          role="combobox"
          aria-autocomplete="list"
          aria-description={assignment.name ? `Исполнитель — ${assignment.name}` : undefined}
          aria-expanded={popup !== null}
          aria-controls={popup === null ? undefined : listId}
          aria-activedescendant={selectedId}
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
            if (!summary && !repeating && !disabled && !draftLocked) draft.add(files);
          }}
        />
        {/* При смене действия отпускание пробела не должно нажать новую кнопку. */}
        {working && (!queueStore || cannotSend) ? (
          <button
            key="stop"
            ref={queueButton}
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
            key={sendLabel}
            ref={queueButton}
            type="button"
            className="composer__btn composer__btn--send"
            aria-label={sendLabel}
            title={`${sendLabel} (Enter)`}
            disabled={cannotSend}
            onClick={() => void submit()}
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
          hideScope={fullAsk.cancelled === null}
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
