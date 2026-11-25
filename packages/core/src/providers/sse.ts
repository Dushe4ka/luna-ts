import { ProviderError } from "../errors.ts";
import { errorFromResponse } from "./retry.ts";

export interface SseMessage {
  event: string;
  data: string;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** Разбор text/event-stream: \n, \r\n и \r; разрыв \r|\n между чанками не создаёт лишнюю пустую строку. */
export async function* parseSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseMessage> {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let buffer = "";
  let event = "";
  let data: string[] = [];
  const dispatch = (): SseMessage | null => {
    const message = data.length ? { event: event || "message", data: data.join("\n") } : null;
    event = "";
    data = [];
    return message;
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      for (;;) {
        const match = /\r\n|\n|\r/.exec(buffer);
        if (!match) break;
        if (match[0] === "\r" && match.index === buffer.length - 1 && !done) break;
        const line = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        if (line === "") {
          const message = dispatch();
          if (message) yield message;
          continue;
        }
        if (line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        let fieldValue = colon < 0 ? "" : line.slice(colon + 1);
        if (fieldValue.startsWith(" ")) fieldValue = fieldValue.slice(1);
        if (field === "data") data.push(fieldValue);
        else if (field === "event") event = fieldValue;
      }
      if (done) {
        const message = dispatch();
        if (message) yield message;
        return;
      }
    }
  } finally {
    // cancel (not just unlock) so the connection closes on [DONE], early return or a thrown error
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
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
      headers: { "Content-Type": "application/json", Accept: "text/event-stream", ...init.headers },
      body: JSON.stringify(init.body),
      signal: init.signal,
    });
  } catch (err) {
    if (init.signal.aborted) throw err;
    throw new ProviderError(`network error: ${(err as Error).message}`, "network");
  }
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
