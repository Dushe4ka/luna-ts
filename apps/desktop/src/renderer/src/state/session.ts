// Лента открытой задачи: хранилище из кэша (SessionCache), его снимок и действия.
import type { WireDecision } from "@luna/client";
import type {
  Item,
  SendTurnOptions,
  SessionStore,
  SessionView,
  SubmissionResult,
} from "@luna/react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { type TaskStatus, WORKING_STATUSES } from "./projects.ts";
import { type SessionCache, sessionKey } from "./session-cache.ts";

/** Решение по карточке подтверждения. */
export type DecisionKind =
  | "approve"
  | "reject"
  | "always"
  | { type: "edit"; args: { answers: string[] } };

export interface SessionApi {
  view: SessionView;
  /** Только текст той отправки, которая закончилась последней ошибкой ленты. */
  retryText?: string | undefined;
  /**
   * Действия доступны: есть живое хранилище, и его история загружена. Пока `false`, лента
   * может показывать снимок прежнего клиента — его карточки не кликаются.
   */
  live: boolean;
  /** Для отправки с clientMessageId возвращает подтверждённый результат приёма. */
  // biome-ignore lint/suspicious/noConfusingVoidType: прежние клиенты возвращают Promise<void>.
  send(text: string, opts?: SendTurnOptions): Promise<SubmissionResult | void>;
  /** Перечитать ленту после явной сверки принятой отправки. */
  reloadHistory?(): Promise<void>;
  cancel(): Promise<void>;
  /** Ответ на подтверждение `callId`; «всегда» — правило из запроса (`suggested_rule`). */
  decide(callId: string, kind: DecisionKind): Promise<void>;
}

export interface UseSessionOptions {
  /** Только история: без наблюдения за подтверждениями. */
  readOnly?: boolean;
  /** Статус задачи из списка задач (поток `/stream`). */
  status?: TaskStatus | null;
  queueRevision?: number | undefined;
  noticeRunId?: string | undefined;
}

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
export function wireDecision(kind: DecisionKind, rule: string, name?: string): WireDecision | null {
  if (kind === "reject") return { type: "reject" };
  if (name === "ask_user") {
    if (typeof kind !== "object") return null;
    return { type: "edit", args: { answers: kind.args.answers } };
  }
  if (typeof kind === "object") return null;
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
  const sendable = useRef<SessionStore | null>(null);
  const live = useRef<SessionStore | null>(null);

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
      if (sendable.current === store) sendable.current = null;
      if (live.current === store) live.current = null;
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

  live.current = ready ? own : null;
  sendable.current = own !== null && cache !== null && !cache.disposed ? own : null;

  // задача работает (в том числе запущенная до открытия ленты): наблюдение вне хода
  // продлевается, чтобы её подтверждения дошли до карточек
  const active = status !== null && WORKING_STATUSES.has(status);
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
  // Собственный и следующий серверный ход могут смениться без промежуточного idle.
  const revision = useRef(options.queueRevision);
  const lastRun = useRef(options.noticeRunId);
  const reloadOnDone = useRef(false);
  const waitingOutsideTurn = !view.busy && view.approvals.some((a) => a.name === "ask_user");
  const missed = useRef<string | undefined>(undefined);
  useEffect(() => {
    const before = wasActive.current;
    wasActive.current = active;
    // В одном снимке после переподключения может оказаться уже следующий завершённый ход.
    if (active && !before && !options.noticeRunId) lastRun.current = undefined;
    if (options.noticeRunId && lastRun.current !== options.noticeRunId) {
      lastRun.current = options.noticeRunId;
      missed.current = !before && !active ? options.noticeRunId : undefined;
    }
    if (revision.current !== options.queueRevision) {
      revision.current = options.queueRevision;
      if (before || active || view.busy) reloadOnDone.current = true;
    }
    // После обрыва /messages наблюдатель получает вопросы, но не текст продолжения.
    if (active && waitingOutsideTurn) reloadOnDone.current = true;
    const store = ready ? own : null;
    if (active && !before && !(store?.getSnapshot().busy ?? false)) ownRun.current = false;
    if (active || view.busy || store === null) return;
    // Статус быстрого ответа может прийти раньше turn_started. Сверяем после конца
    // потока, чтобы не пересоздать уже показанные документы и раскрытые источники.
    const external = missed.current !== undefined && !store.receivedRun(missed.current);
    missed.current = undefined;
    if (
      !reloadOnDone.current &&
      !external &&
      (!before || ownRun.current || store.receivedRun(lastRun.current))
    )
      return;
    reloadOnDone.current = false;
    void store.loadHistory();
  }, [
    active,
    view.busy,
    waitingOutsideTurn,
    options.queueRevision,
    options.noticeRunId,
    ready,
    own,
  ]);

  const [failed, setFailed] = useState<{ notice: Item; text: string } | null>(null);
  const send = useCallback(
    async (text: string, opts?: SendTurnOptions) => {
      const d2 = opts?.clientMessageId !== undefined || opts?.materialIds !== undefined;
      if (own === null || sendable.current !== own || (d2 && readOnly)) {
        return d2 ? { status: "rejected" as const } : undefined;
      }
      // При отклонении вложений хранилище убирает эхо. Искать текст по ленте опасно:
      // последней репликой пользователя снова станет предыдущая команда.
      setFailed(null);
      const result = await own.send(text, opts);
      const { items, error } = own.getSnapshot();
      const notice = items.at(-1);
      if (
        !d2 &&
        opts?.echo !== false &&
        !opts?.images?.length &&
        notice?.kind === "notice" &&
        notice.level === "error" &&
        notice.text === error
      ) {
        setFailed({ notice, text });
      }
      return result;
    },
    [own, readOnly],
  );

  const reloadHistory = useCallback(async () => {
    if (own !== null && live.current === own) await own.loadHistory();
  }, [own]);

  const cancel = useCallback(async () => {
    await sendable.current?.cancel();
  }, []);

  const approvals = view.approvals;
  const decide = useCallback(
    async (callId: string, kind: DecisionKind) => {
      const store = live.current;
      if (store === null) return;
      const request = approvals.find((a) => a.call_id === callId);
      if (!request || !store.getSnapshot().approvals.includes(request)) return;
      const decision = wireDecision(kind, request.suggested_rule, request.name);
      if (decision === null) return;
      await store.decide(callId, decision);
    },
    [approvals],
  );

  const retryText = failed && failed.notice === view.items.at(-1) ? failed.text : undefined;
  return { view, live: ready, send, retryText, reloadHistory, cancel, decide };
}
