/** @jsxImportSource react */
// Открытая задача: лента и место под поле ввода (поле — отдельная задача).
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { LunaBridge } from "../../../shared/bridge.ts";
import {
  describeTaskError,
  restartText,
  SERVER_INTERRUPTED,
} from "../../../shared/server-errors.ts";
import { useCanvas } from "../canvas/context.ts";
import { useChatSchedules } from "../components/ChatSchedules.tsx";
import type { DocumentActions } from "../components/Documents.tsx";
import { Feed } from "../components/Feed.tsx";
import { Icon } from "../components/Icon.tsx";
import { MessageActionsContext } from "../components/MessageActions.tsx";
import { QuestionDock } from "../components/QuestionCard.tsx";
import { ThreadContext } from "../components/TurnTrail.tsx";
import { useChatAutomations } from "../components/useChatAutomations.tsx";
import { useMessageActions } from "../components/useMessageActions.ts";
import { isCustomServerDown } from "../lib/model-error.ts";
import { format as previewFormat } from "../preview/sources.ts";
import { useSource } from "../preview/useSource.tsx";
import { WORKING_STATUSES } from "../state/projects.ts";
import { type DecisionKind, type SessionApi, useSession } from "../state/session.ts";
import { type SessionCache, sessionKey } from "../state/session-cache.ts";
import type { TaskSlot } from "./Workshop.tsx";

/** Сколько висит строка «ссылка скопирована», мс. */
const STATUS_MS = 4_000;

export interface ChatProps extends TaskSlot {
  documents?: Pick<LunaBridge, "describeDocuments" | "openDocument">;
  /** Открыть ссылку системным браузером (в офлайне — копируется). */
  openExternal: (url: string) => Promise<"opened" | "copied">;
  /** Хранилища лент на время жизни клиента (`useSessionCache`). */
  cache: SessionCache | null;
  /** Поле ввода под лентой; получает действия ленты. */
  composer?: (session: SessionApi) => ReactNode;
  /** Имена своих серверов модели: их сетевая ошибка получает подсказку. */
  customProviders?: ReadonlySet<string>;
  /** «Проверить подключение»: открыть Настройки → Модель и сервер. */
  onCheckConnection?: () => void;
  /** Есть ли файл в папке (мост): карточка записи — «создать» или «перезаписать». */
  fileExists?: (workdir: string, path: string) => Promise<boolean | null>;
}

/** Подсказка под ошибкой недоступного своего сервера модели (спека «Ошибки»). */
export const SERVER_DOWN_TITLE = "Свой сервер модели недоступен";
export const SERVER_DOWN_HINT = "Проверьте адрес в Настройки → Модель и сервер.";

/** При загрузке истории SessionStore заново выдаёт id, а callId может повторяться. */
function useCanvasRefresh(sessionId: string, { live, view: { items, busy } }: SessionApi) {
  const canvas = useCanvas();
  const refresh = canvas?.sessionId === sessionId ? canvas.refresh : null;
  const previous = useRef<{
    sessionId: string;
    results: number;
    inTurn: boolean;
  } | null>(null);

  useEffect(() => {
    if (!live || !refresh) {
      previous.current = null;
      return;
    }

    // Первый живой снимок задаёт исходную точку, в том числе после переподключения.
    const before = previous.current?.sessionId === sessionId ? previous.current : null;
    let results = 0;
    let active = false;
    for (const item of items) {
      if (item.kind === "user") active = false;
      if (item.kind !== "tool" || item.name !== "canvas") continue;
      if (item.status === "ok") results++;
      // Можно вернуться в кэшированный ход уже после результата. В истории startedAt нет.
      if (item.status === "running" || (!before && item.startedAt !== undefined)) active = true;
    }
    const received = before !== null && results > before.results;
    const inTurn = busy && (active || received || before?.inTurn === true);
    previous.current = { sessionId, results, inTurn };
    if (received || (before?.inTurn && !busy)) refresh(true);
  }, [live, sessionId, items, busy, refresh]);
}

