import type { LunaClient } from "@luna/client";
import type { AgentActivity } from "@luna/protocol";
import { useEffect, useMemo, useSyncExternalStore } from "react";

import { shallowEqual } from "./hooks.ts";

interface View {
  data: AgentActivity | null;
  error: string | null;
  stopping: ReadonlySet<string>;
}

/** Один опрос на открытый чат. Запросы чтения не перекрываются. */
export function createActivityStore(
  client: Pick<LunaClient, "agentActivity" | "stopAgent"> | null,
  id: string | null,
) {
  let view: View = { data: null, error: null, stopping: new Set() };
  const listeners = new Set<() => void>();
  let generation = 0;
  let revision = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reading = false;
  const subscribe = (fn: () => void) => {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  };
  const publish = (patch: Partial<View>) => {
    view = { ...view, ...patch };
    for (const fn of listeners) fn();
  };
  function schedule() {
    clearTimeout(timer);
    const busy = view.data?.runs.some((run) => run.status === "queued" || run.status === "running");
    timer = setTimeout(refresh, busy ? 650 : 2500);
  }
  async function refresh() {
    if (!client || !id || reading || view.stopping.size) return;
    clearTimeout(timer);
    reading = true;
    const ticket = ++revision;
    try {
      const data = await client.agentActivity(id);
      if (ticket !== revision) return;
      // Большую ленту не перерисовываем по таймеру, если снимок не изменился.
      const previous = view.data;
      if (
        !view.error &&
        previous?.maxParallel === data.maxParallel &&
        previous.runs.length === data.runs.length &&
        data.runs.every((run, index) => shallowEqual(run, previous.runs[index]))
      )
        return;
      publish({ data, error: null });
    } catch {
      if (ticket === revision) publish({ error: "Не удалось обновить список агентов." });
    } finally {
      if (ticket === revision) {
        reading = false;
        schedule();
      }
    }
  }
  async function stop(runId: string) {
    if (!client || !id || view.stopping.has(runId)) return false;
    const current = generation;
    const ticket = ++revision;
    reading = false;
    clearTimeout(timer);
    publish({ stopping: new Set([...view.stopping, runId]), error: null });
    try {
      const data = await client.stopAgent(id, runId);
      if (current !== generation) return false;
      if (ticket === revision) publish({ data });
      return true;
    } catch {
      if (current === generation) publish({ error: "Не удалось остановить агента." });
      return false;
    } finally {
      if (current === generation) {
        const stopping = new Set(view.stopping);
        stopping.delete(runId);
        publish({ stopping });
        if (!stopping.size) schedule();
      }
    }
  }
  function dispose() {
    clearTimeout(timer);
    generation++;
    revision++;
    reading = false;
    view = { ...view, stopping: new Set() };
  }
  return { getSnapshot: () => view, subscribe, refresh, stop, dispose };
}

export function useAgentActivity(client: LunaClient | null, id: string | null) {
  const store = useMemo(() => createActivityStore(client, id), [client, id]);
  const view = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  useEffect(() => {
    void store.refresh();
    return store.dispose;
  }, [store]);
  return { ...view, refresh: store.refresh, stop: store.stop };
}
