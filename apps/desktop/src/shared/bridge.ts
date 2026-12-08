// Контракт моста main <-> renderer (общий для preload и renderer).

export type ServerConnection = { url: string; token: string; version: string };

export type ServerState =
  | { kind: "starting" }
  | { kind: "ready"; url: string }
  | { kind: "lost"; retrying: boolean }
  | { kind: "failed"; message: string; logPath: string }
  | { kind: "busy-other"; version: string };

export interface LunaBridge {
  server(): Promise<ServerConnection>;
  onServerState(cb: (s: ServerState) => void): () => void;
}
