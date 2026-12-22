import type { FetchLike } from "../providers/sse.ts";

/**
 * Транспорт должен вызвать fetch синхронно, до первого await.
 * Bun 1.4.2 игнорирует proxy: false при HTTP_PROXY. NO_PROXY читается
 * синхронно при вызове fetch. Восстанавливаем до первого await, даже при ошибке.
 */
export function directFetch(
  transport: FetchLike,
  url: string,
  init: RequestInit,
): Promise<Response> {
  const direct: RequestInit & { proxy: false } = { ...init, redirect: "manual", proxy: false };
  const env = process.env;
  if (
    !(
      env.HTTP_PROXY ||
      env.http_proxy ||
      env.HTTPS_PROXY ||
      env.https_proxy ||
      env.ALL_PROXY ||
      env.all_proxy
    )
  )
    return transport(url, direct);
  const upper = env.NO_PROXY;
  const lower = env.no_proxy;
  const host = new URL(url).hostname;
  try {
    env.NO_PROXY = env.no_proxy = host;
    return transport(url, direct);
  } finally {
    // delete в Bun 1.4.2 оставляет прежнее значение в нативном окружении.
    env.NO_PROXY = upper ?? "";
    env.no_proxy = lower ?? "";
  }
}
