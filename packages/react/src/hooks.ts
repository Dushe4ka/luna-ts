/**
 * React-хуки над хранилищами `@luna/react`. Без JSX и без рендерера: работают в OpenTUI,
 * браузере и React Native.
 */
import type { LunaClient } from "@luna/client";
import type { CommandInfo } from "@luna/protocol";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { FALLBACK_COMMANDS } from "./commands.ts";
import type { SessionStore, SessionView } from "./session-store.ts";
import type { SessionsStore, SessionsView } from "./sessions-store.ts";

/** Снимок ленты сессии; перерисовка — не чаще раза за «кадр» планировщика хранилища. */
export function useLunaSession(store: SessionStore): SessionView {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

/** Хранилище со снимком, совместимое с `useSyncExternalStore`. */
export interface SnapshotSource<S> {
  subscribe(fn: () => void): () => void;
  getSnapshot(): S;
}

/** Поверхностное равенство двух объектов: те же ключи, значения равны по `Object.is`. */
export function shallowEqual<T>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  const keysA = Object.keys(a);
  if (keysA.length !== Object.keys(b).length) return false;
  return keysA.every(
    (key) =>
      Object.hasOwn(b, key) &&
      Object.is((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
  );
}

/**
 * Часть снимка хранилища: компонент перерисовывается, только когда меняется выбранное
 * (`isEqual`, по умолчанию {@link shallowEqual}), а не на каждую дельту стриминга.
 *
 * `select` может быть новой функцией на каждом рендере: берётся последняя. Пока снимок тот же,
 * выборка не пересчитывается; равная прежней выборка отдаётся прежним объектом, поэтому
 * `useSyncExternalStore` не видит изменения.
 */
export function useSessionSelector<S, T>(
  store: SnapshotSource<S>,
  select: (snapshot: S) => T,
  isEqual: (a: T, b: T) => boolean = shallowEqual,
): T {
  const latest = useRef({ select, isEqual });
  latest.current = { select, isEqual };
  const memo = useRef<{ store: SnapshotSource<S>; snapshot: S; value: T } | null>(null);
  const getSelection = useCallback((): T => {
    const snapshot = store.getSnapshot();
    const prev = memo.current;
    if (prev !== null && prev.store === store && Object.is(prev.snapshot, snapshot)) {
      return prev.value;
    }
    const next = latest.current.select(snapshot);
    const value =
      prev !== null && prev.store === store && latest.current.isEqual(prev.value, next)
        ? prev.value
        : next;
    memo.current = { store, snapshot, value };
    return value;
  }, [store]);
  const subscribe = useCallback((fn: () => void) => store.subscribe(fn), [store]);
  return useSyncExternalStore(subscribe, getSelection, getSelection);
}

/** Снимок списка сессий папки. */
export function useSessions(store: SessionsStore): SessionsView {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

/**
 * Команды для автодополнения: {@link FALLBACK_COMMANDS}, пока не пришёл список сервера
 * (`client.commands(workdir)`, один запрос на пару клиент/папка), и при ошибке запроса.
 * Поздний ответ (после смены `client`/`workdir` или размонтирования) отбрасывается.
 *
 * `client` должен быть стабильным (один объект на всё время жизни компонента, например из
 * контекста или `useMemo`): новый объект на каждый рендер — это новый запрос на каждый рендер.
 */
export function useCommands(
  client: Pick<LunaClient, "commands">,
  workdir: string,
): readonly CommandInfo[] {
  const [commands, setCommands] = useState<readonly CommandInfo[]>(FALLBACK_COMMANDS);
  useEffect(() => {
    let live = true;
    setCommands(FALLBACK_COMMANDS);
    client.commands(workdir).then(
      (list) => {
        if (live) setCommands(list);
      },
      () => {
        // нет списка сервера — остаётся запасной (как Python TUI)
      },
    );
    return () => {
      live = false;
    };
  }, [client, workdir]);
  return commands;
}
