/// <reference types="vite/client" />
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { LunaClient } from "@luna/client";
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  ipcMain,
  Menu,
  Notification,
  nativeImage,
  net,
  type OpenDialogOptions,
  powerMonitor,
  protocol,
  screen,
  session,
  shell,
  Tray,
  WebContentsView,
} from "electron";
import tokens from "../renderer/src/styles/tokens.css?raw";
import { IPC, type ServerState } from "../shared/bridge.ts";
import { projectDocuments } from "./documents.ts";
import {
  type ExternalDeps,
  fileExists,
  listFiles,
  openExternal,
  ResultExports,
  registerIpc,
  registerOpenTask,
  serverOffline,
} from "./ipc.ts";
import { readJson, writeJson } from "./jsonfile.ts";
import { closeWindow, quitServer, WindowGate } from "./lifecycle.ts";
import { loginController } from "./login.ts";
import { balloonFor, noticeChannel, remember, StreamNotifier, type TaskNotice } from "./notify.ts";
import { createOrbHost } from "./orb-host.ts";
import { personalEnv, pinPersonalDir } from "./personal.ts";
import { registerPreview } from "./preview.ts";
import { indicatorColors } from "./preview-inspector.ts";
import { resumeProject, serveHtml, startProject } from "./preview-project.ts";
import { binaryFor, ServerSupervisor } from "./server.ts";
import {
  APP_ORIGIN,
  APP_SCHEME,
  corsFor,
  cspFor,
  isTrustedSender,
  loadWindowState,
  MIN_HEIGHT,
  MIN_WIDTH,
  navigationAction,
  resolveAppFile,
  saveWindowState,
  secureWebPreferences,
  setAppMenu,
  withCsp,
} from "./window.ts";

// e2e (и отладка): свой каталог данных окна вместо настоящего — до lock'а одного экземпляра,
// он лежит в userData. Журналы — туда же (на macOS они иначе идут в ~/Library/Logs).
// Каталог не создаётся — остаёмся на обычном userData (и пишем об этом в журнал).
const dataDirRaw = process.env.LUNA_DESKTOP_DATA_DIR;
// Chromium может обработать dns-prefetch до загрузки заголовков и мимо webRequest.
// Выключаем только предварительное разрешение имён, обычная сеть провайдера независима.
app.commandLine.appendSwitch("blink-settings", "dnsPrefetchingEnabled=false");
if (dataDirRaw !== undefined && dataDirRaw.trim() !== "") {
  const dataDir = resolve(dataDirRaw);
  try {
    mkdirSync(join(dataDir, "logs"), { recursive: true });
    app.setPath("userData", dataDir);
    app.setAppLogsPath(join(dataDir, "logs"));
  } catch (err) {
    logMain(`LUNA_DESKTOP_DATA_DIR недоступен (${dataDir}): ${String(err)}; обычный userData`);
  }
}

// Один экземпляр: второй запуск только показывает окно первого (и второго сервера не будет).
const primary = app.requestSingleInstanceLock();
if (!primary) app.quit();

// До `ready`: схема app:// — стандартная и безопасная (свой origin, fetch, модули).
protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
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
let preview: ReturnType<typeof registerPreview> | undefined;
/** С каким `serverOrigin` загружена страница окна (CSP вычислен для него). */
const loadedWith = new Map<number, string | null>();

/** Надзор за сервером; создаётся в `whenReady` (пути `app.getPath` — после готовности). */
let supervisor: ServerSupervisor | null = null;

/** Главное окно (одно); при закрытии в док/трей оно прячется, а не уничтожается. */
let mainWindow: BrowserWindow | null = null;
let closeGeneration = 0;
let pendingNotice: TaskNotice | null = null;
let rendererReady = false;
let tray: Tray | null = null;
/** Выход начат: окно закрывается, а не прячется. */
let quitting = false;
/** Остановка сервера при выходе уже идёт / закончена. */
let quitStarted = false;
let quitReady = false;

