import { join } from "node:path";
import { app, BrowserWindow, session, shell } from "electron";
import { cspFor, isExternalUrl, secureWebPreferences } from "./window.ts";

/** Origin локального сервера; Task 3 выставит его, когда сервер готов. */
const serverOrigin: string | null = null;

const devUrl = process.env.ELECTRON_RENDERER_URL;
const devOrigin = devUrl ? new URL(devUrl).origin : null;

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 720,
    minHeight: 520,
    show: false,
    ...(process.platform === "darwin" ? { titleBarStyle: "hiddenInset" as const } : {}),
    webPreferences: secureWebPreferences(join(import.meta.dirname, "../preload/index.cjs")),
  });
  win.once("ready-to-show", () => win.show());

  // Внешние ссылки открываем в системном браузере, окна не плодим.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isExternalUrl(url, devOrigin)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    if (isExternalUrl(url, devOrigin)) {
      event.preventDefault();
      void shell.openExternal(url);
    }
  });

  if (devUrl) void win.loadURL(devUrl);
  else void win.loadFile(join(import.meta.dirname, "../renderer/index.html"));
}

void app.whenReady().then(() => {
  // Единственный источник CSP — cspFor (заголовок, а не meta-тег).
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        "Content-Security-Policy": [
          cspFor(serverOrigin, devOrigin ? { origin: devOrigin } : undefined),
        ],
      },
    });
  });
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
