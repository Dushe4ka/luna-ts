// Хранилища лент задач на время жизни клиента: переключение задач не закрывает идущий ход,
// поэтому, вернувшись, пользователь видит, что ответ продолжает писаться.
import type { LunaClient } from "@luna/client";
import { type Scheduler, SessionStore } from "@luna/react";
import { useEffect, useState } from "react";

/**
 * Сколько хранилищ держат открытый поток (ход или наблюдение). Chromium даёт 6 соединений
 * HTTP/1.1 на адрес; `/stream` и прочие запросы окна тоже должны пролезть.
 */
export const MAX_LIVE = 3;
/** Сколько хранилищ держать всего (простаивающие — только снимок в памяти). */
export const MAX_STORES = 12;

/** Ключ задачи в кэше. */
export const sessionKey = (sessionId: string, workdir: string): string =>
  `${sessionId}\n${workdir}`;

export interface QuestionDraft {
  callId: string;
  text: string;
  selected: string[];
}

interface Entry {
  store: SessionStore;
  /** Один открытый ask_user на сессию. Удаляется вместе с записью кэша. */
  questionDraft?: QuestionDraft;
  /** Когда задачу последний раз открывали (счётчик, не время). */
  viewed: number;
  /** История загружена хотя бы раз. */
  loaded: Promise<void>;
  isLoaded: boolean;
  unsubscribe: () => void;
}

export interface SessionCacheOptions {
  scheduler?: Scheduler | undefined;
  maxLive?: number;
  maxStores?: number;
}

export class SessionCache {
  readonly client: LunaClient;
  /** Перезапуск уже отмечен просмотренным на сервере, но нового хода ещё не было. */
  readonly interrupted = new Set<string>();
  private readonly scheduler: Scheduler | undefined;
  private readonly maxLive: number;
  private readonly maxStores: number;
  private readonly entries = new Map<string, Entry>();
  /** Кэш прежнего клиента: его снимки видны, пока новый не загрузил историю. */
  private previous: SessionCache | null = null;
  private current: string | null = null;
  private tick = 0;
  private disposedFlag = false;

  constructor(client: LunaClient, options: SessionCacheOptions = {}) {
    this.client = client;
    this.scheduler = options.scheduler;
    this.maxLive = options.maxLive ?? MAX_LIVE;
    this.maxStores = options.maxStores ?? MAX_STORES;
  }

  get disposed(): boolean {
    return this.disposedFlag;
  }

  /** Запомнить кэш прежнего клиента (одно звено: его собственный прежний забывается). */
  adopt(previous: SessionCache | null): void {
    if (previous === this) return;
    if (previous !== null) previous.previous = null;
    this.previous = previous;
  }

  /** Хранилище задачи без открытия (снимок прежнего клиента и т. п.). */
  peek(key: string): SessionStore | null {
    return this.entries.get(key)?.store ?? null;
  }

  questionDraft(key: string, callId: string): QuestionDraft | undefined {
    const draft = this.entries.get(key)?.questionDraft;
    return draft?.callId === callId ? draft : undefined;
  }

  saveQuestionDraft(key: string, draft: QuestionDraft): void {
    const entry = this.entries.get(key);
    if (entry && !this.disposedFlag) entry.questionDraft = draft;
  }

  // Быстрый фоновый запуск может целиком пройти между двумя кадрами /stream.
  // Обновляем только уже открывавшийся чат. loadHistory бережёт живой ответ.
  refreshScheduled(sessionId: string): void {
    for (const { store } of this.entries.values()) {
      if (store.sessionId === sessionId) void store.loadHistory();
    }
  }