/** Состояние окна и одноразовых подсказок — файлы в userData. */
const windowStateFile = () => join(app.getPath("userData"), "window-state.json");
const prefsFile = () => join(app.getPath("userData"), "desktop-state.json");
const keepServer = () =>
  (process.platform === "darwin" || process.platform === "win32") &&
  readJson(prefsFile()).keepServer !== false;
const backgroundEnabled = () => readJson(prefsFile()).background !== false;

/** Клиент потока уведомлений и ключ его подключения (адрес + токен). */
let streamClient: LunaClient | null = null;
let streamKey: string | null = null;
/** Показанные уведомления: без ссылки сборщик мусора убирает обработчики щелчка. */
const liveNotices = new Set<Notification>();
/** Сколько последних уведомлений держать живыми. */
const LIVE_NOTICES_CAP = 20;
/** Одно окно: запросы показа во время стартового ожидания только запоминаются. */
const windowGate = new WindowGate();
/** Пауза перед сохранением размера после перемещения/изменения окна, мс. */
const SAVE_BOUNDS_DELAY_MS = 500;

/** Журнал главного процесса (`logs/main.log`); недоступен — молча. */
function logMain(message: string): void {
  try {
    appendFileSync(
      join(app.getPath("logs"), "main.log"),
      `${new Date().toISOString()} ${message}\n`,
    );
  } catch {
    // журнал не критичен
  }
}

const notifier = new StreamNotifier({
  show: showNotice,
  focused: () => mainWindow?.isVisible() === true && mainWindow.isFocused(),
});

/** Поток уведомлений идёт к текущему серверу: новое подключение — новый поток. */
function syncNotifier(state: ServerState): void {
  const conn = supervisor?.current() ?? null;
  if (state.kind === "ready" && conn !== null) {
    const key = `${conn.url}\n${conn.token}`;
    if (key === streamKey) return;
    streamKey = key;
    void streamClient?.close();
    // другой сервер (или тот же с новым токеном): прежние статусы не годятся — первый
    // снимок нового только запоминается, без пачки уведомлений
    notifier.stop();
    streamClient = new LunaClient({ baseUrl: conn.url, token: conn.token });
    notifier.connect(streamClient);
  } else if (state.kind === "failed" || state.kind === "busy-other") {
    streamKey = null;
    void streamClient?.close();
    streamClient = null;
    // статусы устарели: `running()` для закрытия окна не должен на них опираться
    notifier.stop();
  }
}

/** Окно на задаче из уведомления. */
function openNoticeTask(notice: TaskNotice): void {
  pendingNotice = notice;
  showWindow();
  revealNotice();
}

// Тихий вход не создаёт окно. При первом клике ждём, пока мастерская подпишется на IPC.
function revealNotice(): void {
  if (!pendingNotice || !rendererReady || !mainWindow || mainWindow.isDestroyed()) return;
  const notice = pendingNotice;
  pendingNotice = null;
  mainWindow.webContents.send(IPC.openTask, { id: notice.sessionId, workdir: notice.workdir });
}

/** Задача последней подсказки трея: щелчок по подсказке открывает её. */
let balloonNotice: TaskNotice | null = null;

/**
 * Пока Desktop работает, ZIP использует подсказку трея с переходом к задаче.
 * После выхода системные уведомления отправляет LunaNotify.
 */
function showBalloon(notice: TaskNotice): void {
  ensureTray();
  if (tray === null) return;
  balloonNotice = notice;
  tray.displayBalloon({
    ...balloonFor(notice),
    iconType: "custom",
    icon: trayIcon(),
    respectQuietTime: true,
  });
  const win = mainWindow;
  if (notice.kind === "waiting" && win !== null && !win.isDestroyed() && !win.isFocused()) {
    win.once("focus", () => win.flashFrame(false));
    win.flashFrame(true);
  }
}

