import type { LunaClient } from "@luna/client";
import type { ExtensionChange, ExtensionList } from "@luna/protocol";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { readable } from "./errors.ts";

interface ExtensionsView {
  data: ExtensionList | null;
  loading: boolean;
  saving: boolean;
  error: string | null;
}

/** Отдельный экземпляр для каждой открытой сессии. Поздний GET не отменяет результат POST. */
export function createExtensionsStore(
  client: Pick<LunaClient, "extensions" | "changeExtension"> | null,
  id: string | null,
) {
  let view: ExtensionsView = { data: null, loading: false, saving: false, error: null };
  const listeners = new Set<() => void>();
  let revision = 0;
  function publish(patch: Partial<ExtensionsView>) {
    view = { ...view, ...patch };
    for (const listener of listeners) listener();
  }

  async function request(input?: ExtensionChange): Promise<boolean> {
    if (!client || !id || view.saving) return false;
    const ticket = ++revision;
    publish({ loading: !input, saving: !!input, error: null });
    try {
      const data = await (input ? client.changeExtension(id, input) : client.extensions(id));
      if (ticket !== revision) return false;
      publish({ data, loading: false, saving: false });
      return true;
    } catch (err) {
      if (ticket === revision) {
        publish({
          loading: false,
          saving: false,
          error: err instanceof Error ? readable(err) : "Не удалось обновить расширения.",
        });
      }
      return false;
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
    refresh: () => {
      void request();
    },
    change: (input: ExtensionChange) => request(input),
    invalidate() {
      revision++;
      view = { ...view, loading: false, saving: false };
    },
  };
}

export function useExtensions(client: LunaClient | null, id: string | null) {
  const store = useMemo(() => createExtensionsStore(client, id), [client, id]);
  const view = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  useEffect(() => {
    store.refresh();
    return store.invalidate;
  }, [store]);
  return { ...view, refresh: store.refresh, change: store.change };
}
