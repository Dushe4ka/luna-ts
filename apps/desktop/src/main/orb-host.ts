import { createRequire } from "node:module";
import { join } from "node:path";
import { QueueAction } from "@luna/protocol";
import type { BrowserWindow, IpcMainEvent } from "electron";
import {
  MAX_ORB_FILE,
  MAX_ORB_FILES,
  MAX_ORB_TOTAL,
  ORB_IPC,
  type OrbCommand,
  type OrbEvent,
  type OrbFile,
  type OrbSnapshot,
  orbPrefs,
} from "../shared/orb.ts";
import { readJson, writeJson } from "./jsonfile.ts";
import { type OrbDesktop, OrbWindows } from "./orb-windows.ts";
import { isTrustedSender, secureWebPreferences } from "./window.ts";

function validFile(f: OrbFile) {
  return (
    f &&
    typeof f.name === "string" &&
    f.name.length <= 512 &&
    !/[\\/]/.test(f.name) &&
    f.bytes instanceof ArrayBuffer &&
    f.bytes.byteLength <= MAX_ORB_FILE
  );
}
function validFiles(files: OrbFile[]) {
  return (
    Array.isArray(files) &&
    files.length <= MAX_ORB_FILES &&
    files.every(validFile) &&
    files.reduce((total, f) => total + f.bytes.byteLength, 0) <= MAX_ORB_TOTAL
  );
}
type HostDesktop = OrbDesktop &
  Pick<
    typeof import("electron"),
    "app" | "BrowserWindow" | "clipboard" | "globalShortcut" | "ipcMain"
  >;