/** Системное уведомление о задаче; щелчок (и «Открыть» на macOS) — окно на этой задаче. */
function showNotice(notice: TaskNotice): void {
  const channel = noticeChannel({
    platform: process.platform,
    isPackaged: app.isPackaged,
    exePath: process.execPath,
    exists: existsSync,
  });
  if (channel === "balloon") {
    showBalloon(notice);
    return;
  }
  if (!Notification.isSupported()) return;
  const n = new Notification({
    title: notice.title,
    body: notice.body,
    // кнопки уведомления Electron поддерживает только на macOS; на Windows — щелчок
    ...(process.platform === "darwin" ? { actions: [{ type: "button", text: "Открыть" }] } : {}),
  });
  const open = () => {
    liveNotices.delete(n);
    openNoticeTask(notice);
  };
  n.on("click", open);
  n.on("action", open);
  n.on("close", () => liveNotices.delete(n));
  remember(liveNotices, n, LIVE_NOTICES_CAP);
  n.show();
}

const hasWindow = (): boolean => mainWindow !== null && !mainWindow.isDestroyed();

/**
 * Показать окно (из дока, трея, уведомления, второго запуска). Во время стартового ожидания
 * сервера только запоминается (окно создаст `onReady`); после — нет окна, так создать.
 */
function showWindow(): void {
  closeGeneration++;
  const action = windowGate.request(hasWindow());
  if (action === "defer") return;
  if (action === "create") {
    createWindow(true);
    return;
  }
  focusWindow();
}

function focusWindow(): void {
  const win = mainWindow;
  if (win === null || win.isDestroyed()) return;
  if (orbHost) {
    orbHost.expand();
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  // macOS: из второго запуска окно иначе не выходит вперёд других приложений
  if (process.platform === "darwin") app.focus({ steal: true });
  win.focus();
}

let smallIcon: Electron.NativeImage | undefined;
function trayIcon() {
  smallIcon ??= appIcon().resize({ width: 32, height: 32 });
  return smallIcon;
}

/** Значок в трее (Windows/Linux): «Открыть Luna», «Выйти»; щелчок — окно. */
function ensureTray(): void {
  if (tray !== null || orbHost?.blocked()) return;
  tray = new Tray(trayIcon());
  tray.setToolTip("Luna");
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Открыть Luna", click: () => showWindow() },
      { type: "separator" },
      { label: "Выйти", click: () => app.quit() },
    ]),
  );
  tray.on("click", () => showWindow());
  // портативный .zip: щелчок по подсказке с уведомлением — окно на этой задаче
  tray.on("balloon-click", () => {
    const notice = balloonNotice;
    balloonNotice = null;
    if (notice !== null) openNoticeTask(notice);
    else showWindow();
  });
}

/** Подсказка трея: на Windows — всплывающая у значка, иначе — уведомление. */
function showTrayHint(text: string): void {
  if (process.platform === "win32" && tray !== null) {
    tray.displayBalloon({
      title: "Luna",
      content: text,
      iconType: "custom",
      icon: trayIcon(),
      respectQuietTime: true,
    });
  } else if (Notification.isSupported()) {
    new Notification({ title: "Luna", body: text }).show();
  }
}

function saveBounds(win: BrowserWindow): void {
  if (win.isDestroyed()) return;
  saveWindowState(windowStateFile(), {
    ...win.getNormalBounds(),
    maximized: win.isMaximized(),
  });
}

/** Спрятать окно; из полноэкранного режима на macOS — сначала выйти (иначе чёрный экран). */
function hideWindow(win: BrowserWindow): void {
  if (win.isFullScreen()) {
    win.once("leave-full-screen", () => win.hide());
    win.setFullScreen(false);
  } else {
    win.hide();
  }
}

/** Папка «Личного» уже закреплена в конфиге сервера (или не требовалось). */
let personalPinned = false;

/**
 * После подключения: папка «Личного» не из конфига — записать её туда, чтобы сервер,
 * запущенный TUI или CLI, взял ту же папку. Не вышло — попробуем при следующем `ready`.
 */
function pinPersonalOnce(): void {
  const conn = supervisor?.current() ?? null;
  if (personalPinned || conn === null) return;
  personalPinned = true;
  void pinPersonalDir(conn).then((done) => {
    if (!done) personalPinned = false;
  });
}

function makeSupervisor(): ServerSupervisor {
  return new ServerSupervisor({
    binary: binaryFor(app.isPackaged, process.resourcesPath, repoRoot),
    env: personalEnv(process.env, () => app.getPath("documents")),
    logPath: join(app.getPath("logs"), "server.log"),
    onState: setServerState,
  });
}

