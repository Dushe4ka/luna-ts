// Лента открытой задачи: хранилище из кэша (SessionCache), его снимок и действия.
import type { WireDecision } from "@luna/client";
import type { SendTurnOptions, SessionStore, SessionView } from "@luna/react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { TaskStatus } from "./projects.ts";
import { type SessionCache, sessionKey } from "./session-cache.ts";

/** Решение по карточке подтверждения. */
export type DecisionKind = "approve" | "reject" | "always";

export interface SessionApi {
  view: SessionView;
  /**
   * Действия доступны: есть живое хранилище, и его история загружена. Пока `false`, лента
   * может показывать снимок прежнего клиента — его карточки не кликаются.
   */
  live: boolean;
  send(text: string, opts?: SendTurnOptions): Promise<void>;
  cancel(): Promise<void>;
  /** Ответ на подтверждение `callId`; «всегда» — правило из запроса (`suggested_rule`). */
  decide(callId: string, kind: DecisionKind): Promise<void>;
}

export interface UseSessionOptions {
  /** Только история: без наблюдения за подтверждениями. */
  readOnly?: boolean;
  /** Статус задачи из списка задач (поток `/stream`). */
  status?: TaskStatus | null;
}

/** Статусы, при которых задача ещё работает на сервере. */
const ACTIVE: ReadonlySet<string> = new Set(["running", "queued", "waiting"]);

/** Как часто продлевать наблюдение вне хода, пока задача работает, мс. */
const WATCH_EVERY_MS = 4_000;

const EMPTY_VIEW: SessionView = Object.freeze({
  items: Object.freeze([]),
  busy: false,
  thought: "",
  approvals: Object.freeze([]),
  usage: null,
  cost: null,
  todos: Object.freeze([]),
  error: null,
});

const noSubscribe = () => () => {};
const emptySnapshot = () => EMPTY_VIEW;

/** Решение в форме провода; `null` — «всегда» без правила (решить так нельзя). */
export function wireDecision(kind: DecisionKind, rule: string): WireDecision | null {
  if (kind === "reject") return { type: "reject" };
  if (kind === "approve") return { type: "approve" };
  return rule === "" ? null : { type: "approve", always: rule };
}

interface Opened {
  cache: SessionCache;
  key: string;
  store: SessionStore;
}

/**
 * Лента задачи из кэша: уход на другую задачу хранилище не закрывает (идущий ход продолжает
 * писаться). Без клиента кэш закрыт — виден последний снимок, действий нет. После
 * переподключения виден снимок прежнего клиента, пока новое хранилище не загрузило историю.
 */
export function useSession(
  cache: SessionCache | null,
  sessionId: string,
  workdir: string,
  options: UseSessionOptions = {},
): SessionApi {
  const { readOnly = false, status = null } = options;
  const key = sessionKey(sessionId, workdir);
  const [opened, setOpened] = useState<Opened | null>(null);
  const [loaded, setLoaded] = useState<SessionStore | null>(null);

  useEffect(() => {
    if (cache === null || cache.disposed) return;
    const store = cache.open(sessionId, workdir, readOnly);
    setOpened({ cache, key: sessionKey(sessionId, workdir), store });
    let alive = true;
    void cache.whenLoaded(store).then(() => {
      if (alive) setLoaded(store);
    });
    return () => {
      alive = false;
      cache.leave(sessionId, workdir);
    };
  }, [cache, sessionId, workdir, readOnly]);

  const own = opened !== null && opened.cache === cache && opened.key === key ? opened.store : null;
  const ready =
    own !== null && cache !== null && !cache.disposed && (loaded === own || cache.isLoaded(own));
  let shown: SessionStore | null;
  if (ready) shown = own;
  else if (own !== null) shown = cache?.fallback(key) ?? own;
  else shown = cache?.peek(key) ?? cache?.fallback(key) ?? null;

  const view = useSyncExternalStore(
    shown?.subscribe ?? noSubscribe,
    shown?.getSnapshot ?? emptySnapshot,
    shown?.getSnapshot ?? emptySnapshot,
  );

  const live = useRef<SessionStore | null>(null);
  live.current = ready ? own : null;
  const sendable = useRef<SessionStore | null>(null);
  sendable.current = own !== null && cache !== null && !cache.disposed ? own : null;

  // задача работает (в том числе запущенная до открытия ленты): наблюдение вне хода
  // продлевается, чтобы её подтверждения дошли до карточек
  const active = status !== null && ACTIVE.has(status);
  const watched = ready && !readOnly ? own : null;
  useEffect(() => {
    if (!active || watched === null) return;
    watched.startWatching();
    const timer = setInterval(() => watched.startWatching(), WATCH_EVERY_MS);
    return () => clearInterval(timer);
  }, [active, watched]);

  // ход этой ленты: его конец не перечитывает историю поверх живой ленты. Задача стала
  // активной без нашего хода (запуск другого клиента) — пометка сбрасывается, и конец этого
  // запуска перечитает историю
  const ownRun = useRef(false);
  if (view.busy) ownRun.current = true;
  const wasActive = useRef(active);
  useEffect(() => {
    const before = wasActive.current;
    wasActive.current = active;
    const store = live.current;
    if (active && !before && !(store?.getSnapshot().busy ?? false)) ownRun.current = false;
    if (!before || active || store === null || ownRun.current) return;
    void store.loadHistory();
  }, [active]);

  const send = useCallback(async (text: string, opts?: SendTurnOptions) => {
    await sendable.current?.send(text, opts);
  }, []);

  const cancel = useCallback(async () => {
    await sendable.current?.cancel();
  }, []);

  const approvals = view.approvals;
  const decide = useCallback(
    async (callId: string, kind: DecisionKind) => {
      const store = live.current;
      if (store === null) return;
      const request = approvals.find((a) => a.call_id === callId);
      const decision = wireDecision(kind, request?.suggested_rule ?? "");
      if (decision === null) return;
      await store.decide(callId, decision);
    },
    [approvals],
  );

  return { view, live: ready, send, cancel, decide };
}
