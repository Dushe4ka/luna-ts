// Лента открытой задачи: SessionStore из @luna/react, его снимок и действия.
import type { LunaClient, WireDecision } from "@luna/client";
import { type Scheduler, type SendTurnOptions, SessionStore, type SessionView } from "@luna/react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { TaskStatus } from "./projects.ts";

/** Решение по карточке подтверждения. */
export type DecisionKind = "approve" | "reject" | "always";

export interface SessionApi {
  view: SessionView;
  /** Есть живое хранилище с клиентом: действия доступны. */
  live: boolean;
  send(text: string, opts?: SendTurnOptions): Promise<void>;
  cancel(): Promise<void>;
  /** Ответ на подтверждение `callId`; «всегда» — правило из запроса (`suggested_rule`). */
  decide(callId: string, kind: DecisionKind): Promise<void>;
}

export interface UseSessionOptions {
  /** Планировщик уведомлений хранилища; тесты подставляют синхронный. */
  scheduler?: Scheduler | undefined;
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

interface Shown {
  store: SessionStore;
  key: string;
}

/** Решение в форме провода; `null` — «всегда» без правила (решить так нельзя). */
export function wireDecision(kind: DecisionKind, rule: string): WireDecision | null {
  if (kind === "reject") return { type: "reject" };
  if (kind === "approve") return { type: "approve" };
  return rule === "" ? null : { type: "approve", always: rule };
}

/**
 * Хранилище ленты задачи. Новый клиент или другая задача — новое хранилище: история,
 * затем наблюдение вне хода. Без клиента (связь потеряна) остаётся последний снимок той же
 * задачи, действия ничего не делают. После переподключения прежний снимок виден, пока не
 * пришла свежая история, — лента не мигает пустотой.
 */
export function useSession(
  client: LunaClient | null,
  sessionId: string,
  workdir: string,
  options: UseSessionOptions = {},
): SessionApi {
  const { scheduler, readOnly = false, status = null } = options;
  const key = `${sessionId}\n${workdir}`;
  const [shown, setShown] = useState<Shown | null>(null);
  const live = useRef<SessionStore | null>(null);
  /** Ход начат отсюда: конец задачи не перечитывает историю поверх живой ленты. */
  const sent = useRef(false);
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;

  useEffect(() => {
    if (client === null) return;
    const store = new SessionStore({
      client,
      sessionId,
      workdir,
      ...(scheduler === undefined ? {} : { scheduler }),
    });
    const storeKey = `${sessionId}\n${workdir}`;
    live.current = store;
    sent.current = false;
    let alive = true;
    // другая задача — сразу её (пустая) лента; та же задача — прежний снимок до истории
    setShown((prev) => (prev?.key === storeKey ? prev : { store, key: storeKey }));
    void store.loadHistory().then(() => {
      if (!alive) return;
      setShown({ store, key: storeKey });
      if (!readOnlyRef.current) store.startWatching();
    });
    return () => {
      alive = false;
      if (live.current === store) live.current = null;
      // поток хода закрывается, сам ход на сервере продолжается
      store.dispose();
    };
  }, [client, sessionId, workdir, scheduler]);

  // снимок — только своей задачи: при потере связи могли открыть другую
  const current = shown?.key === key ? shown.store : null;
  const view = useSyncExternalStore(
    current?.subscribe ?? noSubscribe,
    current?.getSnapshot ?? emptySnapshot,
    current?.getSnapshot ?? emptySnapshot,
  );

  // задача работает (в том числе запущенная до открытия ленты): наблюдение вне хода
  // продлевается, чтобы её подтверждения дошли до карточек
  const active = status !== null && ACTIVE.has(status);
  useEffect(() => {
    const store = live.current;
    if (!active || readOnly || store === null || client === null) return;
    store.startWatching();
    const timer = setInterval(() => store.startWatching(), WATCH_EVERY_MS);
    return () => clearInterval(timer);
  }, [active, readOnly, client]);

  // задача закончилась не нашим ходом — перечитать историю, чтобы показать её итог
  const wasActive = useRef(active);
  useEffect(() => {
    const before = wasActive.current;
    wasActive.current = active;
    const store = live.current;
    if (!before || active || store === null || sent.current) return;
    void store.loadHistory();
  }, [active]);

  const send = useCallback(async (text: string, opts?: SendTurnOptions) => {
    const store = live.current;
    if (store === null) return;
    sent.current = true;
    await store.send(text, opts);
  }, []);

  const cancel = useCallback(async () => {
    await live.current?.cancel();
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

  return { view, live: client !== null && current !== null, send, cancel, decide };
}
