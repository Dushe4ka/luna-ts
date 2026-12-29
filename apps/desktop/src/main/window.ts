// Чистые функции окна. Без runtime-импорта electron (правило R1) — тестируются под bun.
import { realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { App, Menu, MenuItemConstructorOptions, WebPreferences } from "electron";
import { readJson, writeJson } from "./jsonfile.ts";
import { isWithin } from "./paths.ts";

/** Origin окна в продакшене: renderer отдаётся по привилегированной схеме `app://bundle/`. */
export const APP_SCHEME = "app";
export const APP_ORIGIN = "app://bundle";

/** Настраиваем меню до создания окон. У трея собственное контекстное меню. */
export function setAppMenu(
  platform: NodeJS.Platform,
  app: Pick<App, "name" | "isPackaged">,
  menu: Pick<typeof Menu, "buildFromTemplate" | "setApplicationMenu">,
): void {
  // На Windows без явного null Electron добавляет File/Edit/View/Window.
  if (platform === "win32") {
    menu.setApplicationMenu(null);
    return;
  }
  if (platform !== "darwin") return;
  const template: MenuItemConstructorOptions[] = [
    {
      label: app.name,
      submenu: [
        { role: "about", label: "О программе Luna" },
        { type: "separator" },
        { role: "hide", label: "Скрыть Luna" },
        { role: "hideOthers", label: "Скрыть остальные" },
        { role: "unhide", label: "Показать все" },
        { type: "separator" },
        { role: "quit", label: "Выйти" },
      ],
    },
    { role: "editMenu", label: "Правка" },
    ...(app.isPackaged ? [] : [{ role: "viewMenu" as const, label: "Вид" }]),
    { role: "windowMenu", label: "Окно" },
  ];
  menu.setApplicationMenu(menu.buildFromTemplate(template));
}

/** Безопасные webPreferences: изоляция контекста, sandbox, без Node в renderer. */
export function secureWebPreferences(preloadPath: string): WebPreferences {
  return {
    preload: preloadPath,
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    webSecurity: true,
    spellcheck: false,
  };
}

/**
 * CSP: соединения разрешены только к своему серверу (origin) и к самому приложению.
 * `dev` — только в dev-режиме: origin dev-сервера Vite (+ ws://) и inline-скрипт для React Refresh.
 */
export function cspFor(serverOrigin: string | null, dev?: { origin: string }): string {
  const connect = ["'self'"];
  if (serverOrigin !== null) connect.push(serverOrigin);
  const script = ["'self'"];
  if (dev) {
    const ws = dev.origin.replace(/^http/, "ws");
    script.push(dev.origin, "'unsafe-inline'");
    connect.push(dev.origin, ws);
  }
  return [
    "default-src 'self'",
    `script-src ${script.join(" ")}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src ${connect.join(" ")}`,
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/** Протоколы ссылок, которые открываются во внешней программе (как `openExternal`). */
const EXTERNAL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/**
 * Что делать с переходом окна на `url` (`will-navigate`, `window.open`): `allow` — только свой
 * origin (app://bundle или dev-сервер); `external` — http(s)/mailto чужого origin, открыть в
 * системе через `openExternal`; остальное (file:, data:, javascript:, кривой адрес) — `deny`.
 */
export function navigationAction(url: string, appOrigin: string): "allow" | "external" | "deny" {
  if (originOfUrl(url) === appOrigin) return "allow";
  try {
    return EXTERNAL_PROTOCOLS.has(new URL(url).protocol) ? "external" : "deny";
  } catch {
    return "deny";
  }
}

/**
 * Файл каталога сборки renderer для запроса `app://bundle/...`; `null` — запрос не к нам или
 * путь выходит за каталог (`..`, `%2e%2e`, `%2f`, `\\`, NUL). Корень — `index.html`.
 */
export function appAssetPath(rendererDir: string, requestUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(requestUrl);
  } catch {
    return null;
  }
  if (url.protocol !== `${APP_SCHEME}:` || url.host !== "bundle") return null;
  let path: string;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
  if (path.includes("\0") || path.includes("\\")) return null;
  const parts = path.split("/").filter((p) => p !== "");
  if (parts.some((p) => p === ".." || p === ".")) return null;
  if (parts.length === 0) parts.push("index.html");
  const root = resolve(rendererDir);
  const full = join(root, ...parts);
  return full !== root && isWithin(full, root) ? full : null;
}

/** Заголовки ответа с нашим CSP: прежний `Content-Security-Policy` (любой регистр) убран. */
export function withCsp(
  headers: Record<string, string | string[]> | undefined,
  csp: string,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() !== "content-security-policy") out[key] = value;
  }
  out["Content-Security-Policy"] = [csp];
  return out;
}

/** HTTP-методы, которые окно шлёт своему серверу (все методы `LunaClient`; тест сверяет). */
export const CORS_METHODS: readonly string[] = Object.freeze([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
]);

