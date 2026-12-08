// Подключение renderer к серверу Luna: состояние от главного процесса и клиент протокола.
import { LunaClient } from "@luna/client";
import { useEffect, useState } from "react";
import type { LunaBridge, ServerConnection, ServerState } from "../../../shared/bridge.ts";

export type MakeClient = (conn: ServerConnection) => LunaClient;

/** Клиент протокола; токен живёт только в нём (не в DOM, не в URL). */
export const defaultMakeClient: MakeClient = (conn) =>
  new LunaClient({ baseUrl: conn.url, token: conn.token });

export interface Connection {
  state: ServerState;
  client: LunaClient | null;
}

/**
 * Состояние сервера и `LunaClient`, пока он `ready`. Любая смена состояния закрывает
 * прежний клиент; новый создаётся из `server()` при следующем `ready`.
 */
export function useConnection(
  bridge: LunaBridge = window.luna,
  makeClient: MakeClient = defaultMakeClient,
): Connection {
  const [state, setState] = useState<ServerState>({ kind: "starting" });
  const [client, setClient] = useState<LunaClient | null>(null);

  useEffect(() => bridge.onServerState(setState), [bridge]);

  useEffect(() => {
    if (state.kind !== "ready") return;
    let alive = true;
    let made: LunaClient | null = null;
    bridge.server().then(
      (conn) => {
        if (!alive) return;
        made = makeClient(conn);
        setClient(made);
      },
      () => {
        // сервер успел пропасть: следующее состояние придёт от главного процесса
      },
    );
    return () => {
      alive = false;
      setClient(null);
      if (made !== null) void made.close();
    };
  }, [state, bridge, makeClient]);

  return { state, client };
}
