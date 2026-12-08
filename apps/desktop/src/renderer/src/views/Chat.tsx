/** @jsxImportSource react */
// Открытая задача: лента и место под поле ввода (поле — отдельная задача).
import type { Scheduler } from "@luna/react";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { Feed } from "../components/Feed.tsx";
import { type DecisionKind, type SessionApi, useSession } from "../state/session.ts";
import type { TaskSlot } from "./Workshop.tsx";

/** Сколько висит строка «ссылка скопирована», мс. */
const STATUS_MS = 4_000;

/** Задача работает без нашего потока (запущена раньше или другим клиентом). */
const WORKING: ReadonlySet<string> = new Set(["running", "queued"]);

export interface ChatProps extends TaskSlot {
  /** Открыть ссылку системным браузером (в офлайне — копируется). */
  openExternal: (url: string) => Promise<"opened" | "copied">;
  scheduler?: Scheduler | undefined;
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
  scheduler,
  composer,
}: ChatProps) {
  const session = useSession(client, sessionId, workdir, { scheduler, readOnly, status });
  const { view, decide } = session;
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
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
      setPending((prev) => new Set(prev).add(callId));
      void decide(callId, kind).finally(() =>
        // не доставлено — запрос остаётся, решить можно снова
        setPending((prev) => {
          const next = new Set(prev);
          next.delete(callId);
          return next;
        }),
      );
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
