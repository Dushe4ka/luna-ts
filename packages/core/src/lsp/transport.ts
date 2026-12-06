/**
 * Транспорт JSON-RPC для языковых серверов поверх `PipedProcess`: кадры `Content-Length`
 * (LSP base protocol). Используется только общий вход `vscode-jsonrpc` — Node-потоки
 * `vscode-jsonrpc/node` не нужны: stdout — Web `ReadableStream`, stdin — `write(string)`.
 */
import {
  AbstractMessageReader,
  AbstractMessageWriter,
  type DataCallback,
  Disposable,
  type Message,
  type MessageReader,
  type MessageWriter,
  RAL,
} from "vscode-jsonrpc";

/** Кадр больше этого — ошибка, чтение прекращается. */
export const MAX_LSP_MESSAGE_BYTES = 64 * 1024 * 1024;
/** Заголовки длиннее этого без `\r\n\r\n` — поток не похож на LSP. */
const MAX_HEADER_BYTES = 8 * 1024;
const CRLFCRLF = [0x0d, 0x0a, 0x0d, 0x0a];

let ralInstalled = false;

/**
 * Общий вход `vscode-jsonrpc` требует установленного «слоя рантайма» (таймеры, консоль,
 * кодеки по умолчанию). Ставим свой минимальный один раз; `messageBuffer` нужен только
 * штатному `ReadableStreamMessageReader`, которым мы не пользуемся.
 */
export function ensureJsonRpcRuntime(): void {
  if (ralInstalled) return;
  ralInstalled = true;
  try {
    RAL();
    return; // уже установлен (например, кто-то импортировал `vscode-jsonrpc/node`)
  } catch {
    // не установлен — ставим свой
  }
  const encoder = new TextEncoder();
  RAL.install(
    Object.freeze({
      crypto: { randomUUID: () => globalThis.crypto.randomUUID() },
      applicationJson: {
        encoder: {
          name: "application/json",
          encode: (msg: Message) => Promise.resolve(encoder.encode(JSON.stringify(msg))),
        },
        decoder: {
          name: "application/json",
          decode: (buffer: Uint8Array) =>
            Promise.resolve(JSON.parse(new TextDecoder().decode(buffer)) as Message),
        },
      },
      messageBuffer: {
        create(): never {
          throw new Error("RAL.messageBuffer is not supported: use PipedMessageReader");
        },
      },
      // `events.js` пишет сюда исключения слушателей: только stderr (stdout `luna acp` — протокол)
      console: {
        info: (...args: unknown[]) => console.error(...args),
        log: (...args: unknown[]) => console.error(...args),
        warn: (...args: unknown[]) => console.error(...args),
        error: (...args: unknown[]) => console.error(...args),
      },
      timer: {
        setTimeout(callback: (...args: unknown[]) => void, ms: number, ...args: unknown[]) {
          const handle = setTimeout(callback, ms, ...args);
          return Disposable.create(() => clearTimeout(handle));
        },
        setImmediate(callback: (...args: unknown[]) => void, ...args: unknown[]) {
          const handle = setImmediate(callback, ...args);
          return Disposable.create(() => clearImmediate(handle));
        },
        setInterval(callback: (...args: unknown[]) => void, ms: number, ...args: unknown[]) {
          const handle = setInterval(callback, ms, ...args);
          return Disposable.create(() => clearInterval(handle));
        },
      },
    }),
  );
}

/**
 * Очередь кусков stdout: куски не склеиваются при каждом чтении (это O(n²) на больших
 * кадрах) — склейка только в `take`/`peek`, ровно на запрошенную длину.
 */
class ByteQueue {
  private chunks: Uint8Array[] = [];
  /** Сколько байт первого куска уже забрано. */
  private offset = 0;
  length = 0;

  push(chunk: Uint8Array): void {
    this.chunks.push(chunk);
    this.length += chunk.length;
  }

  /** Первые `n` байт (или меньше, если столько нет) без удаления. */
  peek(n: number): Uint8Array {
    return this.copy(Math.min(n, this.length), false);
  }

  /** Забрать ровно `n` байт (`n <= length`). */
  take(n: number): Uint8Array {
    return this.copy(n, true);
  }

  private copy(n: number, consume: boolean): Uint8Array {
    const out = new Uint8Array(n);
    let filled = 0;
    let index = 0;
    let offset = this.offset;
    while (filled < n) {
      const chunk = this.chunks[index];
      if (chunk === undefined) break;
      const part = chunk.subarray(offset, offset + (n - filled));
      out.set(part, filled);
      filled += part.length;
      if (offset + part.length < chunk.length) {
        offset += part.length;
      } else {
        index++;
        offset = 0;
      }
    }
    if (consume) {
      this.chunks.splice(0, index);
      this.offset = offset;
      this.length -= filled;
    }
    return out;
  }
}