/**
 * Разрешение CORS для ответов локального сервера окну (`appOrigin` — app://bundle или
 * dev-сервер): сервер сам CORS не отдаёт, а renderer ходит к нему с другого origin.
 * Preflight `OPTIONS` (без токена сервер ответил бы 401) превращается в `204`; прежние
 * `Access-Control-*` сервера убираются.
 */
export function corsFor(
  method: string,
  headers: Record<string, string | string[]> | undefined,
  appOrigin: string,
): { responseHeaders: Record<string, string | string[]>; statusLine?: string } {
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (!key.toLowerCase().startsWith("access-control-")) out[key] = value;
  }
  out["Access-Control-Allow-Origin"] = [appOrigin];
  out["Access-Control-Allow-Headers"] = ["Authorization, Content-Type"];
  out["Access-Control-Expose-Headers"] = [
    method.toUpperCase() === "POST" ? "Content-Range, X-Luna-Draft-Access" : "Content-Range",
  ];
  out["Access-Control-Allow-Methods"] = [CORS_METHODS.join(", ")];
  out["Access-Control-Max-Age"] = ["600"];
  out.Vary = ["Origin"];
  return method.toUpperCase() === "OPTIONS"
    ? { responseHeaders: out, statusLine: "HTTP/1.1 204 No Content" }
    : { responseHeaders: out };
}

/**
 * Файл для запроса app:// на диске: {@link appAssetPath}, затем realpath (ссылки раскрыты)
 * обязан остаться внутри реального каталога сборки и быть обычным файлом; иначе `null` (404).
 */
export async function resolveAppFile(
  rendererDir: string,
  requestUrl: string,
): Promise<string | null> {
  const file = appAssetPath(rendererDir, requestUrl);
  if (file === null) return null;
  try {
    const root = await realpath(rendererDir);
    const real = await realpath(file);
    if (real === root || !isWithin(real, root)) return null;
    return (await stat(real)).isFile() ? real : null;
  } catch {
    return null;
  }
}

/** Origin вида `scheme://host` и для нестандартных для Node схем (у `app:` `URL.origin` — "null"). */
function originOfUrl(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.origin !== "null") return u.origin;
    return u.host === "" ? null : `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

/** Отправитель IPC доверенный: главный кадр, загруженный со своего origin (app:// или dev). */
export function isTrustedSender(
  frame: { url: string; isMainFrame: boolean } | null | undefined,
  appOrigin: string,
): boolean {
  if (!frame?.isMainFrame) return false;
  return originOfUrl(frame.url) === appOrigin;
}

// --- Размер и положение окна ---

export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized: boolean;
}

/** Рабочая область монитора (минимум от Electron `Display`). */
export interface DisplayArea {
  workArea: Bounds;
}

export const MIN_WIDTH = 720;
export const MIN_HEIGHT = 520;
export const DEFAULT_WINDOW: Readonly<WindowState> = Object.freeze({
  width: 1100,
  height: 760,
  maximized: false,
});

/** Сколько окна должно быть видно на мониторе, чтобы за него можно было взяться. */
const VISIBLE_W = 100;
const VISIBLE_H = 40;

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * Окно можно восстановить на этих мониторах: размер не меньше минимального, верхняя кромка
 * (заголовок) лежит на каком-то мониторе и видно хотя бы {@link VISIBLE_W}×{@link VISIBLE_H}.
 */
export function validBounds(b: Bounds, displays: readonly DisplayArea[]): boolean {
  if (![b.x, b.y, b.width, b.height].every(finite)) return false;
  if (b.width < MIN_WIDTH || b.height < MIN_HEIGHT) return false;
  return displays.some(({ workArea: a }) => {
    const w = Math.min(b.x + b.width, a.x + a.width) - Math.max(b.x, a.x);
    const h = Math.min(b.y + b.height, a.y + a.height) - Math.max(b.y, a.y);
    const titleOnScreen = b.y >= a.y && b.y <= a.y + a.height - VISIBLE_H;
    return w >= VISIBLE_W && h >= VISIBLE_H && titleOnScreen;
  });
}

/**
 * Сохранённое состояние окна; положение — только если оно видно на нынешних мониторах,
 * иначе размер по умолчанию (по центру). Развёрнутость сохраняется в любом случае.
 */
export function loadWindowState(file: string, displays: readonly DisplayArea[]): WindowState {
  const raw = readJson(file);
  const maximized = raw.maximized === true;
  const bounds = { x: raw.x, y: raw.y, width: raw.width, height: raw.height };
  if (
    [bounds.x, bounds.y, bounds.width, bounds.height].every(finite) &&
    validBounds(bounds as Bounds, displays)
  ) {
    return { ...(bounds as Bounds), maximized };
  }
  return { ...DEFAULT_WINDOW, maximized };
}

export function saveWindowState(file: string, state: Bounds & { maximized: boolean }): void {
  const { x, y, width, height, maximized } = state;
  writeJson(file, { x, y, width, height, maximized });
}