  /** Снимок той же задачи у прежнего клиента. */
  fallback(key: string): SessionStore | null {
    return this.previous?.peek(key) ?? null;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  get size(): number {
    return this.entries.size;
  }

  isLoaded(store: SessionStore): boolean {
    for (const entry of this.entries.values()) if (entry.store === store) return entry.isLoaded;
    return false;
  }

  whenLoaded(store: SessionStore): Promise<void> {
    for (const entry of this.entries.values()) if (entry.store === store) return entry.loaded;
    return new Promise<void>(() => {});
  }

  /**
   * Открыть задачу: взять хранилище из кэша или создать. Простаивающее хранилище перечитывает
   * историю (за время отсутствия задача могла измениться), затем наблюдает вне хода.
   */
  open(sessionId: string, workdir: string, readOnly: boolean, background = false): SessionStore {
    if (this.disposedFlag) throw new Error("SessionCache закрыт");
    const key = sessionKey(sessionId, workdir);
    this.tick += 1;
    if (!background) this.current = key;
    let entry = this.entries.get(key);
    if (entry === undefined) {
      const store = new SessionStore({
        client: this.client,
        sessionId,
        workdir,
        ...(this.scheduler === undefined ? {} : { scheduler: this.scheduler }),
      });
      const made: Entry = {
        store,
        viewed: this.tick,
        loaded: Promise.resolve(),
        isLoaded: false,
        unsubscribe: store.subscribe(() => this.onChange(key)),
      };
      made.loaded = store.loadHistory().then(() => {
        made.isLoaded = true;
        if (!readOnly && this.current === key && !this.disposedFlag) store.startWatching();
      });
      entry = made;
      this.entries.set(key, entry);
    } else {
      entry.viewed = this.tick;
      const { store } = entry;
      if (!store.getSnapshot().busy) {
        void store.loadHistory().then(() => {
          if (!readOnly && this.current === key && !this.disposedFlag) store.startWatching();
        });
      }
    }
    this.enforce();
    return entry.store;
  }

  /** Задачу закрыли: простаивающее хранилище перестаёт наблюдать (не держит соединение). */
  leave(sessionId: string, workdir: string): void {
    const key = sessionKey(sessionId, workdir);
    if (this.current === key) this.current = null;
    const entry = this.entries.get(key);
    if (entry !== undefined && !entry.store.getSnapshot().busy) entry.store.stopWatching();
  }

  /** Закрыть все хранилища (смена или потеря клиента, размонтирование). */
  dispose(): void {
    this.disposedFlag = true;
    this.current = null;
    for (const entry of this.entries.values()) {
      delete entry.questionDraft;
      entry.unsubscribe();
      entry.store.dispose();
    }
    // снимки остаются читаемыми у закрытых хранилищ: кэш не очищается
  }

  /**
   * Ход фоновой задачи закончился: `send` после хода включает наблюдение, а фоновой задаче
   * оно ни к чему — соединение освобождается. Проверка — микрозадачей: `startWatching`
   * вызывается уже после уведомления.
   */
  private onChange(key: string): void {
    const current = this.entries.get(key);
    if (current?.questionDraft) {
      const { callId } = current.questionDraft;
      const { approvals } = current.store.getSnapshot();
      if (!approvals.some((a) => a.name === "ask_user" && a.call_id === callId))
        delete current.questionDraft;
    }
    queueMicrotask(() => {
      const entry = this.entries.get(key);
      if (entry === undefined || this.disposedFlag || this.current === key) return;
      if (!entry.store.getSnapshot().busy) entry.store.stopWatching();
    });
  }

  private evict(key: string): void {
    const entry = this.entries.get(key);
    if (entry === undefined) return;
    entry.unsubscribe();
    // поток хода закрывается, сам ход на сервере продолжается
    entry.store.dispose();
    this.entries.delete(key);
    this.interrupted.delete(key);
  }

  /** Старейшие по открытию, кроме текущей. */
  private others(filter: (entry: Entry) => boolean): string[] {
    return [...this.entries]
      .filter(([key, entry]) => key !== this.current && filter(entry))
      .sort(([, a], [, b]) => a.viewed - b.viewed)
      .map(([key]) => key);
  }

  /** Лимиты: потоков — за счёт давно не открытых идущих; всего — сначала простаивающие. */
  private enforce(): void {
    const busy = (entry: Entry) => entry.store.getSnapshot().busy;
    const live = this.others(busy);
    const liveCount = live.length + (this.current === null ? 0 : 1);
    for (const key of live.slice(0, Math.max(0, liveCount - this.maxLive))) this.evict(key);
    const extra = this.entries.size - this.maxStores;
    if (extra <= 0) return;
    const order = [...this.others((e) => !busy(e)), ...this.others(busy)];
    for (const key of order.slice(0, extra)) this.evict(key);
  }
}

/**
 * Кэш хранилищ на время жизни клиента. Новый клиент — новый кэш (прежний закрывается, его
 * снимки видны до загрузки истории); без клиента остаётся прежний, уже закрытый кэш.
 */
export function useSessionCache(
  client: LunaClient | null,
  scheduler?: Scheduler,
): SessionCache | null {
  const [cache, setCache] = useState<SessionCache | null>(null);
  useEffect(() => {
    if (client === null) return;
    const next = new SessionCache(client, { scheduler });
    setCache((prev) => {
      next.adopt(prev);
      return next;
    });
    const refresh = (event: Event) => {
      if (event instanceof CustomEvent && typeof event.detail === "string") {
        next.refreshScheduled(event.detail);
      }
    };
    window.addEventListener("luna-planner-change", refresh);
    return () => {
      window.removeEventListener("luna-planner-change", refresh);
      next.dispose();
    };
  }, [client, scheduler]);
  // кэш другого клиента (ещё не заменён эффектом) не годится для действий, но снимки даёт
  return cache;
}
