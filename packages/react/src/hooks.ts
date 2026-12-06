/**
 * React-хуки над хранилищами `@luna/react`. Без JSX и без рендерера: работают в OpenTUI,
 * браузере и React Native.
 */
import type { LunaClient } from "@luna/client";
import type { CommandInfo } from "@luna/protocol";
import { useEffect, useState, useSyncExternalStore } from "react";
import { FALLBACK_COMMANDS } from "./commands.ts";
import type { SessionStore, SessionView } from "./session-store.ts";
import type { SessionsStore, SessionsView } from "./sessions-store.ts";

/** Снимок ленты сессии; перерисовка — не чаще раза за «кадр» планировщика хранилища. */
export function useLunaSession(store: SessionStore): SessionView {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

/** Снимок списка сессий папки. */
export function useSessions(store: SessionsStore): SessionsView {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

/**
 * Команды для автодополнения: {@link FALLBACK_COMMANDS}, пока не пришёл список сервера
 * (`client.commands(workdir)`, один запрос на пару клиент/папка), и при ошибке запроса.
 * Поздний ответ (после смены `client`/`workdir` или размонтирования) отбрасывается.
 *
 * `client` должен быть стабильным (один объект на всё время жизни компонента, например из
 * контекста или `useMemo`): новый объект на каждый рендер — это новый запрос на каждый рендер.
 */
export function useCommands(
  client: Pick<LunaClient, "commands">,
  workdir: string,
): readonly CommandInfo[] {
  const [commands, setCommands] = useState<readonly CommandInfo[]>(FALLBACK_COMMANDS);
  useEffect(() => {
    let live = true;
    setCommands(FALLBACK_COMMANDS);
    client.commands(workdir).then(
      (list) => {
        if (live) setCommands(list);
      },
      () => {
        // нет списка сервера — остаётся запасной (как Python TUI)
      },
    );
    return () => {
      live = false;
    };
  }, [client, workdir]);
  return commands;
}