/** Внешние ссылки: проверяем адрес на сервере, при отказе — только буфер обмена. */
const externalDeps: ExternalDeps = {
  offline: (url) => serverOffline(supervisor?.current() ?? null, undefined, url),
  openExternal: (url) => shell.openExternal(url),
  writeClipboard: (text) => clipboard.writeText(text),
};

function setServerState(state: ServerState): void {
  serverState = state;
  syncNotifier(state);
  preview?.serverChanged(state.kind === "ready" ? state.url : null);
  if (state.kind === "ready") {
    serverOrigin = new URL(state.url).origin;
    pinPersonalOnce();
  }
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

/** Создать главное окно; уже есть — ничего (окно одно). */
let orbHost: ReturnType<typeof createOrbHost> | null = null;
function createWindow(showMain: boolean): void {
  if (hasWindow()) return;
  const saved = loadWindowState(windowStateFile(), screen.getAllDisplays());
  const win = new BrowserWindow({
    icon: appIcon(),
    ...(saved.x !== undefined && saved.y !== undefined ? { x: saved.x, y: saved.y } : {}),
    width: saved.width,
    height: saved.height,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    show: false,
    // кнопки окна — в полосе заголовка «Мастерской» (её высота — --titlebar-h в workshop.css)
    ...(process.platform === "darwin"
      ? { titleBarStyle: "hidden" as const, trafficLightPosition: { x: 18, y: 16 } }
      : {}),
    webPreferences: secureWebPreferences(join(import.meta.dirname, "../preload/index.cjs")),
  });
  if (saved.maximized) win.maximize();
  mainWindow = win;
  rendererReady = false;
  win.webContents.on("did-start-loading", () => {
    rendererReady = false;
  });
  win.on("hide", () => supervisor?.setBackground(true));
  win.on("minimize", () => supervisor?.setBackground(true));
  win.on("show", () => supervisor?.setBackground(false));
  win.on("restore", () => supervisor?.setBackground(false));
  orbHost = createOrbHost(
    win,
    devUrl ?? `${APP_ORIGIN}/index.html`,
    appOrigin,
    join(import.meta.dirname, "../preload/index.cjs"),
  );
  win.once("ready-to-show", () => orbHost?.start(showMain));
  const id = win.webContents.id;
  win.on("closed", () => {
    loadedWith.delete(id);
    if (mainWindow === win) {
      orbHost?.destroy();
      orbHost = null;
      mainWindow = null;
    }
  });
  // размер и положение — и при перемещении (с паузой), не только при закрытии
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  const saveSoon = () => {
    if (saveTimer !== null) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      saveBounds(win);
    }, SAVE_BOUNDS_DELAY_MS);
  };
  win.on("resize", saveSoon);
  win.on("move", saveSoon);
  win.on("maximize", saveSoon);
  win.on("unmaximize", saveSoon);
  win.on("closed", () => {
    if (saveTimer !== null) clearTimeout(saveTimer);
  });
  // Windows: выход из системы/выключение — `close` может не прийти
  win.on("session-end", () => saveBounds(win));
  // До завершения мастера — системное сворачивание, затем обычные правила дока/трея.
  win.on("close", (event) => {
    saveBounds(win);
    const generation = ++closeGeneration;
    const client = streamClient;
    void closeWindow(
      {
        background: backgroundEnabled(),
        platform: process.platform,
        running: () => notifier.running(),
        quitting: () => quitting,
        firstRun: orbHost?.blocked() === true,
        minimize: () => win.minimize(),
        preventDefault: () => event.preventDefault(),
        hide: () => hideWindow(win),
        toTray: ensureTray,
        hintShown: () => readJson(prefsFile()).trayHintShown === true,
        markHintShown: () =>
          writeJson(prefsFile(), { ...readJson(prefsFile()), trayHintShown: true }),
        showHint: showTrayHint,
      },
      {
        active: async () => {
          if (client) return client.hasActiveSchedules();
          return serverState.kind === "starting" || serverState.kind === "lost";
        },
        current: () => generation === closeGeneration && !win.isDestroyed(),
        quit: () => app.quit(),
      },
    );
  });

  // Окна не плодим; переходы — только внутри своего origin. http(s)/mailto — в системный
  // браузер, file: (брошенный файл) и прочее — никуда.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (navigationAction(url, appOrigin) === "external") void openLink(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    const action = navigationAction(url, appOrigin);
    if (action === "allow") return;
    event.preventDefault();
    if (action === "external") void openLink(url);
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

