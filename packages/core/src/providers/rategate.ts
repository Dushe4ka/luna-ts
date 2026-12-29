import { ProviderError } from "../errors.ts";
import { DEFAULT_RETRY, defaultSleep, type Sleep } from "./retry.ts";
import type { ModelEvent, ModelRequest, Provider } from "./types.ts";

export const DEFAULT_RPM = 30;
export const MIN_RPM = 1;
export const DEFAULT_BACKOFF_S = 10;
export const MAX_BACKOFF_S = 300;
export const RECOVER_AFTER_S = 600;
export const RECOVER_STEP = 0.1;

const positive = (rpm: number) => {
  if (!(rpm > 0)) throw new RangeError(`rpm must be > 0, got ${rpm}`);
  return rpm;
};

/** Ждёт `wait`, но сразу отклоняется, если `signal` отменён (слушатель снимается). */
function waitOrAbort(wait: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return wait;
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    wait.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}

/**
 * Токен-бакет на все запросы к моделям процесса. 429 ставит всех на паузу по Retry-After
 * и вдвое снижает темп; после 10 спокойных минут темп растёт на 10% цели в минуту.
 * Один экземпляр на процесс создаёт приложение и передаёт явно.
 *
 * `rpm = null` — без бакета (как Python для обычных сессий: там gate только у команды): темп
 * не ограничен, но 429 по-прежнему ставит на общую паузу по Retry-After всех, кто идёт через
 * этот gate. Субагенты (фаза 6b) своего бакета не имеют: они идут через провайдеров родителя,
 * уже обёрнутых этим gate. Фаза 7 (режим команды): запуск команды получит свой бакет
 * (`DEFAULT_RPM`), разделяющий паузы с gate процесса (например, необязательный родительский
 * gate, которому передаётся `penalize`).
 */
export class RateGate {
  /** Optional server connection quota. Undefined preserves the legacy retry path. */
  chatProvider?:
    | ((base: Provider, request: ModelRequest, pacedOnce?: boolean) => Provider | undefined)
    | undefined;

  private targetRpm: number;
  private rate: number;
  private stamp: number;
  private tokens: number;
  private blockedUntil = 0;
  private recoverFrom: number | null = null;
  private queue: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<(rpm: number) => void>();
  private readonly clock: () => number;
  private readonly sleep: Sleep;
  /** Без бакета: ждём только паузу после 429. */
  private unlimited: boolean;

  constructor(
    rpm: number | null = DEFAULT_RPM,
    deps: { clock?: () => number; sleep?: Sleep } = {},
  ) {
    this.unlimited = rpm === null;
    this.targetRpm = rpm === null ? DEFAULT_RPM : positive(rpm);
    this.rate = this.targetRpm;
    this.clock = deps.clock ?? (() => performance.now() / 1000);
    this.sleep = deps.sleep ?? defaultSleep;
    this.stamp = this.clock();
    this.tokens = this.capacity();
  }

  /** Текущий темп; `null` — без ограничения. */
  get rpm(): number | null {
    return this.unlimited ? null : this.rate;
  }

  /** Целевой темп (`null` — без ограничения); меняется только через `setTarget`. */
  get target(): number | null {
    return this.unlimited ? null : this.targetRpm;
  }

