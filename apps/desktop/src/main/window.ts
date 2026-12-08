// Чистые функции окна. Без runtime-импорта electron (правило R1) — тестируются под bun.
import { realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { WebPreferences } from "electron";
import { isWithin } from "./paths.ts";

/** Origin окна в продакшене: renderer отдаётся по привилегированной схеме `app://bundle/`. */
export const APP_SCHEME = "app";
export const APP_ORIGIN = "app://bundle";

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
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src ${connect.join(" ")}`,
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/** Внешняя ссылка — всё, кроме file:/app: и собственного origin окна (dev-сервер). */
export function isExternalUrl(url: string, appOrigin?: string | null): boolean {
  try {
    const u = new URL(url);
    if (u.protocol === "file:" || u.protocol === "app:") return false;
    return !(appOrigin && u.origin === appOrigin);
  } catch {
    return true;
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
  out["Access-Control-Allow-Methods"] = ["GET, POST, PATCH, DELETE"];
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
