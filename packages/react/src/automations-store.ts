import {
  type AutomationDetails,
  AutomationError,
  type AutomationRunSummary,
  type AutomationSnapshot,
  type AutomationsClient,
  type LunaClient,
  type Seq,
  ServerError,
} from "@luna/client";
import type { AutomationCapacity } from "@luna/protocol";
import { useSyncExternalStore } from "react";
import { readable } from "./errors.ts";
import { type Delay, RECONNECT_DELAYS_MS } from "./projects-store.ts";

export interface AutomationsView {
  sessionId: string;
  enabled: boolean;
  reconnecting: boolean;
  /** Только при потере транспорта можно оставить локальный черновик этой области на экране. */
  connectionLost: boolean;
  snapshot: AutomationSnapshot | null;
  selectedId: string | null;
  /** Меняется при переходе к другому сценарию. Первый серверный ID сохраняет локальные формы. */
  selectionRevision: number;
  details: AutomationDetails | null;
  runs: readonly AutomationRunSummary[];
  loading: boolean;
  error: string | null;
}

export interface AutomationsStoreOptions {
  client: Pick<LunaClient, "automations"> &
    Partial<Pick<LunaClient, "getSettings" | "patchSettings">>;
  sessionId: string;
  /** Хост может отключить область. Доступность подтверждает только GET снимка. */
  automationsV1?: boolean;
  initialId?: string | null;
  delay?: Delay;
}

function empty(sessionId: string): AutomationsView {
  return {
    sessionId,
    enabled: false,
    reconnecting: false,
    connectionLost: false,
    snapshot: null,
    selectedId: null,
    selectionRevision: 0,
    details: null,
    runs: [],
    loading: false,
    error: null,
  };
}

const wait: Delay = (ms, signal) =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });

function message(error: unknown): string {
  return error instanceof AutomationError ? readable(error) : "Не удалось обновить автоматизации.";
}

function unavailable(error: unknown): boolean {
  return (
    error instanceof ServerError &&
    (error.status === 401 ||
      error.status === 403 ||
      error.status === 404 ||
      error.code === "client_closed")
  );
}

function conflict(error: unknown): boolean {
  return error instanceof ServerError && (error.status === 409 || error.status === 410);
}

function transportError(error: unknown): boolean {
  if (!(error instanceof ServerError)) return false;
  // Сетевые ошибки и локальный таймаут LunaClient не имеют HTTP-статуса и кода ответа.
  if (error.status === undefined) return error.code === undefined;
  return [408, 429, 502, 503, 504].includes(error.status);
}

/** Одна область чата для всех её представлений. Без подписчиков sync работает однократно. */
export class AutomationsStore {
  private api: AutomationsClient;
  private view: AutomationsView;
  private readonly listeners = new Set<() => void>();
  private selection = new AbortController();
  private scope = new AbortController();
  private read: {
    controller: AbortController;
    done: Promise<AutomationsView | undefined>;
    selectedId: string | null;
  } | null = null;
  private watcher: AbortController | null = null;
  private pendingSeq: Seq | undefined;
  private attempt = 0;
  private disposed = false;

  constructor(private readonly options: AutomationsStoreOptions) {
    this.api = options.client.automations(options.sessionId);
    this.view = { ...empty(options.sessionId), selectedId: options.initialId ?? null };
  }

  getSnapshot = () => this.view;

  subscribe = (listener: () => void) => {
    if (this.disposed) return () => {};
    this.listeners.add(listener);
    if (this.listeners.size === 1 && !this.read) void this.sync();
    return () => {
      if (this.listeners.delete(listener) && !this.listeners.size) this.clear();
    };
  };

  private update(change: Partial<AutomationsView>) {
    this.view = { ...this.view, ...change };
    for (const fn of this.listeners) fn();
  }

  private cancelInspections() {
    this.selection.abort();
    this.selection = new AbortController();
  }

  /** Изолированные чтения и команды отладки не перезагружают снимок и не запускают второй SSE. */
  async inspect<T>(
    id: string | null,
    read: (api: AutomationsClient, signal: AbortSignal) => Promise<T>,
    external?: AbortSignal,
  ): Promise<T> {
    if (!this.view.enabled || id !== this.view.selectedId || this.disposed)
      throw new ServerError("Сценарий недоступен.");
    const signal = external
      ? AbortSignal.any([external, this.selection.signal])
      : this.selection.signal;
    if (signal.aborted) throw new ServerError("Запрос отменён.");
    try {
      const result = await read(this.api, signal);
      if (signal.aborted) throw new ServerError("Запрос отменён.");
      return result;
    } catch (error) {
      if (signal.aborted) throw new ServerError("Запрос отменён.");
      // 404 отдельного запуска бывает после очистки журнала. Проверяем доступ к самому сценарию.
      if ((error instanceof ServerError && error.status === 404) || conflict(error))
        await this.sync();
      else if (unavailable(error)) this.clear(message(error));
      throw error;
    }
  }