export function Chat({
  onQuestion,
  openAutomation,
  threadNav,
  showAllSteps,
  orbSource,
  client,
  sessionId,
  workdir,
  readOnly,
  status,
  queueRevision,
  noticeRunId,
  interrupted = false,
  hasChangesTab = false,
  openExternal,
  documents,
  cache,
  composer,
  customProviders,
  onCheckConnection,
  fileExists,
}: ChatProps) {
  const session = useSession(cache, sessionId, workdir, {
    readOnly,
    status,
    queueRevision,
    noticeRunId,
  });
  useCanvasRefresh(sessionId, session);
  const { view, decide } = session;
  const question = view.approvals.find((request) => request.name === "ask_user");
  const asking = !readOnly && question !== undefined;
  const [stopError, setStopError] = useState<typeof question>();
  const [stopping, setStopping] = useState<typeof question>();

  async function stopQuestion() {
    if (!client || !session.live || !question || stopping === question) return;
    setStopError(undefined);
    if (view.busy) return session.cancel();
    setStopping(question);
    try {
      if ((await client.cancel(sessionId)) === false) setStopError(question);
    } catch {
      setStopError(question);
    } finally {
      setStopping((current) => (current === question ? undefined : current));
    }
  }

  useEffect(() => {
    if (!asking || !onQuestion) return;
    onQuestion(sessionId);
    return () => onQuestion(null);
  }, [asking, onQuestion, sessionId]);
  const [dock, setDock] = useState<HTMLDivElement | null>(null);
  const composerHost = useRef<HTMLDivElement>(null);
  const wasAsking = useRef(false);
  useEffect(() => {
    if (wasAsking.current && !asking && document.activeElement === document.body) {
      composerHost.current?.querySelector<HTMLTextAreaElement>(".composer__input")?.focus();
    }
    wasAsking.current = asking;
  }, [asking]);
  const automationCards = useChatAutomations(
    view.items,
    readOnly ? null : client,
    sessionId,
    hasChangesTab ? workdir : null,
    openAutomation,
  );
  const scheduleCards = useChatSchedules(
    client,
    sessionId,
    !readOnly && view.items.some((item) => item.kind === "tool" && item.name === "schedule_task"),
  );
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  // отправленные решения — и в ref: второй щелчок до перерисовки не шлёт второе решение
  const sending = useRef(new Set<string>());
  const [note, setNote] = useState<string | null>(null);

  // отправленное решение снято сервером — кнопки той карточки больше не ждут
  useEffect(() => {
    setPending((prev) => {
      const open = new Set(view.approvals.map((a) => a.call_id));
      const next = new Set([...prev].filter((id) => open.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [view.approvals]);

  useEffect(() => {
    if (note === null) return;
    const timer = setTimeout(() => setNote(null), STATUS_MS);
    return () => clearTimeout(timer);
  }, [note]);

  const onDecide = useCallback(
    (callId: string, kind: DecisionKind) => {
      if (sending.current.has(callId)) return;
      sending.current.add(callId);
      setPending((prev) => new Set(prev).add(callId));
      void decide(callId, kind).finally(() => {
        sending.current.delete(callId);
        // не доставлено — запрос остаётся, решить можно снова
        setPending((prev) => {
          const next = new Set(prev);
          next.delete(callId);
          return next;
        });
      });
    },
    [decide],
  );

  const onLink = useCallback(
    (url: string) => {
      void openExternal(url).then(
        (how) => setNote(how === "copied" ? "Нет интернета — ссылка скопирована." : null),
        () => setNote("Не удалось открыть ссылку."),
      );
    },
    [openExternal],
  );

  const preview = useCanvas()?.preview;
  const { openSource, draft, feedback } = useSource(client, sessionId, readOnly);
  useEffect(() => {
    if (!orbSource || !preview) return;
    orbSource.consume();
    void openSource(orbSource.citation);
  }, [orbSource, preview, openSource]);
  const documentActions = useMemo<DocumentActions | undefined>(() => {
    const { describeDocuments, openDocument } = documents ?? {};
    if (!describeDocuments || !openDocument || readOnly || !client) return;
    return {
      openSource,
      draft,
      describe: (paths) => describeDocuments(sessionId, paths),
      open(path, action) {
        if (action === "open" && preview && previewFormat(path)) {
          preview({ kind: "project", path });
          return;
        }
        void openDocument(sessionId, path, action)
          .catch(() => false)
          .then((ok) => {
            setNote(
              ok
                ? null
                : "Не удалось открыть документ. Проверьте, что файл остался в папке задачи.",
            );
          });
      },
    };
  }, [documents, sessionId, readOnly, client, preview, openSource, draft]);

  const last = view.items.at(-1);
  const writing =
    (last?.kind === "assistant" && !last.done && last.text.trim() !== "") ||
    (last?.kind === "tool" && last.status === "running");
  const working = view.busy || (status !== null && WORKING_STATUSES.has(status));
  const queued = status === "queued";
  const { section, actions } = useMessageActions(
    threadNav,
    cache,
    view.items,
    working || !client || !session.live || readOnly || view.approvals.length > 0,
  );
  const thinking = working && !queued && !writing && view.approvals.length === 0;

  // markSeen сразу переводит error в idle. Сохраняем предупреждение до нового хода.
  const key = sessionKey(sessionId, workdir);
  const restart =
    interrupted || ((status === "idle" || status === null) && cache?.interrupted.has(key));
  useEffect(() => {
    if (interrupted) cache?.interrupted.add(key);
    else if (working || status === "done" || status === "error") cache?.interrupted.delete(key);
  }, [cache, key, working, status, interrupted]);
  const showRestart =
    restart && !working && !(last?.kind === "notice" && last.text === SERVER_INTERRUPTED);
  const progress = queued
    ? "В очереди к модели"
    : showRestart
      ? restartText(hasChangesTab && !readOnly && client !== null)
      : null;

  const lastAsk = session.retryText ?? null;
  const canRetry = lastAsk !== null && !working && !readOnly && client !== null && session.live;
  const { send } = session;
  const retry = useCallback(() => {
    if (lastAsk !== null) void send(lastAsk);
  }, [send, lastAsk]);

  const errorHint = useCallback(
    (text: string, isLast: boolean): ReactNode => {
      const serverDown = customProviders !== undefined && isCustomServerDown(text, customProviders);
      const offerRetry = isLast && canRetry && !restart && describeTaskError(text).retry;
      if (!serverDown && !offerRetry) return null;
      return (
        <div className="msg__hint">
          {serverDown && (
            <>
              <p className="msg__hint-title">{SERVER_DOWN_TITLE}</p>
              <p className="msg__hint-text">{SERVER_DOWN_HINT}</p>
            </>
          )}
          <div className="msg__actions">
            {offerRetry && (
              <button type="button" className="btn btn--small" onClick={retry}>
                Повторить
              </button>
            )}
            {serverDown && onCheckConnection !== undefined && (
              <button type="button" className="btn btn--small" onClick={onCheckConnection}>
                Проверить подключение
              </button>
            )}
          </div>
        </div>
      );
    },
    [customProviders, onCheckConnection, canRetry, retry, restart],
  );

  const checkFile = useCallback(
    (path: string) => fileExists?.(workdir, path) ?? Promise.resolve(null),
    [fileExists, workdir],
  );

  return (
    <section ref={section} className="chat" aria-label="Задача">
      <ThreadContext.Provider value={threadNav ?? null}>
        <MessageActionsContext.Provider value={actions}>
          <QuestionDock.Provider value={{ host: dock, cache, sessionKey: key }}>
            <Feed
              scheduleCards={
                automationCards
                  ? (id) => (
                      <>
                        {scheduleCards?.(id)}
                        {automationCards(id)}
                      </>
                    )
                  : scheduleCards
              }
              busy={working}
              showAllSteps={showAllSteps ?? false}
              sessionId={sessionId}
              documents={documentActions}
              items={view.items}
              approvals={view.approvals}
              thinking={thinking}
              activeAuthor={view.activeAuthor}
              offline={client === null}
              locked={!session.live}
              readOnly={readOnly}
              pending={pending}
              onDecide={onDecide}
              onLink={onLink}
              status={note ?? progress}
              errorHint={errorHint}
              fileExists={checkFile}
            />
          </QuestionDock.Provider>
        </MessageActionsContext.Provider>
      </ThreadContext.Provider>
      <div className="chat__bottom">
        {feedback}
        {asking && stopError === question && (
          <p role="alert" className="message-error">
            Не удалось остановить задачу. Попробуйте ещё раз.
          </p>
        )}
        {asking && (
          <div className="question__dock">
            <div ref={setDock} className="question__host" />
            <button
              type="button"
              className="composer__btn composer__btn--stop"
              aria-label="Стоп"
              title="Стоп"
              disabled={!client || !session.live || stopping === question}
              onClick={() => void stopQuestion()}
            >
              <Icon name="stop" />
            </button>
          </div>
        )}
        {/* Не размонтируем черновик и вложения, пока ответ идёт через decide. */}
        {composer && (
          <div ref={composerHost} hidden={asking}>
            {composer(session)}
          </div>
        )}
      </div>
    </section>
  );
}
