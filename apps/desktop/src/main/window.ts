// Чистые функции окна. Без runtime-импорта electron (правило R1) — тестируются под bun.
import type { WebPreferences } from "electron";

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
