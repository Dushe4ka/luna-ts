/** @jsxImportSource react */
// Открытая задача: лента и место под поле ввода (поле — отдельная задача).
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { LunaBridge } from "../../../shared/bridge.ts";
import type { DocumentActions } from "../components/Documents.tsx";
import { Feed } from "../components/Feed.tsx";
import { isCustomServerDown } from "../lib/model-error.ts";
import { WORKING_STATUSES } from "../state/projects.ts";
import { type DecisionKind, type SessionApi, useSession } from "../state/session.ts";
import type { SessionCache } from "../state/session-cache.ts";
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

export function Chat({
  client,
  sessionId,
  workdir,
  readOnly,
  status,
  openExternal,
  documents,
  cache,
  composer,
  customProviders,
  onCheckConnection,
  fileExists,
}: ChatProps) {
  const session = useSession(cache, sessionId, workdir, { readOnly, status });
  const { view, decide } = session;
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

  const documentActions = useMemo<DocumentActions | undefined>(() => {
    const { describeDocuments, openDocument } = documents ?? {};
    if (!describeDocuments || !openDocument || readOnly || !client) return;
    return {
      describe: (paths) => describeDocuments(sessionId, paths),
      open(path, action) {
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
  }, [documents, sessionId, readOnly, client]);

  const last = view.items.at(-1);
  const writing =
    (last?.kind === "assistant" && !last.done && last.text.trim() !== "") ||
    (last?.kind === "tool" && last.status === "running");
  const working = view.busy || (status !== null && WORKING_STATUSES.has(status));
  const thinking = working && !writing && view.approvals.length === 0;

  // «Повторить» под последней ошибкой: отправить последнюю реплику пользователя ещё раз
  const lastUser = view.items.findLast((item) => item.kind === "user");
  const lastAsk = lastUser?.materials?.length ? null : (lastUser?.text ?? null);
  const canRetry = lastAsk !== null && !working && !readOnly && client !== null && session.live;
  const { send } = session;
  const retry = useCallback(() => {
    if (lastAsk !== null) void send(lastAsk);
  }, [send, lastAsk]);

  const errorHint = useCallback(
    (text: string, isLast: boolean): ReactNode => {
      const serverDown = customProviders !== undefined && isCustomServerDown(text, customProviders);
      const offerRetry = isLast && canRetry;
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
    [customProviders, onCheckConnection, canRetry, retry],
  );

  const checkFile = useCallback(
    (path: string) => fileExists?.(workdir, path) ?? Promise.resolve(null),
    [fileExists, workdir],
  );

  return (
    <section className="chat" aria-label="Задача">
      <Feed
        documents={documentActions}
        items={view.items}
        approvals={view.approvals}
        thinking={thinking}
        thought={view.thought}
        offline={client === null}
        locked={!session.live}
        readOnly={readOnly}
        pending={pending}
        onDecide={onDecide}
        onLink={onLink}
        status={note}
        errorHint={errorHint}
        fileExists={checkFile}
      />
      <div className="chat__bottom">{composer?.(session)}</div>
    </section>
  );
}
