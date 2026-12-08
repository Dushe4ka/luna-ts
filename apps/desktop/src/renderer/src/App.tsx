/** @jsxImportSource react */
import type { LunaBridge } from "../../shared/bridge.ts";
import { defaultMakeClient, type MakeClient, useConnection } from "./state/connection.ts";
import { Connecting, LostBanner } from "./views/Connecting.tsx";

interface AppProps {
  bridge?: LunaBridge;
  makeClient?: MakeClient;
}

export function App({ bridge = window.luna, makeClient = defaultMakeClient }: AppProps) {
  const { state, client } = useConnection(bridge, makeClient);
  if (state.kind === "ready" || state.kind === "lost") {
    return (
      <>
        {state.kind === "lost" && <LostBanner />}
        {/* «Мастерская» появится в следующих задачах */}
        <main className="workshop" data-connected={client !== null} />
      </>
    );
  }
  return <Connecting state={state} onRetry={() => void bridge.retryServer()} />;
}
