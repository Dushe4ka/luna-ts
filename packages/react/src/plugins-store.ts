import type { LunaClient } from "@luna/client";
import type { PluginPage } from "@luna/protocol";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { readable } from "./errors.ts";

type View = { page: PluginPage | null; loading: boolean; error: string | null };
export function createPluginsStore(
  client: Pick<LunaClient, "listPlugins"> | null,
  id: string | null,
) {
  let view: View = { page: null, loading: false, error: null };
  let active: AbortController | undefined;
  let query = "";
  const listeners = new Set<() => void>();
  function publish(change: Partial<View>) {
    view = { ...view, ...change };
    for (const notify of listeners) notify();
  }
  async function request(cursor = 0) {
    if (!client || !id) return;
    active?.abort();
    const controller = new AbortController();
    active = controller;
    publish({ loading: true, error: null });
    try {
      const page = await client.listPlugins(id, { query, cursor }, controller.signal);
      if (controller.signal.aborted) return;
      const items = cursor ? [...(view.page?.items ?? []), ...page.items] : page.items;
      publish({ loading: false, page: { ...page, items } });
    } catch (err) {
      if (!controller.signal.aborted)
        publish({
          loading: false,
          error: err instanceof Error ? readable(err) : "Не удалось открыть библиотеку.",
        });
    }
  }
  return {
    getSnapshot: () => view,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh: () => request(),
    search: (value: string) => {
      query = value;
      return request();
    },
    more: () => {
      const cursor = view.page?.next;
      if (cursor !== undefined && !view.loading) return request(cursor);
    },
    invalidate: () => {
      active?.abort();
      active = undefined;
    },
  };
}
export function usePlugins(client: LunaClient | null, id: string | null) {
  const store = useMemo(() => createPluginsStore(client, id), [client, id]);
  const view = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  useEffect(() => {
    void store.refresh();
    return store.invalidate;
  }, [store]);
  return { ...view, search: store.search, refresh: store.refresh, more: store.more };
}
