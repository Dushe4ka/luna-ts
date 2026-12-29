/** @jsxImportSource react */
import type { LunaClient } from "@luna/client";
import type { AutomationSuggestion } from "@luna/protocol";
import type { Item } from "@luna/react";
import { lazy, Suspense, useMemo } from "react";

const ChatAutomation = lazy(() => import("./ChatAutomation.tsx"));

/** Идентификатор вызова может повторяться в разных ходах. Не читаем каталог при показе ленты. */
export function useChatAutomations(
  items: readonly Item[],
  client: LunaClient | null,
  sessionId: string,
  workdir: string | null,
  open: ((id: string) => void) | undefined,
) {
  const enabled = !!client && !!open;
  const cards = useMemo(() => {
    let turn: string | undefined;
    const index = new Map<string, AutomationSuggestion>();
    if (!enabled) return index;
    for (const item of items) {
      if (item.kind === "user") turn = item.turnId;
      else if (item.kind === "tool" && item.status === "ok" && item.suggestion && turn)
        index.set(turn, item.suggestion);
    }
    return index;
  }, [items, enabled]);
  if (!client || !open || !cards.size) return;
  return (turnId: string) => {
    const suggestion = cards.get(turnId);
    return (
      suggestion && (
        <Suspense fallback={null}>
          <ChatAutomation
            key={turnId}
            {...{ client, sessionId, workdir, turnId, suggestion, open }}
          />
        </Suspense>
      )
    );
  };
}
