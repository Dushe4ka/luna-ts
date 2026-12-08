// Медиазапрос как состояние React: узкое окно, «меньше движения» и т. п.
import { useCallback, useSyncExternalStore } from "react";

/** Совпадает ли `query` сейчас; меняется вместе с окном. */
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (notify: () => void) => {
      const media = window.matchMedia(query);
      media.addEventListener("change", notify);
      return () => media.removeEventListener("change", notify);
    },
    [query],
  );
  const get = () => window.matchMedia(query).matches;
  return useSyncExternalStore(subscribe, get, get);
}

/** Окно уже 900 px: список задач сворачивается в значки. */
export const NARROW_QUERY = "(max-width: 899px)";
