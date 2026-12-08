import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

export type ThemeMode = "system" | "dark" | "light";

const KEY = "luna.theme";
const DARK_QUERY = "(prefers-color-scheme: dark)";

function readMode(): ThemeMode {
  try {
    const value = window.localStorage.getItem(KEY);
    if (value === "dark" || value === "light" || value === "system") return value;
  } catch {
    // хранилище недоступно — остаёмся на системной теме
  }
  return "system";
}

function subscribe(callback: () => void): () => void {
  const media = window.matchMedia(DARK_QUERY);
  media.addEventListener("change", callback);
  return () => media.removeEventListener("change", callback);
}

const systemIsDark = (): boolean => window.matchMedia(DARK_QUERY).matches;

/**
 * Тема окна. Выбор хранится в localStorage (`luna.theme`); «системная» следует за ОС.
 * Итог пишется в `data-theme` на <html>, откуда его берут токены.
 */
export function useTheme(): {
  mode: ThemeMode;
  resolved: "dark" | "light";
  setMode: (mode: ThemeMode) => void;
} {
  const [mode, setModeState] = useState<ThemeMode>(readMode);
  const systemDark = useSyncExternalStore(subscribe, systemIsDark);
  const resolved = mode === "system" ? (systemDark ? "dark" : "light") : mode;

  useEffect(() => {
    document.documentElement.dataset.theme = resolved;
  }, [resolved]);

  const setMode = useCallback((next: ThemeMode) => {
    setModeState(next);
    try {
      window.localStorage.setItem(KEY, next);
    } catch {
      // не сохранилось — выбор действует до закрытия окна
    }
  }, []);

  return { mode, resolved, setMode };
}
