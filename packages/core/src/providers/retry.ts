import { ProviderError, type ProviderErrorKind } from "../errors.ts";
import type { ModelEvent } from "./types.ts";

export interface RetryPolicy {
  attempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** false — 429 отдаются вызывающему (общий rate gate фазы 2 должен видеть каждую попытку). */
  rateLimit: boolean;
}

export const DEFAULT_RETRY: RetryPolicy = {
  attempts: 3,
  baseDelayMs: 1000,
  maxDelayMs: 30_000,
  rateLimit: true,
};
export const MAX_RETRY_AFTER_S = 300;

export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

export const defaultSleep: Sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/** Повторяет только ошибки до первого события: потом повтор продублировал бы показанный текст. */
export async function* withRetries(
  open: () => AsyncIterable<ModelEvent>,
  policy: RetryPolicy = DEFAULT_RETRY,
  sleep: Sleep = defaultSleep,
  signal?: AbortSignal,
): AsyncGenerator<ModelEvent> {
  for (let attempt = 0; ; attempt++) {
    let started = false;
    try {
      for await (const event of open()) {
        started = true;
        yield event;
      }
      return;
    } catch (err) {
      if (!(err instanceof ProviderError) || started || !err.retryable) throw err;
      if (attempt + 1 >= policy.attempts) throw err;
      if (err.kind === "rate_limit" && !policy.rateLimit) throw err;
      const delay =
        err.retryAfter !== null && err.retryAfter > 0
          ? Math.min(err.retryAfter, MAX_RETRY_AFTER_S) * 1000
          : Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** attempt);
      await sleep(delay, signal);
    }
  }
}

const CONTEXT_MARKERS = [
  "context length",
  "context window",
  "prompt is too long",
  "too many tokens",
  "maximum context",
  "context_length_exceeded",
  "input is too long",
];

/** Только явно подписанные размеры, без догадок по цифрам из имён моделей и fallback. */
export function contextSizes(message: string): { requested: number; window: number } | null {
  const match =
    /request\s*\((\d+) tokens\)\s+exceeds [^\n]{0,64}context size\s*\((\d+) tokens\)/i.exec(
      message,
    );
  if (!match) return null;
  const requested = Number(match[1]);
  const window = Number(match[2]);
  return Number.isSafeInteger(requested) &&
    Number.isSafeInteger(window) &&
    requested > window &&
    window > 0
    ? { requested, window }
    : null;
}

/** LiteLLM иногда возвращает явное превышение окна внутри SSE или HTTP 5xx. */
export function isContextOverflow(message: string): boolean {
  return (
    /context[ _]?(?:window|length)[ _]?exceeded/i.test(message) || contextSizes(message) !== null
  );
}

function errorMessage(body: string): string {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return body.trim().slice(0, 500) || "no response body";
  }
  if (typeof data === "object" && data !== null) {
    const record = data as Record<string, unknown>;
    const err = "error" in record ? record.error : record;
    if (typeof err === "object" && err !== null) {
      const e = err as Record<string, unknown>;
      return String(e.message ?? e.msg ?? JSON.stringify(e)).slice(0, 500);
    }
    return String(err).slice(0, 500);
  }
  return String(data).slice(0, 500);
}

/** Retry-After: секунды (>= 0) или HTTP-дата; всё остальное — null. */
export function parseRetryAfter(raw: string | null, now: number = Date.now()): number | null {
  if (raw === null) return null;
  const text = raw.trim();
  if (text === "") return null;
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text);
  if (!/^[A-Za-z]{3}/.test(text)) return null;
  const at = Date.parse(text);
  if (Number.isNaN(at)) return null;
  return Math.max(0, Math.round((at - now) / 1000));
}

/** Поток закончился без финального события провайдера: обрыв соединения или прокси. */
export const truncated = () =>
  new ProviderError("stream ended before the response finished", "server");

export function errorFromResponse(status: number, body: string, headers: Headers): ProviderError {
  const message = errorMessage(body);
  const lowered = message.toLowerCase();
  const retryAfter = parseRetryAfter(headers.get("retry-after"));
  let kind: ProviderErrorKind;
  if (status === 401 || status === 403) kind = "auth";
  else if (status === 429) kind = "rate_limit";
  else if (isContextOverflow(message)) kind = "context_length";
  else if ([400, 413, 422].includes(status) && CONTEXT_MARKERS.some((m) => lowered.includes(m)))
    kind = "context_length";
  else if (status >= 400 && status < 500) kind = "bad_request";
  else if (status >= 500) kind = "server";
  else kind = "unknown";
  return new ProviderError(`HTTP ${status}: ${message}`, kind, status, retryAfter);
}

/** Поток неожиданной формы: шлёт провайдер или прокси, повтор до вывода может помочь. */
export const malformed = (detail: string) =>
  new ProviderError(`malformed stream event (${detail})`, "server");

export function readableError(err: ProviderError, providerName: string): string {
  switch (err.kind) {
    case "auth":
      return `${providerName} rejected the API key (${err.message}). Set the provider's API key env var (e.g. DEEPSEEK_API_KEY) or add [provider] api_key to credentials.toml.`;
    case "context_length":
      return `the conversation no longer fits the model's context window (${err.message}). Start a new session or shorten the request.`;
    case "rate_limit":
      return `${providerName} is rate limiting requests (${err.message}). Wait a moment and retry.`;
    case "network":
      return `network problem talking to ${providerName}: ${err.message}`;
    default:
      return `${providerName}: ${err.message}`;
  }
}

/** The caller owns every retry, including failed transports before the first event. */
export const SINGLE_ATTEMPT: RetryPolicy = { ...DEFAULT_RETRY, attempts: 1, rateLimit: false };