  onRate(listener: (rpm: number) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setTarget(rpm: number | null): void {
    this.unlimited = rpm === null;
    if (rpm === null) return;
    this.targetRpm = positive(rpm);
    if (this.recoverFrom === null || this.rate > this.targetRpm) this.setRate(this.targetRpm);
  }

  private capacity(): number {
    return Math.max(1, this.rate / 10);
  }

  private setRate(rpm: number): void {
    if (rpm === this.rate) return;
    this.rate = rpm;
    this.tokens = Math.min(this.tokens, this.capacity());
    for (const fn of [...this.listeners]) {
      try {
        fn(rpm);
      } catch {
        // слушатель не должен ломать запросы
      }
    }
  }

  private recover(now: number): void {
    if (this.recoverFrom === null || now < this.recoverFrom) return;
    const minutes = (now - this.recoverFrom) / 60;
    this.recoverFrom = now;
    const rate = Math.min(this.targetRpm, this.rate + this.targetRpm * RECOVER_STEP * minutes);
    if (rate >= this.targetRpm) this.recoverFrom = null;
    this.setRate(rate);
  }

  private refill(now: number): void {
    this.recover(now);
    const elapsed = Math.max(0, now - this.stamp);
    this.stamp = now;
    this.tokens = Math.min(this.capacity(), this.tokens + (elapsed * this.rate) / 60);
  }

  /** Ждёт, пока можно отправить ещё один запрос (по очереди, честно). */
  acquire(signal?: AbortSignal): Promise<void> {
    const prev = this.queue;
    const turn = waitOrAbort(prev, signal).then(() => this.take(signal));
    // следующий ждёт и предыдущих, и этот ход (даже отменённый заранее),
    // иначе отмена в очереди пустила бы запросы вне очереди
    this.queue = Promise.all([prev, turn.catch(() => {})]).then(() => {});
    return turn;
  }

  private async take(signal?: AbortSignal): Promise<void> {
    for (;;) {
      signal?.throwIfAborted();
      const now = this.clock();
      if (now < this.blockedUntil) {
        await this.sleep((this.blockedUntil - now) * 1000, signal);
        continue;
      }
      if (this.unlimited) return;
      this.refill(now);
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      await this.sleep(((1 - this.tokens) * 60 * 1000) / this.rate, signal);
    }
  }

  /**
   * 429: пауза на retryAfter (или по умолчанию, не больше 300 с) и темп вдвое ниже (без
   * бакета — только пауза).
   */
  penalize(retryAfterS: number | null = null): void {
    const now = this.clock();
    const wait = Math.min(
      retryAfterS && retryAfterS > 0 ? retryAfterS : DEFAULT_BACKOFF_S,
      MAX_BACKOFF_S,
    );
    this.blockedUntil = Math.max(this.blockedUntil, now + wait);
    if (this.unlimited) return;
    this.refill(now);
    this.recoverFrom = now + RECOVER_AFTER_S;
    this.setRate(Math.max(MIN_RPM, this.rate / 2));
  }
}

/**
 * Каждая попытка сначала берёт токен gate. Внутренний адаптер при этом по-прежнему сам
 * повторяет 5xx и сетевые ошибки (до DEFAULT_RETRY.attempts) в пределах одного токена;
 * только 429 возвращаются сюда. 429 до вывода штрафует gate и повторяется
 * (всего до `attempts` запросов); 429 после начала вывода или последний — пробрасывается.
 * Внутренний провайдер 429 не повторяет (`withRetry` с rateLimit: false), иначе
 * один токен превратился бы в несколько запросов, а gate не увидел бы штрафов.
 */
export class GatedProvider implements Provider {
  readonly name: string;
  readonly inner: Provider;

  constructor(
    inner: Provider,
    readonly gate: RateGate,
    readonly attempts = 5,
  ) {
    this.name = inner.name;
    this.inner = inner.withRetry ? inner.withRetry({ ...DEFAULT_RETRY, rateLimit: false }) : inner;
  }

  async *stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
    const metered = this.gate.chatProvider?.(this.inner, request);
    if (metered) {
      yield* metered.stream(request);
      return;
    }
    for (let attempt = 1; ; attempt++) {
      await this.gate.acquire(request.signal);
      let started = false;
      try {
        for await (const event of this.inner.stream(request)) {
          started = true;
          yield event;
        }
        return;
      } catch (err) {
        if (!(err instanceof ProviderError) || err.kind !== "rate_limit") throw err;
        this.gate.penalize(err.retryAfter);
        if (started || attempt >= this.attempts) throw err;
      }
    }
  }
}

export const gated = (provider: Provider, gate: RateGate): Provider =>
  provider instanceof GatedProvider ? provider : new GatedProvider(provider, gate);

export {
  AutomationBudgets,
  type Delay,
  type Reservation,
  type SpendRequest,
} from "../store/automation-budgets.ts";
