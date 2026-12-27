/**
 * Уровни доступа для клиентов: текст подтверждения «Полного доступа» и уровень новой сессии.
 * Модуль лёгкий: его берёт CLI до загрузки сервера и реестра команд.
 */
import { type AccessLevel, parseAccess } from "@luna/core";
import type { LunaConfig } from "./config/config.ts";

/** Старый edits читаем и принимаем в явных командах, но больше не предлагаем. */
export const ACCESS_CHOICES = ["ask", "auto", "full"] as const;
export const ACCESS_LABELS: Record<AccessLevel, string> = {
  ask: "Запрашивать разрешение",
  edits: "Автоправки (старый режим)",
  auto: "Подтверждать за меня",
  full: "Полный доступ",
};
export const ACCESS_HINTS: Record<AccessLevel, string> = {
  ask: "Luna спросит перед правками и запуском команд.",
  edits: "Luna создаёт и правит файлы проекта без запроса. Для команд нужно разрешение.",
  auto: "Обычные правки и команды — автоматически, рискованные — с подтверждением.",
  full: "Команды и правки без запросов, включая файлы вне проекта.",
};
export const ACCESS_LIST = ACCESS_CHOICES.join(", ");
export const ACCESS_HELP = `access level: ${ACCESS_LIST} (/access [level] [--project|--always])`;

export function accessTitle(current: AccessLevel): string {
  return `Доступ в этом чате\nСейчас · ${ACCESS_LABELS[current]}`;
}

export const FULL_ACCESS_QUESTION =
  "Luna сможет менять любые файлы, даже вне проекта, и выполнять команды без запросов. " +
  "Откат работает только внутри проекта.";

/** Ошибка неверного `--access` (как у argparse: выход 2). */
export const ACCESS_FLAG_ERROR = `luna: --access must be one of ${ACCESS_LIST}`;

/**
 * Уровень из флагов: `--access` главнее `--yes` (`--yes` = `auto`); `undefined` — флагов нет;
 * `null` — неверное значение `--access`.
 */
export function flagAccess(values: {
  access?: string | undefined;
  yes?: boolean | undefined;
}): AccessLevel | null | undefined {
  if (values.access !== undefined) return parseAccess(values.access);
  return values.yes ? "auto" : undefined;
}

/**
 * Уровень, который клиент закрепляет за новой сессией (`POST /sessions`). Явный флаг
 * (`explicit`) — всегда, `full` — с подтверждением (человек его уже дал). Без флага —
 * только `edits` / `auto` этого клиента (его `LUNA_ACCESS` / `LUNA_YOLO`, как прежний
 * `yolo`); `ask` и `full` сервер берёт из того же конфига сам, и `full` папки не
 * закрепляется за сессией, пока его не снимут.
 */
export function sessionAccess(
  config: Pick<LunaConfig, "access">,
  explicit: AccessLevel | undefined,
): { access?: AccessLevel; confirmFull?: boolean } {
  if (explicit !== undefined) {
    return explicit === "full" ? { access: explicit, confirmFull: true } : { access: explicit };
  }
  return config.access === "edits" || config.access === "auto" ? { access: config.access } : {};
}

/**
 * Напоминание об уровне открытой или продолженной сессии: уровень сохраняется в сессии, и
 * `luna -c` после `--access full` / `--yes` иначе молча продолжил бы с ним.
 */
export function resumedAccessNotice(
  level: unknown,
): { level: "info" | "warn"; text: string } | null {
  const access = parseAccess(level);
  if (access === null || access === "ask") return null;
  return {
    level: access === "full" ? "warn" : "info",
    text: `${ACCESS_LABELS[access]}. ${ACCESS_HINTS[access]} Изменить — /access`,
  };
}
