/**
 * Предел одновременных запросов к модели на процесс (спека Luna Desktop, «Одновременные
 * запросы к модели»). `RateGate` ограничивает темп, `SlotGate` — сколько потоков идёт сразу:
 * своему серверу модели на работе нельзя слать пять запросов параллельно.
 * Задача, ждущая слот, не падает: она ждёт в очереди (статус `queued` у клиента).
 */
import type { RetryPolicy } from "./retry.ts";
import type { ModelEvent, ModelRequest, Provider } from "./types.ts";

export interface SlotScope {
  readonly project: string;
  readonly limit: number;
}

interface Waiter {
  scope: SlotScope | undefined;
  grant: () => void;
}

export class SlotGate {
  private limit: number;
  private used = 0;
  private readonly queue: Waiter[] = [];
  private readonly counts = new Map<string, number>();
  private readonly projects = new Map<
    string,
    { users: number; applied: number; limit: number | null }
  >();
  private generation = 0;

  constructor(size: number) {
    this.limit = Math.max(1, Math.floor(size));
  }

  get size(): number {
    return this.limit;
  }

  get active(): number {
    return this.used;
  }

  get waiting(): number {
    return this.queue.length;
  }

  /** Новый размер; при увеличении ждущие проходят сразу, при уменьшении идущие доживают. */
  setSize(size: number): void {
    this.limit = Math.max(1, Math.floor(size));
    this.pump();
  }

  /** Порядок задаёт начало сборки. Предел меняет только успешно собранный агент. */
  trackProject({ project, limit }: SlotScope) {
    const generation = ++this.generation;
    let state = this.projects.get(project);
    if (!state) {
      state = { users: 0, applied: 0, limit: null };
      this.projects.set(project, state);
    }
    state.users++;
    let released = false;
    return {
      commit: () => {
        if (released || generation <= state.applied) return;
        state.applied = generation;
        const previous = state.limit;
        state.limit = limit;
        if (previous === null || limit > previous) this.pump();
      },
      release: () => {
        if (released) return;
        released = true;
        if (--state.users === 0) this.projects.delete(project);
      },
    };
  }

  /** Занимает слот; вернувшаяся функция его отпускает (повторный вызов безопасен). */
  acquire(signal?: AbortSignal, onWait?: () => void, scope?: SlotScope): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      const grant = () => {
        signal?.removeEventListener("abort", onAbort);
        this.used += 1;
        if (scope) this.counts.set(scope.project, (this.counts.get(scope.project) ?? 0) + 1);
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          this.used -= 1;
          if (scope) {
            const left = (this.counts.get(scope.project) ?? 0) - 1;
            if (left > 0) this.counts.set(scope.project, left);
            else this.counts.delete(scope.project);
          }
          this.pump();
        });
      };
      const waiter: Waiter = { grant, scope };
      const cancel = (reason: unknown) => {
        signal?.removeEventListener("abort", onAbort);
        const i = this.queue.indexOf(waiter);
        if (i >= 0) this.queue.splice(i, 1);
        reject(reason);
      };
      const onAbort = () => cancel(signal?.reason ?? new Error("aborted"));
      if (this.used < this.limit && this.available(scope)) {
        grant();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(waiter);
      try {
        onWait?.();
      } catch (err) {
        cancel(err);
      }
    });
  }

  private available(scope: SlotScope | undefined): boolean {
    if (!scope) return true;
    const limit = this.projects.get(scope.project)?.limit ?? scope.limit;
    return (this.counts.get(scope.project) ?? 0) < limit;
  }

  private pump(): void {
    while (this.used < this.limit && this.queue.length > 0) {
      const i = this.queue.findIndex(({ scope }) => this.available(scope));
      if (i < 0) return;
      this.queue.splice(i, 1)[0]?.grant();
    }
  }
}

export interface LimitedHooks {
  scope?: SlotScope;
  /** `true` — запрос встал в очередь за слотом; `false` — слот получен. */
  onWait?: (waiting: boolean) => void;
}

/**
 * Слот берётся до первого запроса потока и отпускается, когда поток закончился, бросил или
 * был прерван. Родитель не держит слот, пока ждёт своего субагента: его поток к этому
 * времени уже закончен (инструменты идут после стрима).
 */
class LimitedProvider implements Provider {
  readonly name: string;

  constructor(
    readonly inner: Provider,
    private readonly gate: SlotGate,
    private readonly hooks: LimitedHooks,
  ) {
    this.name = inner.name;
    // политика ретраев — свойство внутреннего адаптера; слот остаётся на обёртке
    if (inner.withRetry) {
      const withRetry = inner.withRetry.bind(inner);
      this.withRetry = (policy: RetryPolicy) => new LimitedProvider(withRetry(policy), gate, hooks);
    }
  }

  withRetry?: (policy: RetryPolicy) => Provider;

  async *stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
    let waited = false;
    let release: (() => void) | undefined;
    const { onWait, scope } = this.hooks;
    try {
      try {
        release = await this.gate.acquire(
          request.signal,
          onWait &&
            (() => {
              waited = true;
              onWait(true);
            }),
          scope,
        );
      } finally {
        // Парой к onWait(true) и при получении места, и при отмене в очереди.
        if (waited) onWait?.(false);
      }
      request.signal.throwIfAborted();
      yield* this.inner.stream(request);
    } finally {
      release?.();
    }
  }
}

export const limited = (provider: Provider, gate: SlotGate, hooks: LimitedHooks = {}): Provider =>
  new LimitedProvider(provider, gate, hooks);
