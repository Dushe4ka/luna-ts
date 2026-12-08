/** @jsxImportSource react */

import type { LunaBridge } from "../../shared/bridge.ts";
import { ConstellationBackground } from "./components/ConstellationBackground.tsx";
import { defaultMakeClient, type MakeClient, useConnection } from "./state/connection.ts";
import { useTheme } from "./state/theme.ts";
import { Connecting, LostBanner } from "./views/Connecting.tsx";

interface AppProps {
  bridge?: LunaBridge;
  makeClient?: MakeClient;
}

export function App({ bridge = window.luna, makeClient = defaultMakeClient }: AppProps) {
  useTheme();
  const { state, client } = useConnection(bridge, makeClient);
  const ready = state.kind === "ready" || state.kind === "lost";
  return (
    <div className="app">
      {/* Настройка «Фон» появится вместе с настройками; пока включён, средняя плотность */}
      <ConstellationBackground density="medium" />
      {ready ? (
        <>
          {state.kind === "lost" && <LostBanner />}
          {/* «Мастерская» появится в следующих задачах */}
          <main className="workshop" data-connected={client !== null} />
        </>
      ) : (
        <Connecting state={state} onRetry={() => void bridge.retryServer()} />
      )}
    </div>
  );
}
