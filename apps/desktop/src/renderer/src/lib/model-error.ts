import type { Item } from "@luna/react";
import { modelError, unreachableProvider } from "../../../shared/server-errors.ts";

export { unreachableProvider };

/** Без подключённого клиента сервер заменяет «прервано» итогом фоновой сессии. */
export function cancellationText(item: Item | undefined): string | null {
  if (item?.kind !== "notice" || item.level !== "dim") return null;
  if (item.text.startsWith("фоновая сессия «") && item.text.endsWith("» прервана")) {
    return "Фоновая сессия прервана. Уже сделанные изменения могли сохраниться.";
  }
  return item.text === "прервано"
    ? "Ход отменён. Уже сделанные изменения могли сохраниться."
    : null;
}

/** Ошибка хода — это недоступный свой сервер модели (из `customProviders`). */
export function isCustomServerDown(text: string, customProviders: ReadonlySet<string>): boolean {
  const name = unreachableProvider(text);
  return name !== null && customProviders.has(name);
}

/** Для остальных ошибок используйте taskErrorText, не исходный ответ. */
export function modelErrorText(text: string): string | null {
  return modelError(text)?.message ?? null;
}
