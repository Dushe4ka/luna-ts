/**
 * Разбор `text/event-stream` без зависимостей: только `ReadableStream` и `TextDecoder`, поэтому
 * годится и для Bun, и для браузера, и для React Native. Им пользуются провайдеры `@luna/core`
 * и клиент `@luna/client`.
 */

export interface SseMessage {
  event: string;
  data: string;
}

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