export function createOrbHost(
  main: BrowserWindow,
  url: string,
  origin: string,
  preload: string,
  desktop: HostDesktop = createRequire(import.meta.url)("electron"),
) {
  const { app, BrowserWindow: WindowClass, clipboard, globalShortcut, ipcMain } = desktop;
  const folder = app.getPath("userData");
  const file = join(folder, "orb.json");
  const windows = new Map<"orb" | "panel", BrowserWindow>();
  const shortcuts: string[] = [];
  let shortcutGeneration = 0;
  let pendingFiles: OrbFile[] | undefined;
  let pendingError = "";
  let chatReady = false;
  let queueState: Extract<OrbCommand, { type: "queueState" }> = { type: "queueState", view: null };
  let panelReady = false;
  let receipt: string | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  function clearReceipt() {
    clearTimeout(deadline);
    receipt = undefined;
  }
  function chatGone() {
    chatReady = false;
    queueState = { type: "queueState", view: null };
    send(windows.get("panel"), queueState);
    if (receipt)
      send(windows.get("panel"), {
        type: "problem",
        message: "Связь прервалась. Проверьте задачу перед повторной отправкой.",
      });
    clearReceipt();
  }
  function resetRenderer() {
    chatGone();
    controller.setFirstRun(null);
    unregister();
  }
  main.webContents.on("did-start-loading", resetRenderer);
  main.webContents.on("render-process-gone", resetRenderer);
  let state: OrbSnapshot = {
    prefs: orbPrefs(readJson(file)),
    status: "idle",
    answer: "",
    view: "input",
    visible: false,
    ticket: 0,
    paste: "",
    paused: false,
  };
  function send(target: BrowserWindow | undefined, event: OrbEvent) {
    if (target && !target.isDestroyed()) target.webContents.send(ORB_IPC.event, event);
  }
  function publish() {
    send(windows.get("orb"), {
      type: "snapshot",
      data: {
        ...state,
        viewedSources: undefined,
        citations: undefined,
        speakers: undefined,
        paste: "",
        answer: "",
      },
    });
    send(windows.get("panel"), { type: "snapshot", data: state });
  }
  function create(role: "orb" | "panel") {
    const win = new WindowClass({
      width: role === "panel" ? state.prefs.width : 128,
      height: role === "panel" ? state.prefs.height : 128,
      frame: false,
      transparent: true,
      show: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      hasShadow: false,
      resizable: false,
      fullscreenable: false,
      acceptFirstMouse: true,
      webPreferences: secureWebPreferences(preload),
    });
    windows.set(role, win);
    if (role === "panel") panelReady = false;
    win.setMenu(null);
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (event) => event.preventDefault());
    win.on("closed", () => {
      if (windows.get(role) === win) windows.delete(role);
    });
    void win.loadURL(`${url}#${role}`).catch(() => {
      if (!win.isDestroyed()) win.destroy();
    });
    return win;
  }
  const controller = new OrbWindows(
    {
      main,
      create,
      prefs: state.prefs,
      file: join(folder, "orb-mode.json"),
      onLimit(width, height) {
        send(windows.get("panel"), { type: "limit", width, height });
      },
      onDismiss() {
        state.visible = false;
        pendingFiles = undefined;
        pendingError = "";
        state.paste = "";
        publish();
      },
    },
    desktop,
  );
  function open(view: "input" | "menu", paste = "") {
    if (!state.prefs.enabled || !controller.isOrb()) return;
    state = { ...state, visible: true, view, ticket: state.ticket + 1, paste };
    controller.open();
    publish();
  }
  function unregister() {
    shortcutGeneration++;
    for (const key of shortcuts) globalShortcut.unregister(key);
    shortcuts.length = 0;
  }
  function register() {
    unregister();
    if (controller.blocked || !state.prefs.enabled) return;
    const generation = shortcutGeneration;
    for (const paste of [false, true]) {
      const key = `${(process.platform === "win32" ? "Control+Alt" : "Alt") + (paste ? "+Shift" : "")}+Space`;
      try {
        if (
          globalShortcut.register(key, async () => {
            if (generation !== shortcutGeneration) return;
            const text = paste ? (await clipboard.readText().catch(() => "")).slice(0, 100000) : "";
            if (generation !== shortcutGeneration) return;
            if (controller.isOrb()) open("input", text);
            else {
              controller.expand();
              send(main, { type: "pasteMain", text });
            }
          })
        )
          shortcuts.push(key);
      } catch {
        /* An unavailable accelerator must not prevent using the orb. */
      }
    }
  }
  function receive(e: IpcMainEvent, c: OrbCommand) {
    const frame = e.senderFrame;
    if (
      !frame ||
      !isTrustedSender({ url: frame.url, isMainFrame: frame.parent === null }, origin) ||
      !c ||
      typeof c !== "object"
    )
      return;
    const owner = e.sender === main.webContents;
    const fromPanel = e.sender === windows.get("panel")?.webContents;
    const fromOrb = e.sender === windows.get("orb")?.webContents;
    if (owner) {
      switch (c.type) {
        case "firstRun":
          if (typeof c.wizard !== "boolean") return;
          controller.setFirstRun(c.wizard);
          register();
          break;
        case "chatReady":
          if (c.ready) chatReady = true;
          else chatGone();
          break;
        case "configure": {
          const next = orbPrefs(c.prefs);
          const changed = next.enabled !== state.prefs.enabled;
          state.prefs = next;
          writeJson(file, { ...next });
          if (!next.enabled) {
            state.visible = false;
            state.paused = false;
            pendingFiles = undefined;
          }
          controller.configure(next);
          if (changed) register();
          publish();
          break;
        }
        case "collapse":
          if (state.prefs.enabled) controller.collapse();
          break;
        case "queueState":
          queueState = c;
          send(windows.get("panel"), c);
          break;
        case "profileResult":
          send(windows.get("panel"), c);
          break;
        case "report":
          state.speakers = c.speakers;
          state.citations = c.citations;
          state.viewedSources = c.viewedSources;
          state.status = c.status;
          state.answer = typeof c.answer === "string" ? c.answer.slice(-32000) : "";
          publish();
          break;
        case "accepted":
          if (!receipt || receipt !== c.id) return;
          clearReceipt();
          send(windows.get("panel"), c);
          break;
      }
      return;
    }
    if (controller.blocked || !state.prefs.enabled || (!fromOrb && !fromPanel)) return;
    if (c.type === "ready") {
      publish();
      if (fromPanel) {
        panelReady = true;
        send(windows.get("panel"), queueState);
        if (pendingError) {
          send(windows.get("panel"), { type: "fileError", message: pendingError });
          pendingError = "";
        }
      }
      if (fromPanel && pendingFiles) {
        send(windows.get("panel"), { type: "drop", attachments: pendingFiles });
        pendingFiles = undefined;
      }
      return;
    }
    if (!controller.isOrb()) return;
    if (fromOrb && c.type === "move" && Number.isFinite(c.dx) && Number.isFinite(c.dy)) {
      controller.move(c.dx, c.dy);
      return;
    }
    if (fromOrb && c.type === "fileError" && typeof c.message === "string") {
      pendingFiles = undefined;
      pendingError = c.message.slice(0, 256);
      open("input");
      if (panelReady && pendingError) {
        send(windows.get("panel"), { type: "fileError", message: pendingError });
        pendingError = "";
      }
      return;
    }
    if (fromOrb && c.type === "drop" && validFiles(c.attachments)) {
      const loaded = windows.get("panel");
      pendingError = "";
      pendingFiles = c.attachments;
      open("input");
      if (loaded && !loaded.isDestroyed() && panelReady) {
        send(loaded, c);
        pendingFiles = undefined;
      }
      return;
    }
    if (c.type === "menu" || c.type === "input") {
      open(c.type);
      return;
    }
    if (!fromPanel) return;
    if (c.type === "resize") {
      if (Number.isFinite(c.width) && Number.isFinite(c.height))
        controller.resize(
          Math.min(680, Math.max(200, c.width)),
          Math.min(700, Math.max(44, c.height)),
        );
      return;
    }
    if (!state.visible) return;
    switch (c.type) {
      case "refreshProfile":
        if (chatReady) send(main, { type: "refreshProfile" });
        break;
      case "profiles":
        if (
          typeof c.request !== "string" ||
          c.request.length > 64 ||
          (c.key !== undefined && (typeof c.key !== "string" || c.key.length > 64))
        )
          return;
        if (chatReady && !receipt && !state.paused) send(main, c);
        else
          send(windows.get("panel"), {
            type: "profileResult",
            request: c.request,
            result: { error: "Дождитесь подключения к Luna." },
          });
        break;
      case "close":
        controller.dismiss();
        break;
      case "history":
        if (
          c.sourceId !== undefined &&
          !state.citations?.some((x) => x.sourceId === c.sourceId) &&
          !state.viewedSources?.some((x) => x.sourceId === c.sourceId)
        )
          return;
        controller.expand();
        send(main, c);
        break;
      case "settings":
      case "window":
        controller.expand();
        send(main, c);
        break;
      case "quit":
        app.quit();
        break;
      case "pause":
        state.paused = !state.paused;
        publish();
        controller.dismiss();
        break;
      case "new":
      case "stop":
        send(main, c);
        break;
      case "paste":
        if (state.view === "input" && e.sender.isFocused()) e.sender.paste();
        break;
      case "queueRefresh":
        if (chatReady && !state.paused) send(main, { type: "queueRefresh" });
        break;
      case "queueAction": {
        if (
          !chatReady ||
          state.paused ||
          !queueState.view?.queue ||
          queueState.view.queue.sessionId !== c.sessionId
        )
          return;
        const action = QueueAction.safeParse(c.action);
        if (action.success && action.data.action !== "send" && action.data.action !== "mode")
          send(main, { type: "queueAction", sessionId: c.sessionId, action: action.data });
        break;
      }
      case "send":
        if (!chatReady || receipt || typeof c.id !== "string" || !c.id) {
          send(windows.get("panel"), {
            type: "problem",
            message: "Чат пока недоступен. Откройте окно Luna и проверьте подключение.",
          });
          return;
        }
        if (
          state.paused ||
          (c.now !== undefined && typeof c.now !== "boolean") ||
          (c.expectedMode !== undefined &&
            c.expectedMode !== "queue" &&
            c.expectedMode !== "interrupt") ||
          (c.sessionId !== undefined && c.sessionId !== queueState.view?.queue?.sessionId) ||
          typeof c.text !== "string" ||
          c.text.length > 100000 ||
          !validFiles(c.attachments)
        ) {
          send(windows.get("panel"), {
            type: "problem",
            message: "Проверьте размер текста и вложения или снимите паузу.",
          });
          return;
        }
        receipt = c.id;
        deadline = setTimeout(() => {
          clearReceipt();
          send(windows.get("panel"), {
            type: "problem",
            message: "Нет подтверждения. Проверьте задачу перед повторной отправкой.",
          });
        }, 150000);
        send(main, c);
        break;
    }
  }
  ipcMain.on(ORB_IPC.command, receive);
  return {
    blocked: () => controller.blocked,
    start: (showMain = false) => controller.start(showMain),
    expand: () => controller.expand(),
    destroy() {
      unregister();
      clearReceipt();
      if (!main.isDestroyed()) {
        main.webContents.off("did-start-loading", resetRenderer);
        main.webContents.off("render-process-gone", resetRenderer);
      }
      ipcMain.removeListener(ORB_IPC.command, receive);
      controller.destroy();
    },
  };
}
