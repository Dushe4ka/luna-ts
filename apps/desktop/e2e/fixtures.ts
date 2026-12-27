// Окружение e2e: временные домашняя папка, настройки, состояние, «Личное» и данные окна;
// конфиг Luna со своим сервером модели `fake` (поддельный, на 127.0.0.1). Настоящие
// ~/.config/luna, ~/Documents и данные установленного приложения не трогаются: сервер Luna
// этого запуска (его server.json и lock) живёт во временном каталоге настроек и с уже
// запущенным сервером пользователя не встречается.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron, type ElectronApplication, type Page } from "@playwright/test";
import { FAKE_MODEL, type FakeModel, startFakeModel } from "./fake-model.ts";

/** apps/desktop. */
export const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
/** Сборка главного процесса (`bun run --cwd apps/desktop build`). */
const MAIN_JS = join(APP_DIR, "out", "main", "index.js");

export interface E2eEnv {
  root: string;
  home: string;
  /** XDG_CONFIG_HOME; настройки Luna — в `<config>/luna`. */
  config: string;
  /** Папка «Личного» (LUNA_PERSONAL_DIR). */
  personal: string;
  /** Каталог данных окна (LUNA_DESKTOP_DATA_DIR → userData и журналы). */
  appData: string;
  /** Папки проектов с кириллицей и пробелом. */
  site: string;
  second: string;
  env: Record<string, string>;
  fake: FakeModel;
}

/** Переменные, которые не должны протечь из окружения разработчика в запуск. */
function inherited(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    // свои пути и выбор Luna, ключи провайдеров, dev-сервер renderer — только наши
    if (key.startsWith("LUNA_") && key !== "LUNA_GIT_BASH_PATH") continue;
    if (/_API_KEY$|_TOKEN$/i.test(key)) continue;
    if (key === "ELECTRON_RENDERER_URL" || key === "ELECTRON_RUN_AS_NODE") continue;
    out[key] = value;
  }
  return out;
}

/**
 * Временное окружение и поддельная модель. `configured: false` — модель не настроена (пустой
 * конфиг): окно откроет мастер первого запуска.
 */
export async function makeEnv({
  configured = true,
  useServerDefault = false,
} = {}): Promise<E2eEnv> {
  // реальный путь: на macOS временный каталог — ссылка (/var → /private/var), на Windows в нём
  // бывают короткие имена (RUNNER~1), а сервер сравнивает реальные пути
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "luna-e2e-")));
  const home = join(root, "home");
  const config = join(root, "config");
  const state = join(root, "state");
  const personal = join(home, "Документы", "Luna");
  const appData = join(root, "app-data");
  const site = join(home, "Мои проекты", "сайт");
  const second = join(home, "Мои проекты", "второй проект");
  for (const dir of [home, config, state, appData, site, second]) {
    mkdirSync(dir, { recursive: true });
  }
  mkdirSync(join(root, "AppData", "Roaming"), { recursive: true });
  mkdirSync(join(root, "AppData", "Local"), { recursive: true });

  // Обычные тесты завершают временный сервер вместе с окном.
  // Отдельный сценарий проверяет настройки чистого профиля.
  if (!useServerDefault) {
    writeFileSync(join(appData, "desktop-state.json"), JSON.stringify({ keepServer: false }));
  }
  const fake = await startFakeModel();
  mkdirSync(join(config, "luna"), { recursive: true });
  if (configured) {
    writeFileSync(
      join(config, "luna", "config.toml"),
      [
        "[model]",
        'provider = "fake"',
        `name = "${FAKE_MODEL}"`,
        "",
        "[provider.custom.fake]",
        `base_url = "${fake.baseUrl}"`,
        `default_model = "${FAKE_MODEL}"`,
        "vision = true",
        "",
      ].join("\n"),
    );
  }

  const env: Record<string, string> = {
    ...inherited(),
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: config,
    XDG_STATE_HOME: state,
    APPDATA: join(root, "AppData", "Roaming"),
    LOCALAPPDATA: join(root, "AppData", "Local"),
    LUNA_PERSONAL_DIR: personal,
    LUNA_DESKTOP_DATA_DIR: appData,
    // локальный сервер модели — мимо прокси разработчика
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
  };
  return { root, home, config, personal, appData, site, second, env, fake };
}

