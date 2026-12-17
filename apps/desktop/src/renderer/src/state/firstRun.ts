// Первый запуск: нужен ли мастер и с чего «Мастерская» начинает после него.
import type { Settings } from "@luna/client";
import { useCallback, useEffect, useState } from "react";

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

// Сохранённая на первом шаге модель ещё не означает завершение мастера.
const PENDING = "luna.wizard.pending";

function pendingWizard(): true | null {
  try {
    return window.localStorage.getItem(PENDING) === "1" ? true : null;
  } catch {
    return null;
  }
}

/** Решение по первым настройкам держится до успешного выбора папки или задачи. */
export function useFirstRun(settings: Settings | null, error: string | null = null): FirstRun {
  const [wizard, setWizard] = useState<boolean | null>(pendingWizard);
  if (wizard === null && settings !== null) setWizard(needsWizard(settings));
  // первое чтение настроек упало: «Мастерская» уже открыта, и поздний успех её не заменит
  else if (wizard === null && error !== null) setWizard(false);
  useEffect(() => {
    if (wizard === null) return;
    try {
      if (wizard) window.localStorage.setItem(PENDING, "1");
      else window.localStorage.removeItem(PENDING);
    } catch {
      // Без хранилища решение действует до перезагрузки окна.
    }
    window.luna?.orbCommand?.({ type: "firstRun", wizard });
  }, [wizard]);
  const finish = useCallback(() => setWizard(false), []);
  return { wizard, finish };
}
