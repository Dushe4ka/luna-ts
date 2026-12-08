/** @jsxImportSource react */

import { useCallback, useEffect, useState } from "react";
import type { LunaBridge } from "../../shared/bridge.ts";
import { Composer } from "./components/Composer.tsx";
import { ConstellationBackground } from "./components/ConstellationBackground.tsx";
import { defaultMakeClient, type MakeClient, useConnection } from "./state/connection.ts";
import { useSessionCache } from "./state/session-cache.ts";
import { useTheme } from "./state/theme.ts";
import { Chat } from "./views/Chat.tsx";
import { Connecting, LostBanner } from "./views/Connecting.tsx";
import { type TaskSlot, Workshop } from "./views/Workshop.tsx";

interface AppProps {
  bridge?: LunaBridge;
  makeClient?: MakeClient;
}

export function App({ bridge = window.luna, makeClient = defaultMakeClient }: AppProps) {
  useTheme();
  const { state, client } = useConnection(bridge, makeClient);
  const ready = state.kind === "ready" || state.kind === "lost";
  // после первого клиента «Мастерская» не размонтируется при потере связи: выбор, открытая
  // задача и фильтр переживают переподключение, новый клиент просто подменяет старый
  const [hadClient, setHadClient] = useState(false);
  useEffect(() => {
    if (client !== null) setHadClient(true);
  }, [client]);
  // ленты задач живут, пока жив клиент: переключение задач не обрывает идущий ход
  const sessions = useSessionCache(client);
  // одна функция на мост: Markdown не пересобирает настройки на каждую перерисовку
  const openExternal = useCallback((url: string) => bridge.openExternal(url), [bridge]);
  const listFiles = useCallback(
    (workdir: string, prefix: string) => bridge.listFiles(workdir, prefix),
    [bridge],
  );
  const renderTask = useCallback(
    (slot: TaskSlot) => (
      <Chat
        key={slot.sessionId}
        {...slot}
        cache={sessions}
        openExternal={openExternal}
        composer={(session) => <Composer {...slot} session={session} listFiles={listFiles} />}
      />
    ),
    [sessions, openExternal, listFiles],
  );
  return (
    <div className="app">
      {/* Настройка «Фон» появится вместе с настройками; пока включён, средняя плотность */}
      <ConstellationBackground density="medium" />
      {ready ? (
        <>
          {state.kind === "lost" && <LostBanner />}
          {client === null && !hadClient ? (
            <main className="connecting" aria-busy="true">
              <p className="connecting__title">Подключаюсь к Luna…</p>
            </main>
          ) : (
            <Workshop client={client} bridge={bridge} renderTask={renderTask} />
          )}
        </>
      ) : (
        <Connecting state={state} onRetry={() => void bridge.retryServer()} />
      )}
    </div>
  );
}
