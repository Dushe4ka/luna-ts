/**
 * Ответы сервера Luna: разбор JSON, ошибки и события SSE. Только веб-стандарты, чтобы клиент
 * работал в Bun, браузере и React Native.
 */

import {
  isKnownStreamEvent,
  ProtocolError,
  parseEvent,
  parseSse,
  parseStreamEvent,
  pyTruthy,
  type StreamEvent,
  type TurnEvent,
} from "@luna/protocol";

export type JsonObject = Record<string, unknown>;

/** Машинный код ошибки сервера (`bad_request`, `workdir_not_trusted`…), а не фраза. */
const CODE = /^[a-z][a-z0-9_]*$/;

/**
 * Сервер ответил ошибкой или недоступен (Python `luna_core.client.ServerError`).
 *
 * `status` — HTTP-статус ответа; его нет, когда до сервера не достучались или связь
 * оборвалась. `code` — машинный код из `{"error": "<code>"}` (см. `docs/protocol.md`), когда
 * сервер ответил кодом, а не фразой.
 */
export class ServerError extends Error {
  override name = "ServerError";
  readonly status?: number;
  readonly code?: string;
  /** Пояснение сервера к коду (`{"error": "invalid_setting", "detail": "..."}`). */
  readonly detail?: string;

  constructor(
    message: string,
    options: { status?: number; code?: string; detail?: string; cause?: unknown } = {},
  ) {
    super(message, "cause" in options ? { cause: options.cause } : undefined);
    if (options.status !== undefined) this.status = options.status;
    if (options.code !== undefined) this.code = options.code;
    if (options.detail !== undefined) this.detail = options.detail;
  }
}

/**
 * Python `repr(str)`: кавычки и экранирование, как в сообщениях Python-клиента. Своя копия, а
 * не `pyRepr` ядра: тот повторяет `str.isprintable()` по таблицам Unicode Python (сотни КБ),
 * а клиенту (браузер, React Native) нужно только процитировать тело неверного ответа
 * сервера; управляющие символы C0/DEL/C1 экранируются одинаково.
 */
export function pyRepr(text: string): string {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
  let out = "";
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (ch === "\\" || ch === quote) out += `\\${ch}`;
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0))
      out += `\\x${cp.toString(16).padStart(2, "0")}`;
    else out += ch;
  }
  return `${quote}${out}${quote}`;
}

/** Первые `n` символов (кодовых точек, как срез строки в Python). */
const head = (text: string, n: number): string => Array.from(text).slice(0, n).join("");

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** JSON-объект от сервера, иначе `ServerError` (Python `_decode`). */
export function decode(text: string, what: string, status: number | undefined): JsonObject {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new ServerError(`malformed ${what} from the Luna server: ${pyRepr(head(text, 200))}`, {
      ...(status === undefined ? {} : { status }),
      cause: err,
    });
  }
  if (!isObject(data)) {
    throw new ServerError(
      `malformed ${what} from the Luna server: ${pyRepr(head(text, 200))}`,
      status === undefined ? {} : { status },
    );
  }
  return data;
}

/** `data[key]`, иначе `ServerError` (Python `_field`). */
export function field(data: JsonObject, key: string): unknown {
  if (!Object.hasOwn(data, key)) {
    throw new ServerError(`malformed answer from the Luna server: no ${pyRepr(key)}`);
  }
  return data[key];
}

/** Ошибка из ответа с кодом ≥ 400 (Python `_error`): `HTTP <status>: <сообщение сервера>`. */
export function httpError(response: Response, text: string): ServerError {
  let message = text || response.statusText;
  let code: string | undefined;
  let detail: string | undefined;
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = undefined;
  }
  if (isObject(data)) {
    const error = data.error;
    if (typeof error === "string" && error) {
      message = error;
      if (CODE.test(error)) code = error;
      if (typeof data.detail === "string" && data.detail) detail = data.detail;
    } else if (pyTruthy(error)) {
      message = JSON.stringify(error);
    } else {
      message = text;
    }
  }
  return new ServerError(`HTTP ${response.status}: ${message}`, {
    status: response.status,
    ...(code === undefined ? {} : { code }),
    ...(detail === undefined ? {} : { detail }),
  });
}

/** Имя сбоя транспорта для сообщения (Python — имя класса исключения httpx). */
export function failureName(err: unknown): string {
  if (isObject(err) || err instanceof Error) {
    const { code, name } = err as { code?: unknown; name?: unknown };
    if (typeof code === "string" && code) return code;
    if (typeof name === "string" && name) return name;
  }
  return "Error";
}

/**
 * События хода из тела SSE: кадры `data: {json}` разбираются по мере прихода байтов (кадр
 * может быть разрезан между чанками), каждое событие проверяется схемой `@luna/protocol`.
 * Неизвестные события пропускаются; кривые данные — `ServerError` «malformed».
 * Ранний выход потребителя закрывает тело ответа (`parseSse` отменяет читателя).
 */
export async function* readEvents(
  body: ReadableStream<Uint8Array>,
  status: number,
): AsyncGenerator<TurnEvent> {
  for await (const message of parseSse(body)) {
    const raw = decode(message.data.trim(), "event", status);
    let event: TurnEvent | null;
    try {
      event = parseEvent(raw);
    } catch (err) {
      if (!(err instanceof ProtocolError)) throw err;
      throw new ServerError(`malformed event from the Luna server: ${err.message}`, {
        status,
        cause: err,
      });
    }
    if (event !== null) yield event;
  }
}

/** События потока `GET /stream`: тот же разбор SSE, схема — `parseStreamEvent`. */
export async function* readStreamEvents(
  body: ReadableStream<Uint8Array>,
  status: number,
): AsyncGenerator<StreamEvent> {
  for await (const message of parseSse(body)) {
    const raw = decode(message.data.trim(), "event", status);
    // будущие события протокола (аддитивного) пропускаем; кривая форма известного — ошибка
    if (!isKnownStreamEvent(raw)) continue;
    try {
      yield parseStreamEvent(raw);
    } catch (err) {
      if (!(err instanceof ProtocolError)) throw err;
      throw new ServerError(`malformed event from the Luna server: ${err.message}`, {
        status,
        cause: err,
      });
    }
  }
}