  async capacity(next?: AutomationCapacity) {
    const client = this.options.client;
    return this.inspect(this.view.selectedId, async () => {
      const settings = next
        ? await client.patchSettings?.({ automation_capacity: next })
        : await client.getSettings?.();
      return settings?.automation_capacity;
    });
  }

  private stopReading() {
    this.pendingSeq = undefined;
    this.watcher?.abort();
    this.watcher = null;
    this.read?.controller.abort();
    this.read = null;
    this.cancelInspections();
  }

  private clear(error: string | null = null) {
    this.stopReading();
    this.scope.abort();
    this.scope = new AbortController();
    this.attempt = 0;
    this.update({ ...empty(this.api.sessionId), error });
  }

  private disconnect(temporary: boolean, error: string | null) {
    this.stopReading();
    const { enabled, reconnecting, selectedId } = this.view;
    // Ошибка транспорта при обязательной проверке не возвращает право показывать черновик.
    const connectionLost = temporary && (enabled || this.view.connectionLost);
    if (reconnecting && this.view.connectionLost === connectionLost && this.view.error === error)
      return;
    this.update({
      ...empty(this.api.sessionId),
      reconnecting: enabled || reconnecting,
      connectionLost,
      selectedId,
      selectionRevision: this.view.selectionRevision,
      error,
    });
  }

  private resetStream() {
    const { signal } = this.scope;
    this.disconnect(false, null);
    // Подписчики могли закрыть область во время уведомления.
    if (signal.aborted) return;
    if (this.attempt === 0) {
      this.attempt++;
      void this.sync();
    } else void this.watch();
  }

  setSession(sessionId: string) {
    if (this.disposed || this.api.sessionId === sessionId) return;
    this.api = this.options.client.automations(sessionId);
    this.clear();
    if (this.listeners.size) void this.sync();
  }

  dispose() {
    this.disposed = true;
    this.listeners.clear();
    this.clear();
  }

  /** adoptCreated привязывает первый серверный ID к уже открытому локальному черновику. */
  async select(
    id: string | null,
    { adoptCreated = false }: { adoptCreated?: boolean } = {},
  ): Promise<void> {
    if (this.disposed) return;
    const { selectedId, connectionLost, reconnecting } = this.view;
    const adopting = adoptCreated && selectedId === null && id !== null;
    const same = id === selectedId || adopting;
    // POST уже подтверждён. При обрыве привязываем ID сразу, без ожидания второго GET.
    // Проверка без выбранного ID не должна позднее вернуть редактор к пустой карточке.
    const deferRead = adopting && reconnecting && this.listeners.size > 0;
    if (deferRead) this.stopReading();
    else this.cancelInspections();
    this.update({
      selectedId: id,
      selectionRevision: this.view.selectionRevision + (same ? 0 : 1),
      details: null,
      runs: [],
      connectionLost: connectionLost && same,
    });
    if (deferRead) void this.watch();
    else await this.sync();
  }

  /** after — номер полученного изменения. Курсор берём только из проверенного снимка. */
  async sync(after?: Seq): Promise<void> {
    if (
      this.disposed ||
      this.options.automationsV1 === false ||
      (after !== undefined && this.view.snapshot && after <= this.view.snapshot.seq)
    )
      return;
    // Ручной повтор заменяет таймер или зависшее открытие SSE, но делит уже начатый GET.
    if (!this.view.snapshot) {
      if (this.read?.selectedId === this.view.selectedId) {
        await this.read.done;
        return;
      }
      this.watcher?.abort();
      this.watcher = null;
    }
    this.read?.controller.abort();
    const controller = new AbortController();
    const done = this.refresh(controller.signal, after);
    this.read = { controller, done, selectedId: this.view.selectedId };
    if (!this.view.reconnecting) this.update({ loading: true });
    const next = await done;
    if (this.read?.controller !== controller) return;
    this.read = null;
    controller.abort();
    if (next && this.view.reconnecting && this.listeners.size) {
      // Пока SSE не открыт, снимок и возможность отправлять команды остаются скрыты.
      void this.watch(next);
      return;
    }
    if (next) this.update(next);
    if (this.read) return;

    // Поток продолжает читать reset и накапливает только наибольший seq за время GET.
    const seq = this.view.snapshot?.seq;
    if (seq !== undefined && this.pendingSeq !== undefined) {
      if (seq >= this.pendingSeq) this.pendingSeq = undefined;
      else if (after !== undefined && seq < after) this.disconnect(false, this.view.error);
      else {
        void this.sync(this.pendingSeq);
        return;
      }
    }
    void this.watch();
  }

