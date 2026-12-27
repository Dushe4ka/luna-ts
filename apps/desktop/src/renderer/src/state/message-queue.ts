import type { LunaClient } from "@luna/client";
import { EMPTY_QUEUE_VIEW, MessageQueueStore } from "@luna/react";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { onSettingsChanged } from "./settings.ts";

const idle = () => EMPTY_QUEUE_VIEW;
const noop = () => () => {};

/** Одна подписка на уже открытый /stream через queueRevision. Общий режим приходит через settings_changed. */
export function useMessageQueue(
  client: LunaClient | null,
  sessionId: string | null,
  revision?: number,
) {
  const store = useMemo(
    () =>
      client &&
      sessionId &&
      typeof client.messageQueue === "function" &&
      typeof client.queueAction === "function"
        ? new MessageQueueStore(client, sessionId)
        : null,
    [client, sessionId],
  );
  const view = useSyncExternalStore(store?.subscribe ?? noop, store?.getSnapshot ?? idle);
  // biome-ignore lint/correctness/useExhaustiveDependencies: ревизия из /stream инвалидирует снимок чата
  useEffect(() => {
    void store?.refresh();
  }, [store, revision]);
  useEffect(() => (store ? onSettingsChanged(store.refreshMode) : undefined), [store]);
  return { store, view };
}
