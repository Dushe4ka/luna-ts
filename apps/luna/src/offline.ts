/**
 * Режим «Без интернета» (`[network] offline = true`, только пользовательский конфиг).
 * Настройка ядра, одинаковая на macOS, Windows и Linux: запреты — только на то, что точно
 * ходит в сеть (веб-поиск, установка скилов по сети, обновление цен); остальное —
 * предупреждения, а не запреты.
 */
import { isAbsolute } from "node:path";
import type { LunaConfig } from "./config/config.ts";
import { isLocalUrl } from "./config/url.ts";

/** Префикс сообщений об отказе в режиме «Без интернета». */
export const OFFLINE_REFUSAL = "Luna is in offline mode ([network] offline = true): ";

const REMOTE = /^(?:https?:\/\/|git@|ssh:\/\/|git:\/\/)/i;
const FETCHERS = /^(?:npx|uvx|bunx|pnpm dlx)\b/;

/** Источник скила требует сети: URL или имя из реестра (не путь). */
export function isRemoteSource(source: string): boolean {
  if (REMOTE.test(source)) return true;
  const local =
    source.startsWith(".") ||
    isAbsolute(source) ||
    /^[A-Za-z]:[\\/]/.test(source) ||
    source.includes("/") ||
    source.includes("\\");
  return !local;
}

/** Предупреждение про команду MCP-сервера, которая качает пакет (`npx`/`uvx`), или `null`. */
export function mcpOfflineWarning(cmd: string): string | null {
  if (!FETCHERS.test(cmd.trim())) return null;
  return `MCP server command "${cmd}" needs the internet unless the package is already downloaded`;
}

/** Предупреждения режима «Без интернета» (не запреты); без режима — пусто. */
export function offlineWarnings(cfg: LunaConfig, mcpCommands: string[]): string[] {
  if (!cfg.offline) return [];
  const out: string[] = [];
  const custom = cfg.customProviders[cfg.provider];
  const local = custom ? isLocalUrl(custom.baseUrl ?? "") : cfg.provider === "ollama";
  if (!local) {
    out.push(`provider "${cfg.provider}" is not on the local network — it will not work offline`);
  }
  for (const cmd of mcpCommands) {
    const warning = mcpOfflineWarning(cmd);
    if (warning) out.push(warning);
  }
  return out;
}