  private async refresh(signal: AbortSignal, after?: Seq): Promise<AutomationsView | undefined> {
    const { selectedId } = this.view;
    const api = this.api;
    try {
      const snapshot = await api.snapshot({ signal });
      if (signal.aborted) return;
      if (this.view.snapshot && snapshot.seq < (after ?? this.view.snapshot.seq)) {
        this.update({ loading: false, error: "Снимок автоматизаций устарел. Обновите данные." });
        return;
      }
      const [details, runs] =
        selectedId === null
          ? [null, []]
          : await Promise.all([api.details(selectedId, signal), api.runs(selectedId, signal)]);
      if (signal.aborted) return;
      return {
        ...this.view,
        enabled: true,
        reconnecting: false,
        connectionLost: false,
        snapshot,
        details,
        runs,
        loading: false,
        error: null,
      };
    } catch (error) {
      if (signal.aborted) return;
      if (unavailable(error)) {
        this.clear(message(error));
        return;
      }
      const temporary = transportError(error);
      if (temporary && this.watcher && this.view.enabled) {
        // reset может уже быть в потоке при любом GET, даже без события state.
        // Даём клиенту разобрать полученные кадры до отмены подписки.
        await wait(0, signal);
        if (signal.aborted) return;
      }
      if (conflict(error) || temporary || this.view.reconnecting) {
        this.disconnect(temporary, message(error));
        void this.watch();
        return;
      }
      this.update({ loading: false, error: message(error) });
    }
  }

  /** Никакого автоповтора записи. При конфликте возвращаем ошибку уже с актуальной карточкой. */
  async command<T>(send: (api: AutomationsClient, signal: AbortSignal) => Promise<T>): Promise<T> {
    if (!this.view.enabled) throw new ServerError("Автоматизации недоступны.");
    const { signal } = this.scope;
    try {
      const result = await send(this.api, signal);
      if (signal.aborted) throw new ServerError("Запрос отменён.");
      await this.sync();
      if (signal.aborted) throw new ServerError("Запрос отменён.");
      return result;
    } catch (error) {
      if (signal.aborted) throw new ServerError("Запрос отменён.");
      if (unavailable(error)) this.clear(message(error));
      else {
        if (conflict(error)) await this.sync();
        if (!signal.aborted) this.update({ error: message(error) });
      }
      throw error;
    }
  }

  /** На область приходится либо один SSE, либо один отменяемый таймер следующего GET. */
  private async watch(pending?: AutomationsView) {
    if (!this.listeners.size || this.watcher || this.read) return;
    this.watcher = new AbortController();
    const { signal } = this.watcher;
    const cursor = (pending ?? this.view).snapshot?.seq;
    if (cursor !== undefined) return this.stream(cursor, signal, pending);
    const ms = RECONNECT_DELAYS_MS[Math.min(this.attempt, RECONNECT_DELAYS_MS.length - 1)] ?? 5000;
    this.attempt++;
    await (this.options.delay ?? wait)(ms, signal);
    if (!signal.aborted) await this.sync();
  }

  private async stream(cursor: Seq, signal: AbortSignal, pending?: AutomationsView) {
    const onOpen = () => {
      if (signal.aborted || !pending) return;
      const verified = pending;
      pending = undefined;
      this.update(verified);
    };
    let temporary = true; // EOF
    let failure = "Связь с сервером Luna прервалась.";
    try {
      for await (const event of this.api.events(cursor, signal, onOpen)) {
        if (signal.aborted) return;
        if (event.kind === "reset") return this.resetStream();
        // Успешного GET недостаточно: SSE может сразу снова закончиться без данных.
        this.attempt = 0;
        if (this.view.snapshot && event.seq <= this.view.snapshot.seq) continue;
        this.pendingSeq = Math.max(this.pendingSeq ?? 0, event.seq);
        if (!this.read) void this.sync(this.pendingSeq);
      }
    } catch (error) {
      if (signal.aborted) return;
      if (unavailable(error)) {
        this.clear(message(error));
        return;
      }
      if (conflict(error)) return this.resetStream();
      temporary = transportError(error);
      failure = message(error);
    }
    if (signal.aborted) return;
    this.disconnect(temporary, failure);
    void this.watch();
  }
}

export function useAutomations(store: AutomationsStore): AutomationsView {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}
