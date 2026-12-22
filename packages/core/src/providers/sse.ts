import { parseSse, type SseMessage } from "@luna/protocol";
import { ProviderError } from "../errors.ts";
import { errorFromResponse } from "./retry.ts";

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** Не раскрываем Location и тело 3xx, не повторяем запрос с документом или ключом. */
export async function rejectRedirect(response: Response): Promise<void> {
  const { status } = response;
  if (status < 300 || status >= 400) return;
  await response.body?.cancel().catch(() => {});
  throw new ProviderError(`HTTP ${status}: redirect blocked`, "bad_request", status);
}

export async function* postSse(
  fetchFn: FetchLike,
  url: string,
  init: { headers: Record<string, string>; body: unknown; signal: AbortSignal },
): AsyncGenerator<SseMessage> {
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream", ...init.headers },
      body: JSON.stringify(init.body),
      signal: init.signal,
    });
  } catch (err) {
    if (init.signal.aborted || err instanceof ProviderError) throw err;
    throw new ProviderError(`network error: ${(err as Error).message}`, "network");
  }
  await rejectRedirect(response);
  if (response.status >= 400) {
    throw errorFromResponse(response.status, await response.text(), response.headers);
  }
  const type = response.headers.get("content-type") ?? "";
  if (type.includes("application/json")) {
    // Некоторые прокси и API отвечают 200 с JSON-ошибкой вместо потока.
    throw errorFromResponse(502, await response.text(), response.headers);
  }
  if (!response.body) throw new ProviderError("empty response body", "server");
  try {
    yield* parseSse(response.body);
  } catch (err) {
    if (init.signal.aborted || err instanceof ProviderError) throw err;
    throw new ProviderError(
      `network error: ${err instanceof Error ? err.message : String(err)}`,
      "network",
    );
  }
}
