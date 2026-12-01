/**
 * Разбор `text/event-stream` без зависимостей: только `ReadableStream` и `TextDecoder`, поэтому
 * годится и для Bun, и для браузера, и для React Native. Им пользуются провайдеры `@luna/core`
 * и клиент `@luna/client`.
 */

export interface SseMessage {
  event: string;
  data: string;
}

/**
 * Разбор text/event-stream: \n, \r\n и \r; разрыв \r|\n между чанками не создаёт лишнюю пустую
 * строку. Последняя строка без перевода строки в конце потока тоже разбирается (как
 * `aiter_lines` в Python): оборванный на полуслове кадр доходит до потребителя и ломает его
 * разбор, а не выглядит чистым концом потока.
 */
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
  /** Одна строка потока; пустая строка завершает кадр и возвращает его. */
  const feed = (line: string): SseMessage | null => {
    if (line === "") return dispatch();
    if (line.startsWith(":")) return null;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let fieldValue = colon < 0 ? "" : line.slice(colon + 1);
    if (fieldValue.startsWith(" ")) fieldValue = fieldValue.slice(1);
    if (field === "data") data.push(fieldValue);
    else if (field === "event") event = fieldValue;
    return null;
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
        const message = feed(line);
        if (message) yield message;
      }
      if (done) {
        if (buffer !== "") feed(buffer);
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