/** Доверенный отправитель IPC: только главный кадр своего окна (app:// или dev-сервер). */
const trustedEvent = (event: IpcMainInvokeEvent | IpcMainEvent): boolean =>
  mainWindow !== null &&
  event.sender === mainWindow.webContents &&
  isTrustedSender(
    event.senderFrame && {
      url: event.senderFrame.url,
      isMainFrame: event.senderFrame.parent === null,
    },
    appOrigin,
  );

if (primary) {
  app.on("second-instance", () => showWindow());
  void app.whenReady().then(onReady);
}

function appIcon() {
  const location = app.isPackaged
    ? join(process.resourcesPath, "icon.png")
    : join(import.meta.dirname, "../../build/icon.png");
  return nativeImage.createFromPath(location);
}

async function onReady(): Promise<void> {
  if (process.platform === "darwin" && !app.isPackaged) app.dock?.setIcon(appIcon());
  // Windows: без AppUserModelID уведомления не показываются (и в dev, где его не задаёт установщик).
  if (process.platform === "win32") app.setAppUserModelId("dev.luna.desktop");
  supervisor = makeSupervisor();
  setAppMenu(process.platform, app, Menu);
  const sup = supervisor;
  const login = loginController(app, process.platform, process.argv);
  const quiet = login.hidden() || (!app.isPackaged && process.argv.includes("--luna-background"));
  const backgroundGet = () => ({
    background: backgroundEnabled(),
    keepServer: keepServer(),
    ...login.read(),
  });
  powerMonitor.on("resume", () => {
    if (quitting) return;
    const client = streamClient;
    void client?.wakePlanner().catch(() => {
      if (!quitting && client === streamClient) void sup.healthTick();
    });
  });
  // Независимо от мастера и доступности сервера, без задержки показа окна.
  if (process.platform === "win32" && app.isPackaged && devUrl === undefined) {
    void sup.addLunaToPath(process.resourcesPath).catch(() => {
      logMain("Не удалось подключить команду luna к пользовательскому PATH.");
      if (Notification.isSupported()) {
        new Notification({
          title: "Команда luna недоступна в терминале",
          body: "Windows не разрешила обновить PATH. Приложение продолжит работу. Для запуска TUI откройте resources\\luna\\luna.exe из папки Luna.",
        }).show();
      }
    });
  }
  const resultExports = new ResultExports({
    connection: () => sup.current(),
    cacheRoot: join(app.getPath("userData"), "result-exports"),
  });
  void resultExports.cleanOld().catch(() => logMain("Не удалось очистить кэш результатов"));
  const dragIcon = appIcon().resize({ width: 32, height: 32 });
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

  let pluginTask: { id: string; frame: Electron.WebFrameMain } | null = null;
  registerIpc(
    ipcMain,
    {
      server: () => sup.current(),
      serverState: () => serverState,
      backgroundGet,
      backgroundSet(patch) {
        if (patch.autoStart !== undefined) login.set(patch.autoStart);
        else {
          const file = prefsFile();
          const field = patch.keepServer !== undefined ? "keepServer" : "background";
          writeJson(file, { ...readJson(file), [field]: patch[field] });
          if (readJson(file)[field] !== patch[field])
            throw new Error("Не удалось сохранить настройку.");
        }
        return backgroundGet();
      },
      retryServer: () => startServer(),
      replaceServer: async () => {
        await sup.replace();
      },
      pickFolder: async () => {
        const options: OpenDialogOptions = { properties: ["openDirectory", "createDirectory"] };
        const win = BrowserWindow.getFocusedWindow();
        const result = await (win
          ? dialog.showOpenDialog(win, options)
          : dialog.showOpenDialog(options));
        return result.canceled ? null : (result.filePaths[0] ?? null);
      },
      pluginSession: () =>
        pluginTask?.frame === mainWindow?.webContents.mainFrame ? pluginTask : null,
      pluginSourceKeyPath: () => sup.pluginSourceKeyPath(),
      showPluginDialog: async (options) => {
        if (!mainWindow) return null;
        const result = await dialog.showOpenDialog(mainWindow, options);
        return result.canceled || result.filePaths.length !== 1
          ? null
          : (result.filePaths[0] ?? null);
      },
      chooseProfileImport: async () => {
        if (!mainWindow) return null;
        const result = await dialog.showOpenDialog(mainWindow, {
          title: "Открыть профиль Luna",
          properties: ["openFile"],
          filters: [{ name: "Профиль Luna", extensions: ["json"] }],
        });
        return result.canceled ? null : (result.filePaths[0] ?? null);
      },
      chooseProfileExport: async () => {
        if (!mainWindow) return null;
        const result = await dialog.showSaveDialog(mainWindow, {
          title: "Сохранить копию профиля",
          defaultPath: "luna-profile.json",
          filters: [{ name: "Профиль Luna", extensions: ["json"] }],
          properties: ["createDirectory", "showOverwriteConfirmation"],
        });
        return result.canceled ? null : result.filePath;
      },
      prepareResultExport: async (event: IpcMainInvokeEvent, sessionId, id) => {
        const frame = event.senderFrame;
        if (!frame) throw new Error("Окно Luna закрыто");
        try {
          return await resultExports.prepare(frame, sessionId, id);
        } catch {
          throw new Error("Не удалось подготовить результат для перетаскивания");
        }
      },
      saveResultAs: async (event: IpcMainInvokeEvent, sessionId, id) => {
        const frame = event.senderFrame;
        try {
          return await resultExports.save(sessionId, id, async (defaultPath) => {
            if (!frame || event.senderFrame !== frame || !trustedEvent(event) || !mainWindow) {
              return null;
            }
            const result = await dialog.showSaveDialog(mainWindow, { defaultPath });
            return result.canceled ? null : (result.filePath ?? null);
          });
        } catch {
          throw new Error("Не удалось сохранить результат");
        }
      },
      startResultDrag: (event: IpcMainInvokeEvent, handle) => {
        const frame = event.senderFrame;
        if (!frame || !mainWindow?.isFocused()) return false;
        const file = resultExports.dragPath(frame, handle);
        if (file === undefined) return false;
        try {
          // Запускаем системный жест сразу, пока обрабатывается dragstart.
          event.sender.startDrag({ file, icon: dragIcon });
          return true;
        } catch {
          logMain("Не удалось начать системное перетаскивание результата");
          return false;
        }
      },
      ...projectDocuments({
        async session(id, sourceKey) {
          const client = streamClient;
          if (!client) return;
          const session = sourceKey
            ? await client.projectSourceSession(id, sourceKey)
            : (await client.listAllSessions()).find((row) => row.id === id);
          if (client === streamClient) return session;
        },
        openPath: (path) => shell.openPath(path),
        showItemInFolder: (path) => shell.showItemInFolder(path),
      }),
      openPath: async (path) => {
        shell.showItemInFolder(path);
      },
      openExternal: (url) => openExternal(url, externalDeps),
      listFiles,
      fileExists,
    },
    trustedEvent,
  );
  preview = registerPreview({
    ipcMain,
    session,
    WebContentsView,
    window: () => mainWindow,
    trusted: trustedEvent,
    colors: indicatorColors(tokens),
    hours: readJson(prefsFile()).previewHours,
    saveHours: (hours) => writeJson(prefsFile(), { ...readJson(prefsFile()), previewHours: hours }),
    openExternal: (url) => shell.openExternal(url),
    serveHtml,
    resumeProject,
    async projectRoot(window, sessionId, signal) {
      const client = streamClient;
      const unavailable = "Откройте задачу в папке доверенного проекта с установленным Vite.";
      if (!client) throw new Error(unavailable);
      // Путь никогда не приходит из renderer. После подтверждения повторно сверяем корень.
      async function currentRoot() {
        const path = await client?.previewRoot(sessionId, signal).catch(() => undefined);
        if (
          signal.aborted ||
          client !== streamClient ||
          !path ||
          !isAbsolute(path) ||
          /^[\\/]{2}/.test(path) ||
          /[\p{Cc}\p{Cf}]/u.test(path)
        )
          throw new Error(unavailable);
        const root = await realpath(path).catch(() => undefined);
        if (!root || /[\p{Cc}\p{Cf}]/u.test(root) || signal.aborted || window.isDestroyed())
          throw new Error(unavailable);
        return root;
      }
      return currentRoot();
    },
    async confirmProject(window, sessionId, signal, root) {
      const result = await dialog.showMessageBox(window, {
        type: "question",
        buttons: ["Отмена", "Собрать и открыть"],
        defaultId: 0,
        cancelId: 0,
        message: "Запустить локальный просмотр проекта?",
        detail: `${root}\n\nLuna запустит установленный в проекте Vite с правами вашего пользователя. Продолжайте, только если доверяете коду и зависимостям. Установка пакетов не требуется. Сервер будет доступен только на этом компьютере.`,
        signal,
      });
      if (result.response !== 1 || signal.aborted) throw new Error("Запуск проекта отменён.");
      if ((await this.projectRoot(window, sessionId, signal)) !== root)
        throw new Error("Папка проекта изменилась.");
    },
    startProject,
    devOrigin,
  });
  registerOpenTask(
    ipcMain,
    (id) => {
      pluginTask = id && mainWindow ? { id, frame: mainWindow.webContents.mainFrame } : null;
      notifier.setOpenTask(id);
      rendererReady = true;
      revealNotice();
    },
    trustedEvent,
  );

  // Сначала сервер: если он уже работает, окно сразу грузится с нужным CSP.
  const started = startServer();
  await Promise.race([started, new Promise((r) => setTimeout(r, FIRST_WINDOW_WAIT_MS))]);
  // первое окно — ровно одно, даже если за время ожидания его просили показать
  const first = windowGate.started(hasWindow());
  if (first.create && quiet && !first.show) {
    // Без загрузки React, чатов и окон сферы до запроса пользователя.
    sup.setBackground(true);
    if (process.platform !== "darwin") ensureTray();
  } else if (first.create) {
    createWindow(first.show);
    // окно покажется само на `ready-to-show`; запрос из второго запуска — ещё и вперёд
    if (first.show && process.platform === "darwin") app.focus({ steal: true });
  } else if (first.show) {
    focusWindow();
  }
  // macOS: щелчок по значку в доке возвращает спрятанное окно
  app.on("activate", () => showWindow());
}

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

