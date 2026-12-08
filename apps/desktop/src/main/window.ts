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

/** CSP: соединения разрешены только к своему серверу (origin) и к самому приложению. */
export function cspFor(serverOrigin: string | null): string {
  const connect = serverOrigin === null ? "'self'" : `'self' ${serverOrigin}`;
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src ${connect}`,
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/** Внешняя ссылка — всё, что не file:/app: (страницы самого приложения). */
export function isExternalUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol !== "file:" && protocol !== "app:";
  } catch {
    return true;
  }
}
