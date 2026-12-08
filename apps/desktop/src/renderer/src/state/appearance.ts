// Внешний вид окна (не настройки агента): фон «Созвездия», густота звёзд, «меньше движения».
// Хранится в localStorage окна, как тема; недоступное хранилище — значения по умолчанию.
import { useCallback, useEffect, useMemo, useState } from "react";
import type { Density } from "../lib/constellation.ts";

export interface Appearance {
  /** Фон «Созвездия» включён. */
  background: boolean;
  density: Density;
  /** «Меньше движения»: длительности 0, фон — один неподвижный кадр. */
  reduceMotion: boolean;
}

export const DEFAULT_APPEARANCE: Readonly<Appearance> = Object.freeze({
  background: true,
  density: "medium",
  reduceMotion: false,
});

const KEY = "luna.appearance";
const DENSITIES: readonly string[] = ["few", "medium", "many"];

/** Сохранённый вид; битое или чужое значение поля — значение по умолчанию. */
export function readAppearance(): Appearance {
  let raw: unknown = null;
  try {
    raw = JSON.parse(window.localStorage.getItem(KEY) ?? "null");
  } catch {
    raw = null;
  }
  const saved = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  return {
    background:
      typeof saved.background === "boolean" ? saved.background : DEFAULT_APPEARANCE.background,
    density: DENSITIES.includes(saved.density as string)
      ? (saved.density as Density)
      : DEFAULT_APPEARANCE.density,
    reduceMotion:
      typeof saved.reduceMotion === "boolean"
        ? saved.reduceMotion
        : DEFAULT_APPEARANCE.reduceMotion,
  };
}

export interface AppearanceApi {
  appearance: Appearance;
  setAppearance(patch: Partial<Appearance>): void;
}

/**
 * Внешний вид окна. «Меньше движения» пишется в `data-motion="reduce"` на <html>: токены
 * обнуляют длительности так же, как при системной настройке.
 */
export function useAppearance(): AppearanceApi {
  const [appearance, setState] = useState<Appearance>(readAppearance);

  useEffect(() => {
    const root = document.documentElement;
    if (appearance.reduceMotion) root.dataset.motion = "reduce";
    else delete root.dataset.motion;
  }, [appearance.reduceMotion]);

  const setAppearance = useCallback((patch: Partial<Appearance>) => {
    setState((prev) => {
      const next = { ...prev, ...patch };
      try {
        window.localStorage.setItem(KEY, JSON.stringify(next));
      } catch {
        // не сохранилось — выбор действует до закрытия окна
      }
      return next;
    });
  }, []);

  return useMemo(() => ({ appearance, setAppearance }), [appearance, setAppearance]);
}