/**
 * При выходе на macOS и Windows по умолчанию оставляем сервер работать.
 * При отключённой опции останавливаем свой свободный сервер в пределах `QUIT_TIMEOUT_MS`.
 */
app.on("before-quit", (event) => {
  quitting = true;
  preview?.close();
  orbHost?.destroy();
  orbHost = null;
  if (quitReady || supervisor === null) {
    supervisor?.stopHealthLoop();
    return;
  }
  if (quitStarted) {
    event.preventDefault();
    return;
  }
  quitStarted = true;
  if (mainWindow !== null) saveBounds(mainWindow);
  notifier.stop();
  if (keepServer()) {
    if (!supervisor.detach()) logMain("Не удалось передать серверу системные уведомления.");
    void streamClient?.close();
    quitReady = true;
    return;
  }
  event.preventDefault();
  const conn = supervisor.current();
  const client = conn === null ? null : new LunaClient({ baseUrl: conn.url, token: conn.token });
  const list = async () => {
    if (client === null) throw new Error("Сервер Luna недоступен");
    return client.listAllSessions();
  };
  void quitServer(supervisor, list, undefined, logMain).finally(() => {
    void client?.close();
    void streamClient?.close();
    quitReady = true;
    app.quit();
  });
});

app.on("will-quit", () => {
  tray?.destroy();
  tray = null;
});
