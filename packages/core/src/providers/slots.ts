/**
 * Предел одновременных запросов к модели на процесс (спека Luna Desktop, «Одновременные
 * запросы к модели»). `RateGate` ограничивает темп, `SlotGate` — сколько потоков идёт сразу:
 * своему серверу модели на работе нельзя слать пять запросов параллельно.
 * Задача, ждущая слот, не падает: она ждёт в очереди (статус `queued` у клиента).
 */
import type { RetryPolicy } from "./retry.ts";
import type { ModelEvent, ModelRequest, Provider } from "./types.ts";

interface Waiter {
  grant: () => void;
}

export class SlotGate {
  private limit: number;
  private used = 0;
  private readonly queue: Waiter[] = [];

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

  /** Занимает слот; вернувшаяся функция его отпускает (повторный вызов безопасен). */
  acquire(signal?: AbortSignal, onWait?: () => void): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      const grant = () => {
        signal?.removeEventListener("abort", onAbort);
        this.used += 1;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          this.used -= 1;
          this.pump();
        });
      };
      const waiter: Waiter = { grant };
      const onAbort = () => {
        const i = this.queue.indexOf(waiter);
        if (i >= 0) this.queue.splice(i, 1);
        reject(signal?.reason ?? new Error("aborted"));
      };
      if (this.used < this.limit && this.queue.length === 0) {
        grant();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(waiter);
      onWait?.();
    });
  }

  private pump(): void {
    while (this.used < this.limit && this.queue.length > 0) this.queue.shift()?.grant();
  }
}

export interface LimitedHooks {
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
    let release: () => void;
    try {
      release = await this.gate.acquire(request.signal, () => {
        waited = true;
        this.hooks.onWait?.(true);
      });
    } finally {
      // onWait(false) парой к onWait(true): и при получении слота, и при отмене в очереди
      if (waited) this.hooks.onWait?.(false);
    }
    try {
      yield* this.inner.stream(request);
    } finally {
      release();
    }
  }
}

export const limited = (provider: Provider, gate: SlotGate, hooks: LimitedHooks = {}): Provider =>
  new LimitedProvider(provider, gate, hooks);