function indexOfHeaderEnd(buf: Uint8Array): number {
  for (let i = 0; i + 3 < buf.length; i++) {
    if (
      buf[i] === CRLFCRLF[0] &&
      buf[i + 1] === CRLFCRLF[1] &&
      buf[i + 2] === CRLFCRLF[2] &&
      buf[i + 3] === CRLFCRLF[3]
    ) {
      return i;
    }
  }
  return -1;
}

/**
 * Читает кадры `Content-Length` из stdout процесса. Имя заголовка — без учёта регистра,
 * тело — ровно `Content-Length` байт, декодируется UTF-8. Конец потока — `fireClose`;
 * битый заголовок или кадр больше {@link MAX_LSP_MESSAGE_BYTES} — `fireError` и закрытие
 * (рамки потеряны); битый JSON в теле — только `fireError`, чтение продолжается.
 */
export class PipedMessageReader extends AbstractMessageReader implements MessageReader {
  private started = false;
  private stopped = false;
  private reader: { cancel(): Promise<void> } | undefined;

  constructor(private readonly stdout: ReadableStream<Uint8Array>) {
    super();
  }

  listen(callback: DataCallback): Disposable {
    if (this.started) throw new Error("PipedMessageReader: listen() called twice");
    this.started = true;
    void this.pump(callback);
    return Disposable.create(() => this.stop());
  }

  override dispose(): void {
    this.stop();
    super.dispose();
  }

  private stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.reader?.cancel().catch(() => {});
  }

  private async pump(callback: DataCallback): Promise<void> {
    const reader = this.stdout.getReader();
    this.reader = reader;
    const decoder = new TextDecoder();
    const queue = new ByteQueue();
    /** Длина тела текущего кадра: заголовки уже разобраны. */
    let bodyLength: number | null = null;
    try {
      while (!this.stopped) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value.length === 0) continue;
        queue.push(value);
        for (;;) {
          if (bodyLength === null) {
            // заголовки короткие: смотрим только начало очереди, не склеивая тело
            const head = queue.peek(MAX_HEADER_BYTES + CRLFCRLF.length);
            const end = indexOfHeaderEnd(head);
            if (end === -1) {
              if (queue.length > MAX_HEADER_BYTES) {
                this.fatal(new Error("LSP message header is too long"));
                return;
              }
              break;
            }
            const length = parseContentLength(decoder.decode(head.subarray(0, end)));
            if (typeof length === "string") {
              this.fatal(new Error(length));
              return;
            }
            bodyLength = length;
            queue.take(end + CRLFCRLF.length);
          }
          if (queue.length < bodyLength) break;
          const body = queue.take(bodyLength);
          bodyLength = null;
          let message: Message;
          try {
            message = JSON.parse(decoder.decode(body)) as Message;
          } catch (err) {
            this.fireError(err);
            continue;
          }
          callback(message);
          if (this.stopped) return;
        }
      }
    } catch (err) {
      if (!this.stopped) this.fireError(err);
    } finally {
      reader.releaseLock();
    }
    this.fireClose();
  }

  /** Ошибка разметки: дальше читать нельзя. */
  private fatal(error: Error): void {
    this.fireError(error);
    this.stop();
    this.fireClose();
  }
}

/** `Content-Length` из блока заголовков или текст ошибки. */
function parseContentLength(headers: string): number | string {
  for (const line of headers.split("\r\n")) {
    const colon = line.indexOf(":");
    if (colon === -1) return `malformed LSP header: ${JSON.stringify(line)}`;
    if (line.slice(0, colon).trim().toLowerCase() !== "content-length") continue;
    const raw = line.slice(colon + 1).trim();
    if (!/^\d+$/.test(raw)) return `invalid Content-Length: ${JSON.stringify(raw)}`;
    const length = Number(raw);
    if (length > MAX_LSP_MESSAGE_BYTES) {
      return `LSP message of ${length} bytes exceeds ${MAX_LSP_MESSAGE_BYTES} bytes`;
    }
    return length;
  }
  return "LSP message without Content-Length header";
}

/**
 * Пишет кадры `Content-Length: <байты UTF-8>\r\n\r\n<json>` одним куском через `write`
 * (stdin процесса). Отказ записи — `fireError` и отклонённый промис, как у штатного писателя.
 */
export class PipedMessageWriter extends AbstractMessageWriter implements MessageWriter {
  private errorCount = 0;
  private readonly encoder = new TextEncoder();

  constructor(private readonly writeChunk: (chunk: string) => Promise<void>) {
    super();
  }

  async write(msg: Message): Promise<void> {
    const json = JSON.stringify(msg);
    const length = this.encoder.encode(json).length;
    try {
      await this.writeChunk(`Content-Length: ${length}\r\n\r\n${json}`);
      this.errorCount = 0;
    } catch (err) {
      this.errorCount++;
      this.fireError(err, msg, this.errorCount);
      throw err;
    }
  }

  end(): void {}
}
