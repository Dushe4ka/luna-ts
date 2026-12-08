// Контракт моста main <-> renderer (общий для preload и renderer).

export type ServerConnection = { url: string; token: string; version: string };

export type ServerState =
  | { kind: "starting" }
  | { kind: "ready"; url: string }
  | { kind: "lost"; retrying: boolean }
  | { kind: "failed"; message: string; logPath: string }
  | { kind: "busy-other"; version: string };

export type Platform = "darwin" | "win32" | "linux";

export interface LunaBridge {
  /** Адрес и токен сервера; отклоняется, пока сервер не готов. */
  server(): Promise<ServerConnection>;
  /** Подписка на состояние сервера; текущее состояние приходит сразу. Возвращает отписку. */
  onServerState(cb: (s: ServerState) => void): () => void;
  /** «Повторить»: запустить сервер заново. */
  retryServer(): Promise<void>;
  pickFolder(): Promise<string | null>;
  /** «Показать в папке». */
  openPath(path: string): Promise<void>;
  /** Открыть ссылку в системном браузере; в офлайне — скопировать в буфер обмена. */
  openExternal(url: string): Promise<"opened" | "copied">;
  /** Файлы для `@`: относительные пути (через `/`) внутри `workdir`, не больше 50. */
  listFiles(workdir: string, prefix: string): Promise<string[]>;
  /**
   * Путь на диске для `File` из перетаскивания (`webUtils.getPathForFile`): в sandbox
   * renderer сам его не видит. Пустая строка — файл не с диска.
   */
  pathForFile(file: File): string;
  platform: Platform;
}

/** Каналы IPC (preload `invoke`/`on` <-> main `handle`/`send`). */
export const IPC = {
  server: "luna:server",
  serverState: "luna:server-state",
  getServerState: "luna:get-server-state",
  retryServer: "luna:retry-server",
  pickFolder: "luna:pick-folder",
  openPath: "luna:open-path",
  openExternal: "luna:open-external",
  listFiles: "luna:list-files",
} as const;
