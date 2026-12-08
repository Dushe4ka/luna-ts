/** @jsxImportSource react */
// Открытая задача: лента и место под поле ввода (поле — отдельная задача).
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Feed } from "../components/Feed.tsx";
import { type DecisionKind, type SessionApi, useSession } from "../state/session.ts";
import type { SessionCache } from "../state/session-cache.ts";
import type { TaskSlot } from "./Workshop.tsx";

/** Сколько висит строка «ссылка скопирована», мс. */
const STATUS_MS = 4_000;

/** Задача работает без нашего потока (запущена раньше или другим клиентом). */
const WORKING: ReadonlySet<string> = new Set(["running", "queued"]);

export interface ChatProps extends TaskSlot {
  /** Открыть ссылку системным браузером (в офлайне — копируется). */
  openExternal: (url: string) => Promise<"opened" | "copied">;
  /** Хранилища лент на время жизни клиента (`useSessionCache`). */
  cache: SessionCache | null;
  /** Поле ввода под лентой; получает действия ленты. */
  composer?: (session: SessionApi) => ReactNode;
}

export function Chat({
  client,
  sessionId,
  workdir,
  readOnly,
  status,
  openExternal,
  cache,
  composer,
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

  const last = view.items.at(-1);
  const writing =
    (last?.kind === "assistant" && !last.done && last.text.trim() !== "") ||
    (last?.kind === "tool" && last.status === "running");
  const working = view.busy || (status !== null && WORKING.has(status));
  const thinking = working && !writing && view.approvals.length === 0;

  return (
    <section className="chat" aria-label="Задача">
      <Feed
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
      />
      <div className="chat__bottom">{composer?.(session)}</div>
    </section>
  );
}
