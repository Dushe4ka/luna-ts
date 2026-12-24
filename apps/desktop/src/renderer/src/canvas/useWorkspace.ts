import type { LunaClient } from "@luna/client";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { CanvasContextValue } from "./context.ts";
import { CanvasSession } from "./session.ts";

export function useCanvasWorkspace(
  id: string | null,
  client: LunaClient | null,
  readOnly: boolean,
  running: boolean,
) {
  const sessions = useRef(new Map<string, CanvasSession>());
  const session = useMemo(() => new CanvasSession(id ?? ""), [id]);
  const active = id ? (sessions.current.get(id) ?? session) : session;
  const state = useSyncExternalStore(active.subscribe, active.get);
  useEffect(() => {
    if (!id) return;
    const map = sessions.current;
    map.delete(id);
    map.set(id, active);
    for (const [key, item] of map) {
      if (map.size <= 4) break;
      if (item !== active && !item.get().dirty && !item.get().working) {
        map.delete(key);
        item.dispose();
      }
    }
    active.connect(client, !!client && !readOnly);
    return () => {
      active.cancelList();
      void active.flush();
    };
  }, [id, active, client, readOnly]);
  useEffect(() => {
    const checkpoint = (event: BeforeUnloadEvent) => {
      for (const item of sessions.current.values())
        if (!item.checkpoint()) {
          event.preventDefault();
          void item.flush();
        }
    };
    window.addEventListener("beforeunload", checkpoint);
    const cache = sessions.current;
    return () => {
      window.removeEventListener("beforeunload", checkpoint);
      for (const item of cache.values()) item.dispose();
      cache.clear();
    };
  }, []);
  function forget(sessionId: string) {
    const item = sessions.current.get(sessionId) ?? new CanvasSession(sessionId);
    item.clearCheckpoint();
    sessions.current.delete(sessionId);
    item.dispose();
  }
  useEffect(() => {
    active.setRunning(running);
  }, [active, running]);
  const busy = !client || readOnly || state.working || running;
  const context = useMemo<CanvasContextValue | null>(
    () =>
      id && (client?.canvases || state.docs.length)
        ? {
            sessionId: id,
            docs: state.docs,
            readings: active.readings,
            active: state.docs.find((d) => d.id === state.id) ?? null,
            open: active.open,
            preview: active.preview,
            dismissSource: active.dismissSource,
            create: active.create,
            refresh: active.refresh,
            prepare: active.prepare,
            busy,
          }
        : null,
    [id, active, client, state.docs, state.id, busy],
  );
  return { session: active, state, context, busy, forget };
}

export function useCanvasSize(viewport: number, left: number, visible: boolean, focus: boolean) {
  const [preferred, setPreferred] = useState<number | null>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const temporary = visible && viewport - left < 850 && !!left;
  const leftWidth = focus || temporary ? 0 : left;
  const space = viewport - leftWidth;
  const limit = Math.max(320, space - 340);
  const width = focus
    ? viewport
    : Math.min(limit, Math.max(320, drag ?? preferred ?? Math.round(space * 0.6)));
  useEffect(() => {
    if (!visible || focus) setDrag(null);
  }, [visible, focus]);
  return {
    temporary,
    leftWidth,
    width,
    limit,
    dragging: drag !== null,
    onResize: (value: number, final: boolean) => {
      if (final) {
        setPreferred(Math.min(limit, Math.max(320, Math.round(value))));
        setDrag(null);
      } else setDrag(Math.round(value));
    },
    onCancel: () => setDrag(null),
  };
}
