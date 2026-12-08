// Первый запуск: нужен ли мастер и с чего «Мастерская» начинает после него.
import type { Settings } from "@luna/client";
import { useCallback, useState } from "react";

/** С чего «Мастерская» начинает после мастера: папка-проект или только что созданная задача. */
export type StartTarget =
  | { kind: "project"; workdir: string }
  | { kind: "task"; id: string; workdir: string };

/**
 * Модель не настроена: у текущего провайдера нет ключа, и это не свой сервер (он бывает без
 * ключа) и не `ollama` (локальный, ключа не требует). Пользователь CLI с настроенным
 * провайдером — `false`.
 */
export function needsWizard(settings: Settings): boolean {
  const entry = settings.providers.find((p) => p.name === settings.provider);
  if (entry === undefined) return true;
  if (entry.has_key) return false;
  return entry.kind !== "custom" && entry.name !== "ollama";
}

export interface FirstRun {
  /** `null` — настройки ещё не пришли, решить рано. */
  wizard: boolean | null;
  /** Мастер закончен. */
  finish(): void;
}

/**
 * Решение «показывать мастер» принимается один раз по первым пришедшим настройкам и держится:
 * сохранив ключ на первом шаге, человек не должен потерять мастер посреди пути. «Готово»
 * ставит только {@link FirstRun.finish}; ошибка первого чтения — «мастера нет» насовсем; закрыли окно раньше — на следующем запуске модель
 * всё ещё не настроена, и мастер откроется снова.
 */
export function useFirstRun(settings: Settings | null, error: string | null = null): FirstRun {
  const [wizard, setWizard] = useState<boolean | null>(null);
  if (wizard === null && settings !== null) setWizard(needsWizard(settings));
  // первое чтение настроек упало: «Мастерская» уже открыта, и поздний успех её не заменит
  else if (wizard === null && error !== null) setWizard(false);
  const finish = useCallback(() => setWizard(false), []);
  return { wizard, finish };
}