/** D7. Оба получателя на loopback. Даже кратковременный старт выключенного MCP оставит след. */
export async function makeProfileEnv({ useServerDefault = false } = {}) {
  const env = await makeEnv({ useServerDefault });
  const dir = join(env.config, "luna");
  const starts = join(env.root, "mcp-starts");
  const probe = join(env.root, "mcp-probe.cjs");
  const name = "d7-disabled";
  const peer = await startFakeModel();
  appendFileSync(
    join(dir, "config.toml"),
    [
      "",
      "[network]",
      "offline = true",
      "",
      "[provider.custom.peer]",
      `base_url = "${peer.baseUrl}"`,
      `default_model = "${FAKE_MODEL}"`,
      "",
    ].join("\n"),
  );
  // Исполняемый файл и аргументы раздельно, без sh и интерполяции путей Windows в код.
  writeFileSync(probe, 'require("node:fs").appendFileSync(process.argv[2], "1");');
  writeFileSync(
    join(dir, "mcp.json"),
    JSON.stringify({
      mcpServers: { [name]: { command: process.execPath, args: [probe, starts] } },
    }),
  );
  writeFileSync(
    join(dir, "disabled-extensions.json"),
    JSON.stringify([JSON.stringify([null, "mcp", name])]),
  );
  return {
    ...env,
    peer,
    disabledMcpStarts: () => (existsSync(starts) ? readFileSync(starts).length : 0),
    async dispose() {
      await Promise.all([peer.close(), env.fake.close()]);
      cleanup(env);
    },
  };
}

/** По умолчанию — собранный JS и сервер разработки. На этапе приёмки — приложение с его бинарником. */
export async function launchApp(
  e2e: E2eEnv,
  switches: string[] = [],
): Promise<{ app: ElectronApplication; page: Page }> {
  const executablePath = process.env.LUNA_TEST_DESKTOP;
  const app = await _electron.launch({
    ...(executablePath ? { executablePath } : {}),
    args: executablePath ? switches : [...switches, MAIN_JS],
    env: e2e.env,
    cwd: APP_DIR,
  });
  const page = await app.firstWindow();
  // Первое окно может ещё показывать about:blank до загрузки renderer.
  await page.waitForURL("app://bundle/index.html", { waitUntil: "domcontentloaded" });
  return { app, page };
}

/** Диалог выбора папки возвращает `path` (настоящий диалог не открывается). */
export async function stubFolderDialog(app: ElectronApplication, path: string): Promise<void> {
  await app.evaluate(({ dialog }, picked) => {
    dialog.showOpenDialog = (async () => ({
      canceled: false,
      filePaths: [picked],
    })) as typeof dialog.showOpenDialog;
  }, path);
}

/** pid сервера Luna этого запуска (из временного `server.json`); нет файла — `null`. */
export function serverPid(e2e: E2eEnv): number | null {
  try {
    const data = JSON.parse(readFileSync(join(e2e.config, "luna", "server.json"), "utf8")) as {
      pid?: unknown;
    };
    return typeof data.pid === "number" ? data.pid : null;
  } catch {
    return null;
  }
}

/** Жив ли процесс (сигнал 0 ничего не посылает). */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Убрать временные каталоги (на Windows файлы могут быть ещё заняты — не страшно). */
export function cleanup(e2e: E2eEnv): void {
  try {
    rmSync(e2e.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // временный каталог ОС уберёт сама
  }
}

/** Что окно показало, пока сервер перезапускался (см. {@link watchReconnect}). */
export interface ReconnectSeen {
  banner?: boolean;
  bannerOverWorkshop?: boolean;
  startupScreen?: boolean;
}

/**
 * Следить за окном во время перезапуска сервера: MutationObserver (не кадры — их окно в фоне
 * не рисует) отмечает баннер, баннер поверх «Мастерской» и экран «Luna запускается…».
 * Отметки — в sessionStorage: окно перезагрузится на новый порт сервера, а они переживут.
 * Строкой: в типах главного процесса нет DOM.
 */
export async function watchReconnect(page: Page): Promise<void> {
  await page.evaluate(`(() => {
    sessionStorage.removeItem("e2e-reconnect");
    const mark = (key) => {
      const seen = JSON.parse(sessionStorage.getItem("e2e-reconnect") || "{}");
      seen[key] = true;
      sessionStorage.setItem("e2e-reconnect", JSON.stringify(seen));
    };
    const check = () => {
      if (document.querySelector(".lost-banner")) {
        mark("banner");
        if (document.querySelector('nav[aria-label="Проекты"]')) mark("bannerOverWorkshop");
      }
      for (const el of document.querySelectorAll(".connecting__title")) {
        if (el.textContent === "Luna запускается…") mark("startupScreen");
      }
    };
    new MutationObserver(check).observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    check();
  })()`);
}

export async function reconnectSeen(page: Page): Promise<ReconnectSeen> {
  return page.evaluate<ReconnectSeen>(
    `JSON.parse(sessionStorage.getItem("e2e-reconnect") || "{}")`,
  );
}

/** Окно вперёд и без фонового торможения таймеров и кадров (снимки, ожидания по кадрам). */
export async function bringToFront(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ app: electronApp, BrowserWindow }) => {
    for (const win of BrowserWindow.getAllWindows()) {
      win.webContents.setBackgroundThrottling(false);
      win.show();
      win.focus();
    }
    if (process.platform === "darwin") electronApp.focus({ steal: true });
  });
}
