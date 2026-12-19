import { useEffect, useSyncExternalStore } from "react";
import { useMediaQuery } from "./media.ts";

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

// В одном окне событие storage не приходит отправителю. Панель и настройки
// подписаны на один выбор, даже если localStorage недоступен.
const listeners = new Set<() => void>();
let currentMode: ThemeMode | undefined;

function getMode(): ThemeMode {
  return currentMode ?? readMode();
}

function subscribe(listener: () => void): () => void {
  currentMode ??= readMode();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) currentMode = undefined;
  };
}

function setMode(next: ThemeMode): void {
  currentMode = next;
  try {
    window.localStorage.setItem(KEY, next);
  } catch {
    // Не сохранилось — выбор действует до закрытия окна.
  }
  for (const listener of listeners) listener();
}

/**
 * Тема окна. Выбор хранится в localStorage (`luna.theme`); «системная» следует за ОС.
 * Итог пишется в `data-theme` на <html>, откуда его берут токены.
 */
export function useTheme(): {
  mode: ThemeMode;
  resolved: "dark" | "light";
  setMode: (mode: ThemeMode) => void;
} {
  const mode = useSyncExternalStore(subscribe, getMode);
  const systemDark = useMediaQuery(DARK_QUERY);
  const resolved = mode === "system" ? (systemDark ? "dark" : "light") : mode;

  useEffect(() => {
    const root = document.documentElement;
    if (root.dataset.theme !== resolved) root.dataset.theme = resolved;
  }, [resolved]);

  return { mode, resolved, setMode };
}
