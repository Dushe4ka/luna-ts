// Мост preload: renderer видит только `window.luna`, без Node и без `ipcRenderer` целиком.
import { contextBridge, type IpcRendererEvent, ipcRenderer, webUtils } from "electron";
import { IPC, type LunaBridge, type Platform, type ServerState } from "../shared/bridge.ts";
import { ORB_IPC, type OrbEvent } from "../shared/orb.ts";

declare const window: {
  addEventListener(
    type: "dragover" | "drop",
    listener: (event: { preventDefault(): void }) => void,
  ): void;
};

const bridge: Required<LunaBridge> = {
  orbCommand: (command) => ipcRenderer.send(ORB_IPC.command, command),
  onOrb(cb) {
    const receive = (_event: IpcRendererEvent, event: OrbEvent) => cb(event);
    ipcRenderer.on(ORB_IPC.event, receive);
    return () => {
      ipcRenderer.removeListener(ORB_IPC.event, receive);
    };
  },
  server: () => ipcRenderer.invoke(IPC.server),
  onServerState(cb) {
    // `fresh` — рассылка уже пришла: ответ на запрос текущего состояния устарел
    let fresh = false;
    let active = true;
    const listener = (_event: IpcRendererEvent, state: ServerState) => {
      fresh = true;
      cb(state);
    };
    ipcRenderer.on(IPC.serverState, listener);
    // текущее состояние — сразу: рассылка могла пройти до подписки
    void ipcRenderer.invoke(IPC.getServerState).then((state: ServerState) => {
      if (active && !fresh) cb(state);
    });
    return () => {
      active = false;
      ipcRenderer.removeListener(IPC.serverState, listener);
    };
  },
  retryServer: () => ipcRenderer.invoke(IPC.retryServer),
  replaceServer: () => ipcRenderer.invoke(IPC.replaceServer),
  pickFolder: () => ipcRenderer.invoke(IPC.pickFolder),
  prepareResultExport: (sessionId, id) =>
    ipcRenderer.invoke(IPC.prepareResultExport, sessionId, id),
  saveResultAs: (sessionId, id) => ipcRenderer.invoke(IPC.saveResultAs, sessionId, id),
  startResultDrag: (handle) => ipcRenderer.invoke(IPC.startResultDrag, handle),
  describeDocuments: (id, paths) => ipcRenderer.invoke(IPC.describeDocuments, id, paths),
  openDocument: (id, path, action) => ipcRenderer.invoke(IPC.openDocument, id, path, action),
  openPath: (path) => ipcRenderer.invoke(IPC.openPath, path),
  openExternal: (url) => ipcRenderer.invoke(IPC.openExternal, url),
  listFiles: (workdir, prefix) => ipcRenderer.invoke(IPC.listFiles, workdir, prefix),
  fileExists: (workdir, path) => ipcRenderer.invoke(IPC.fileExists, workdir, path),
  pathForFile(file) {
    // не `File` (или подделка из JS) — исключение; для окна это «не с диска»
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return "";
    }
  },
  setOpenTask: (sessionId) => ipcRenderer.send(IPC.setOpenTask, sessionId),
  onOpenTask(cb) {
    const listener = (_event: IpcRendererEvent, task: { id: string; workdir: string }) => cb(task);
    ipcRenderer.on(IPC.openTask, listener);
    return () => {
      ipcRenderer.removeListener(IPC.openTask, listener);
    };
  },
  platform: process.platform as Platform,
};

contextBridge.exposeInMainWorld("luna", bridge);

// Обработчики renderer получают drop первыми. Отменяем штатный переход Chromium на
// брошенный URL или файл, даже если drop пришёл за пределами поля ввода.
window.addEventListener("dragover", (event) => event.preventDefault());
window.addEventListener("drop", (event) => event.preventDefault());
