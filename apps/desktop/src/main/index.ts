import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  type IpcMainInvokeEvent,
  ipcMain,
  net,
  type OpenDialogOptions,
  protocol,
  session,
  shell,
} from "electron";
import { IPC, type ServerState } from "../shared/bridge.ts";
import { type ExternalDeps, listFiles, openExternal, registerIpc, serverOffline } from "./ipc.ts";
import { binaryFor, ServerSupervisor } from "./server.ts";
import {
  APP_ORIGIN,
  APP_SCHEME,
  corsFor,
  cspFor,
  isExternalUrl,
  isTrustedSender,
  resolveAppFile,
  secureWebPreferences,
  withCsp,
} from "./window.ts";

// До `ready`: схема app:// — стандартная и безопасная (свой origin, fetch, модули).
protocol.registerSchemesAsPrivileged([
  { scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

const devUrl = process.env.ELECTRON_RENDERER_URL;
const devOrigin = devUrl ? new URL(devUrl).origin : null;
/** Origin окна: dev-сервер Vite или app://bundle. */
const appOrigin = devOrigin ?? APP_ORIGIN;
/** Каталог сборки renderer (out/renderer); только он отдаётся по app://. */
const rendererDir = join(import.meta.dirname, "../renderer");
/** Корень репозитория (apps/desktop/out/main → ../../../..) — для `bun apps/luna/src/cli.ts`. */
const repoRoot = join(import.meta.dirname, "../../../..");
/** Сколько ждать сервер до показа окна: уже запущенный отвечает быстрее, без перезагрузки. */
const FIRST_WINDOW_WAIT_MS = 1500;

let serverState: ServerState = { kind: "starting" };
/** Origin локального сервера для CSP `connect-src`; выставляется на `ready`. */
let serverOrigin: string | null = null;
/** С каким `serverOrigin` загружена страница окна (CSP вычислен для него). */
const loadedWith = new Map<number, string | null>();

/** Надзор за сервером; создаётся в `whenReady` (пути `app.getPath` — после готовности). */
let supervisor: ServerSupervisor | null = null;

function makeSupervisor(): ServerSupervisor {
  return new ServerSupervisor({
    binary: binaryFor(app.isPackaged, process.resourcesPath, repoRoot),
    // окружение целиком: spawn с `env` заменяет его полностью; заданный снаружи
    // LUNA_PERSONAL_DIR (e2e, временный каталог) сохраняется
    env: {
      ...process.env,
      LUNA_PERSONAL_DIR: process.env.LUNA_PERSONAL_DIR ?? join(app.getPath("documents"), "Luna"),
    },
    logPath: join(app.getPath("logs"), "server.log"),
    onState: setServerState,
  });
}

/** Внешние ссылки: офлайн-флаг спрашиваем у сервера, в офлайне — только буфер обмена. */
const externalDeps: ExternalDeps = {
  offline: () => serverOffline(supervisor?.current() ?? null),
  openExternal: (url) => shell.openExternal(url),
  writeClipboard: (text) => clipboard.writeText(text),
};

function setServerState(state: ServerState): void {
  serverState = state;
  if (state.kind === "ready") serverOrigin = new URL(state.url).origin;
  for (const win of BrowserWindow.getAllWindows()) {
    const id = win.webContents.id;
    if (state.kind === "ready" && loadedWith.has(id) && loadedWith.get(id) !== serverOrigin) {
      // CSP страницы не пускает к новому адресу сервера — перезагрузить с новым заголовком
      loadedWith.set(id, serverOrigin);
      win.webContents.reload();
    } else {
      win.webContents.send(IPC.serverState, state);
    }
  }
}

/**
 * Запуск (и «Повторить»): `retry` — свежий бюджет автоперезапуска; один `ensure` одновременно
 * (общий с перезапуском из проверки здоровья) гарантирует сам надзор.
 */
async function startServer(): Promise<void> {
  await supervisor?.retry();
}

const originOf = (url: string): string | null => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};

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
  const id = win.webContents.id;
  win.on("closed", () => loadedWith.delete(id));

  // Внешние ссылки открываем в системном браузере, окна не плодим.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isExternalUrl(url, appOrigin)) void openLink(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    if (isExternalUrl(url, appOrigin)) {
      event.preventDefault();
      void openLink(url);
    }
  });

  loadedWith.set(id, serverOrigin);
  void win.loadURL(devUrl ?? `${APP_ORIGIN}/index.html`);
}

/** Ссылка из окна (target=_blank, переход): как `window.luna.openExternal`, ошибки молча. */
function openLink(url: string): Promise<unknown> {
  return openExternal(url, externalDeps).catch(() => null);
}

/** Продакшен: renderer по app:// только из out/renderer, с CSP из cspFor. */
function serveRenderer(): void {
  protocol.handle(APP_SCHEME, async (request) => {
    // realpath внутри out/renderer и обычный файл — иначе 404
    const file = await resolveAppFile(rendererDir, request.url);
    if (file === null) return new Response("Not found", { status: 404 });
    let resp: Response;
    try {
      resp = await net.fetch(pathToFileURL(file).toString());
    } catch {
      return new Response("Not found", { status: 404 });
    }
    const headers = new Headers(resp.headers);
    headers.delete("Content-Security-Policy");
    headers.set("Content-Security-Policy", cspFor(serverOrigin));
    return new Response(resp.body, { status: resp.status, headers });
  });
}

void app.whenReady().then(async () => {
  supervisor = makeSupervisor();
  const sup = supervisor;
  serveRenderer();
  // Один обработчик заголовков на сессию: dev-страница — CSP из cspFor (прежний, в любом
  // регистре, убирается); ответы своего сервера окну — CORS. Остальное не трогаем.
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const origin = originOf(details.url);
    if (serverOrigin !== null && origin === serverOrigin && details.webContentsId !== undefined) {
      callback(corsFor(details.method, details.responseHeaders, appOrigin));
    } else if (devOrigin !== null && origin === devOrigin) {
      callback({
        responseHeaders: withCsp(
          details.responseHeaders,
          cspFor(serverOrigin, { origin: devOrigin }),
        ),
      });
    } else {
      callback({});
    }
  });

  registerIpc(
    ipcMain,
    {
      server: () => sup.current(),
      serverState: () => serverState,
      retryServer: () => startServer(),
      pickFolder: async () => {
        const options: OpenDialogOptions = { properties: ["openDirectory", "createDirectory"] };
        const win = BrowserWindow.getFocusedWindow();
        const result = await (win
          ? dialog.showOpenDialog(win, options)
          : dialog.showOpenDialog(options));
        return result.canceled ? null : (result.filePaths[0] ?? null);
      },
      openPath: async (path) => {
        shell.showItemInFolder(path);
      },
      openExternal: (url) => openExternal(url, externalDeps),
      listFiles,
    },
    // только главный кадр своего окна (app:// или dev-сервер)
    (event: IpcMainInvokeEvent) =>
      isTrustedSender(
        event.senderFrame && {
          url: event.senderFrame.url,
          isMainFrame: event.senderFrame.parent === null,
        },
        appOrigin,
      ),
  );

  // Сначала сервер: если он уже работает, окно сразу грузится с нужным CSP.
  const started = startServer();
  await Promise.race([started, new Promise((r) => setTimeout(r, FIRST_WINDOW_WAIT_MS))]);
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => supervisor?.stopHealthLoop());
