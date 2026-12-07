/**
 * Уровни доступа для клиентов: текст подтверждения «Полного доступа» и уровень новой сессии.
 * Модуль лёгкий: его берёт CLI до загрузки сервера и реестра команд.
 */
import { ACCESS_LEVELS, type AccessLevel, parseAccess } from "@luna/core";
import type { LunaConfig } from "./config/config.ts";

/** Вопрос перед включением «Полного доступа» (текст спецификации, дословно). */
export const FULL_ACCESS_QUESTION =
  "Luna сможет менять любые файлы на компьютере и выполнять любые команды без вопросов. " +
  "Откат работает только для файлов внутри проекта.";

/** Ошибка неверного `--access` (как у argparse: выход 2). */
export const ACCESS_FLAG_ERROR = `luna: --access must be one of ${ACCESS_LEVELS.join(", ")}`;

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
