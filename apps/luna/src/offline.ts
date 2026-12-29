/**
 * Режим «Без интернета» (`[network] offline = true`, только пользовательский конфиг).
 * Настройка ядра, одинаковая на macOS, Windows и Linux: запреты — только на то, что точно
 * ходит в сеть (веб-поиск, установка скилов по сети, обновление цен); остальное —
 * предупреждения. Для MCP отдельная проверка выполняется перед запуском.
 */
import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { LunaConfig } from "./config/config.ts";
import { mergeProviders, PROVIDERS } from "./config/providers.ts";
import { roleAssignments } from "./config/roles.ts";
import { isLocalUrl } from "./config/url.ts";
import { type AutomationEnvironment, resolveEnvironment } from "./server/automation/environment.ts";

/** Префикс сообщений об отказе в режиме «Без интернета». */
export const OFFLINE_REFUSAL = "Luna is in offline mode ([network] offline = true): ";

/** Отказ ставить скил по сети (общий для `luna skills add` и `manage_skills`). */
export const OFFLINE_SKILLS_REFUSAL = `${OFFLINE_REFUSAL}installing skills from the network is off; install from a local folder`;

const FETCHERS = /^(?:npx|uvx|bunx|pnpm dlx)\b/;

/**
 * Источник скила требует сети. Локальный — путь: начинается с `.` или `~`, абсолютный
 * (в т.ч. диск Windows и UNC), `file://` или существует относительно `cwd`. Остальное —
 * сеть: `owner/repo[/subdir]` (клон с GitHub), URL, имя из реестра.
 */
export function isRemoteSource(source: string, cwd: string): boolean {
  if (/^file:\/\//i.test(source)) return false;
  if (source.startsWith(".") || source.startsWith("~")) return false;
  if (isAbsolute(source) || /^[A-Za-z]:[\\/]/.test(source) || source.startsWith("\\\\")) {
    return false;
  }
  return !existsSync(resolve(cwd, source));
}

/** В состояние Desktop передаём только известное имя, без аргументов и секретов. */
export function offlineLauncher(cmd: string): string | undefined {
  return FETCHERS.exec(cmd.trim())?.[0];
}

/** Предупреждение про команду MCP-сервера, которая качает пакет (`npx`/`uvx`), или `null`. */
export function mcpOfflineWarning(cmd: string): string | null {
  const launcher = offlineLauncher(cmd);
  if (!launcher) return null;
  // Печатаем пакет только для простой команды установки, без произвольных аргументов.
  const display = /^(?:npx|bunx|uvx) (?:-y )?(?:@[\w.-]+\/)?[\w.-]+$/.test(cmd) ? cmd : launcher;
  return `MCP server command "${display}" needs the internet unless the package is already downloaded`;
}

/** Предупреждения режима «Без интернета» (не запреты); без режима — пусто. */
export function offlineWarnings(cfg: LunaConfig, mcpCommands: string[]): string[] {
  if (!cfg.offline) return [];
  const out: string[] = [];
  const registry = mergeProviders(cfg.customProviders);
  if (!isLocalUrl(registry[cfg.provider]?.baseUrl ?? "")) {
    out.push(
      Object.hasOwn(PROVIDERS, cfg.provider)
        ? `provider "${cfg.provider}" is not on the local network — it will not work offline`
        : `Проверьте, что сервер «${cfg.provider}» доступен внутри вашей сети.`,
    );
  }
  for (const { role, provider } of roleAssignments(cfg, registry)) {
    if (provider !== null && provider !== cfg.provider) {
      out.push(`Роль «${role}» может передать данные отдельному провайдеру «${provider}».`);
    }
  }
  for (const cmd of mcpCommands) {
    const warning = mcpOfflineWarning(cmd);
    if (warning) out.push(warning);
  }
  return out;
}

/** Окружение запуска доверенное. Ни проект, ни запись провайдера не задают режим. */
export interface LocalContext {
  env: Record<string, string | undefined>;
  localOnly?: boolean;
}

export interface PlannerAccess {
  env: LocalContext["env"];
  environment: AutomationEnvironment;
}

export function openPlannerWithoutModel(ctx: LocalContext): PlannerAccess {
  // ensureRunning и дочерний сервер должны независимо вычислить один отпечаток.
  const env = ctx.localOnly ? { ...ctx.env, LUNA_PLUGIN_MODE: "local" } : ctx.env;
  return { env, environment: resolveEnvironment({ env }) };
}
