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
  snapshot: AutomationSnapshot | null;
  selectedId: string | null;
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
  delay?: Delay;
}

function empty(sessionId: string): AutomationsView {
  return {
    sessionId,
    enabled: false,
    reconnecting: false,
    snapshot: null,
    selectedId: null,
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

/** Одна область чата для всех её представлений. Без подписчиков sync работает однократно. */
export class AutomationsStore {
  private api: AutomationsClient;
  private view: AutomationsView;
  private readonly listeners = new Set<() => void>();
  private selection = new AbortController();
  private scope = new AbortController();
  private read: { controller: AbortController; done: Promise<void> } | null = null;
  private watching = false;
  private disposed = false;

  constructor(private readonly options: AutomationsStoreOptions) {
    this.api = options.client.automations(options.sessionId);
    this.view = empty(options.sessionId);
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
      if (error instanceof ServerError && (error.status === 404 || error.status === 409))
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

  private clear(error: string | null = null) {
    this.read?.controller.abort();
    this.read = null;
    this.cancelInspections();
    this.scope.abort();
    this.scope = new AbortController();
    this.watching = false;
    this.update({ ...empty(this.api.sessionId), error });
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

  /** Историю и текущий черновик загружаем только для открытой карточки. */
  async select(id: string | null): Promise<void> {
    if (this.disposed) return;
    this.cancelInspections();
    this.update({ selectedId: id, details: null, runs: [] });
    await this.sync();
  }

  /** after — номер полученного изменения. Курсор берём только из проверенного снимка. */
  async sync(after?: Seq): Promise<void> {
    if (
      this.disposed ||
      this.options.automationsV1 === false ||
      (after !== undefined && this.view.snapshot && after <= this.view.snapshot.seq)
    )
      return;
    this.read?.controller.abort();
    const controller = new AbortController();
    const done = this.refresh(controller.signal, after);
    this.read = { controller, done };
    this.update({ loading: true });
    try {
      await done;
    } finally {
      if (this.read?.controller === controller) {
        this.read = null;
        controller.abort();
        if (this.listeners.size && !this.watching) {
          this.watching = true;
          void this.watch(this.scope.signal);
        }
      }
    }
  }

  private async refresh(signal: AbortSignal, after?: Seq) {
    const { selectedId } = this.view;
    const api = this.api;
    try {
      const snapshot = await api.snapshot({ signal });
      if (signal.aborted) return;
      if (this.view.snapshot && snapshot.seq < (after ?? this.view.snapshot.seq)) {
        throw new AutomationError("Снимок автоматизаций устарел. Обновите данные.");
      }
      const [details, runs] =
        selectedId === null
          ? [null, []]
          : await Promise.all([api.details(selectedId, signal), api.runs(selectedId, signal)]);
      if (signal.aborted) return;
      this.update({
        enabled: true,
        reconnecting: false,
        snapshot,
        details,
        runs,
        loading: false,
        error: null,
      });
    } catch (error) {
      if (signal.aborted) return;
      if (unavailable(error)) {
        this.clear(message(error));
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
        if (error instanceof ServerError && error.status === 409) await this.sync();
        if (!signal.aborted) this.update({ error: message(error) });
      }
      throw error;
    }
  }

  private async watch(signal: AbortSignal) {
    let attempt = 0;
    while (!signal.aborted) {
      let reset = false;
      let failure = "Связь с сервером Luna прервалась.";
      const cursor = this.view.snapshot?.seq;
      if (cursor !== undefined) {
        try {
          for await (const event of this.api.events(cursor, signal)) {
            if (signal.aborted) return;
            if (event.kind === "reset") {
              reset = true;
              break;
            }
            await this.sync(event.seq);
            // Команда или выбор карточки могли заменить чтение, начатое событием.
            while (this.read && !signal.aborted) await this.read.done;
            if (signal.aborted) return;
            if (!this.view.snapshot || this.view.snapshot.seq < event.seq) break;
            attempt = 0;
          }
        } catch (error) {
          if (signal.aborted) return;
          if (unavailable(error)) {
            this.clear(message(error));
            return;
          }
          reset = error instanceof ServerError && (error.status === 409 || error.status === 410);
          failure = message(error);
        }
      }
      if (signal.aborted) return;
      // EOF также означает отзыв доступа. Не показываем данные до повторной проверки.
      this.read?.controller.abort();
      this.cancelInspections();
      this.update({
        ...empty(this.api.sessionId),
        reconnecting: this.view.enabled || this.view.reconnecting,
        selectedId: this.view.selectedId,
        error: reset ? null : failure,
      });
      if (!reset || attempt > 0) {
        const ms = RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)] ?? 5000;
        await (this.options.delay ?? wait)(ms, signal);
      }
      if (signal.aborted) return;
      attempt++;
      await this.sync();
    }
  }
}

export function useAutomations(store: AutomationsStore): AutomationsView {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}
