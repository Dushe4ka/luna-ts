/**
 * Клиент запущенного сервера Luna (`luna serve`), протокол v1 (`docs/protocol.md`): REST + SSE
 * поверх `fetch`. Порт `luna_core/client.py`.
 *
 * Клиент не знает об окружении: только `fetch`, `ReadableStream`, `TextDecoder` и
 * `AbortSignal`, без `node:*` и без `@luna/core`, поэтому работает в Bun, браузере и
 * React Native.
 */

import {
  type CommandInfo,
  type CommandResultWire,
  ProtocolError,
  parseCommandList,
  parseCommandResult,
  pyTruthy,
  type TurnEvent,
  type WireDecision,
} from "@luna/protocol";
import {
  decode,
  failureName,
  field,
  httpError,
  type JsonObject,
  readEvents,
  ServerError,
} from "./sse.ts";

export type { CommandInfo, CommandResultWire } from "@luna/protocol";
export type { JsonObject } from "./sse.ts";
export { ServerError } from "./sse.ts";

/** Совместимая с `fetch` функция; подменяется в тестах и у хостов со своим транспортом. */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** Решение по подтверждению в форме провода (Python `Decision.to_dict`), из `@luna/protocol`. */
export type { WireDecision } from "@luna/protocol";

/** Картинка к сообщению: base64 без префикса `data:`. */
export interface WireImage {
  media_type: string;
  data: string;
}

/** Событие из `attach`: у событий запуска есть порядковый `index` для `attach({ after })`. */
export type IndexedTurnEvent = TurnEvent & { index?: number };

export interface LunaClientOptions {
  baseUrl: string;
  token: string;
  /** Транспорт; по умолчанию глобальный `fetch`. */
  fetch?: FetchLike;
}

export interface SendOptions {
  workdir: string;
  images?: readonly WireImage[];
  /** Перечитать конфигурацию агента после хода (`reload_after`). */
  reloadAfter?: boolean;
  /** Отмена чтения: поток тихо заканчивается, ответ закрывается. Ход на сервере не отменяет. */
  signal?: AbortSignal;
}

/** Настройки новой сессии (`POST /sessions`). */
export interface SessionOptions {
  provider?: string;
  model?: string;
  /** Старое: `true` — уровень `auto`; `access` главнее. */
  yolo?: boolean;
  /** Уровень доступа сессии (`ask` / `edits` / `auto` / `full`); нет — из конфига сервера. */
  access?: string;
  /** Человек подтвердил `full` (без этого сервер отвечает `400 confirm_full_required`). */
  confirmFull?: boolean;
}

export interface AttachOptions {
  /** Повторить события с `index` больше этого; `-1` — с начала. */
  after?: number;
  signal?: AbortSignal;
}

/** Python: `httpx.Timeout(30.0)` на обычный запрос. */
const REQUEST_TIMEOUT_MS = 30_000;

interface Call {
  signal: AbortSignal;
  timedOut(): boolean;
  done(): void;
}

interface RequestSpec {
  query?: Record<string, string>;
  body?: JsonObject;
}

/** Ответ, проверенный схемой: кривой — `ServerError` «malformed». */
function checked<T>(parse: () => T, what: string): T {
  try {
    return parse();
  } catch (err) {
    if (!(err instanceof ProtocolError)) throw err;
    throw new ServerError(`malformed ${what} from the Luna server: ${err.message}`, { cause: err });
  }
}

/** Сегмент пути: id сессии не может уйти в соседний маршрут. */
const seg = (value: string): string => encodeURIComponent(value);

/**
 * REST + SSE клиент HTTP API Luna (протокол v1).
 *
 * Ошибки — `ServerError` и для ответов ≥ 400 (`status`, `code` и сообщение сервера), и для
 * недоступного сервера или оборванной связи (без `status`), как в Python.
 *
 * **Прокси.** `fetch` в Bun отправляет через `HTTP_PROXY` даже запросы на `127.0.0.1`: прокси
 * увидел бы bearer-токен. Клиент окружение не трогает — хост на Bun обязан при старте дописать
 * локальные адреса в `NO_PROXY` (как `bypassProxyForLocal` в `apps/luna/src/noproxy.ts`) или
 * передать свой `fetch`, идущий мимо прокси. Браузер и React Native так не делают.
 */
export class LunaClient {
  readonly baseUrl: string;
  private readonly headers: Record<string, string>;
  private readonly fetchImpl: FetchLike;
  private readonly live = new Set<AbortController>();
  private closed = false;

  constructor(options: LunaClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.headers = { Authorization: `Bearer ${options.token}` };
    // через стрелку: голый `fetch`, вызванный как метод объекта, в браузере бросает Illegal invocation
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  /** Версия сервера и протокола. */
  health(): Promise<JsonObject> {
    return this.json("GET", "/health");
  }

  /** Сессии проекта, новые первыми. */
  async listSessions(workdir: string): Promise<JsonObject[]> {
    const data = await this.json("GET", "/sessions", { query: { workdir } });
    return field(data, "sessions") as JsonObject[];
  }

  /**
   * Создать сессию; возвращает её id. `options` закрепляют за новой сессией провайдера и
   * модель (как `/model`) и включают yolo (подтверждения не спрашиваются, запреты и
   * `ask`-правила действуют).
   */
  async createSession(workdir: string, options: SessionOptions = {}): Promise<string> {
    const body: JsonObject = { workdir };
    if (options.provider) body.provider = options.provider;
    if (options.model) body.model = options.model;
    if (options.yolo) body.yolo = true;
    if (options.access) body.access = options.access;
    if (options.confirmFull) body.confirm_full = true;
    return field(await this.json("POST", "/sessions", { body }), "id") as string;
  }

  /** Удалить сессию. */
  async deleteSession(sessionId: string): Promise<void> {
    await this.json("DELETE", `/sessions/${seg(sessionId)}`);
  }

  /** Записи транскрипта, старые первыми. */
  async history(sessionId: string, workdir: string): Promise<JsonObject[]> {
    const path = `/sessions/${seg(sessionId)}/messages`;
    return field(await this.json("GET", path, { query: { workdir } }), "messages") as JsonObject[];
  }

  /** Состояние строки статуса сессии. */
  state(sessionId: string, workdir: string): Promise<JsonObject> {
    return this.json("GET", `/sessions/${seg(sessionId)}/state`, { query: { workdir } });
  }

  /** Запустить ход; отдаёт события провода, пока ход не закончится. */
  send(sessionId: string, text: string, options: SendOptions): AsyncGenerator<TurnEvent> {
    const body: JsonObject = { content: text, workdir: options.workdir };
    if (options.images?.length) body.images = [...options.images];
    if (options.reloadAfter) body.reload_after = true;
    return this.stream("POST", `/sessions/${seg(sessionId)}/messages`, { body }, options.signal);
  }

  /** Ответить на подтверждение; открытый поток хода продолжается. */
  async decide(sessionId: string, callId: string, decision: WireDecision): Promise<void> {
    const path = `/sessions/${seg(sessionId)}/approve`;
    await this.json("POST", path, { body: { call_id: callId, decision } });
  }

  /** Отменить идущий ход. */
  async cancel(sessionId: string): Promise<boolean> {
    const data = await this.json("POST", `/sessions/${seg(sessionId)}/cancel`);
    return pyTruthy(field(data, "cancelled"));
  }

  /** Доступные slash-команды. */
  async commands(workdir: string): Promise<CommandInfo[]> {
    const data = await this.json("GET", "/commands", { query: { workdir } });
    return checked(() => parseCommandList(field(data, "commands")), "answer");
  }

  /**
   * Выполнить slash-команду (без таймаута чтения: команда может идти долго). Ответ
   * проверяется схемой `@luna/protocol`, как события хода.
   */
  async runCommand(sessionId: string, line: string, workdir: string): Promise<CommandResultWire> {
    const path = `/sessions/${seg(sessionId)}/command`;
    const data = await this.json("POST", path, { body: { line, workdir } }, null);
    return checked(() => parseCommandResult(data), "command result");
  }

  /**
   * Сохранить API-ключ провайдера на сервере (`POST /credentials`).
   *
   * Ключ идёт только в теле запроса, никогда строкой команды, поэтому не попадает в транскрипт
   * и историю. Возвращает `{"ok", "provider"}`.
   */
  setKey(provider: string, key: string, workdir: string): Promise<JsonObject> {
    return this.json("POST", "/credentials", { body: { provider, key, workdir } });
  }

  /** Запустить ход в фоне, отдельно от этого клиента. */
  background(sessionId: string, text: string, workdir: string): Promise<JsonObject> {
    const path = `/sessions/${seg(sessionId)}/background`;
    return this.json("POST", path, { body: { content: text, workdir } });
  }

  /** Фоновые запуски и задачи. */
  agents(): Promise<JsonObject> {
    return this.json("GET", "/agents");
  }

  /** Повторить и дальше читать события фонового запуска. */
  attach(sessionId: string, options: AttachOptions = {}): AsyncGenerator<IndexedTurnEvent> {
    const query = { after: String(options.after ?? -1) };
    return this.stream("GET", `/sessions/${seg(sessionId)}/events`, { query }, options.signal);
  }

  /** Закрыть клиент: открытые потоки тихо заканчиваются, новые вызовы — `ServerError`. */
  async close(): Promise<void> {
    this.closed = true;
    for (const controller of this.live) controller.abort();
    this.live.clear();
  }

  private async json(
    method: string,
    path: string,
    spec: RequestSpec = {},
    timeoutMs: number | null = REQUEST_TIMEOUT_MS,
  ): Promise<JsonObject> {
    const call = this.open(timeoutMs, undefined);
    try {
      let response: Response;
      let text: string;
      try {
        response = await this.fetchImpl(this.url(path, spec.query), this.init(method, spec, call));
        text = await response.text();
      } catch (err) {
        throw this.failure("cannot reach the Luna server", err, call);
      }
      if (response.status >= 400) throw httpError(response, text);
      return decode(text, "answer", response.status);
    } finally {
      call.done();
    }
  }

  private async *stream(
    method: string,
    path: string,
    spec: RequestSpec,
    signal: AbortSignal | undefined,
  ): AsyncGenerator<IndexedTurnEvent> {
    if (signal?.aborted) return;
    // Без таймаута: Python `_STREAM_TIMEOUT` (connect 10 с) ограничивает только
    // TCP-соединение, а `fetch` отдельного таймаута соединения не даёт. Таймаут до заголовков
    // бросил бы поток, пока сервер готовит ход (ход шёл бы дальше без клиента).
    const call = this.open(null, signal);
    // отмена потребителем или close() — тихий конец потока, а не ошибка
    const quiet = () => !call.timedOut() && (signal?.aborted === true || this.closed);
    const dropped = (err: unknown) =>
      this.failure("connection to the Luna server dropped", err, call);
    try {
      let response: Response;
      try {
        response = await this.fetchImpl(this.url(path, spec.query), this.init(method, spec, call));
      } catch (err) {
        if (quiet()) return;
        throw dropped(err);
      }
      if (response.status >= 400) {
        let text: string;
        try {
          text = await response.text();
        } catch (err) {
          if (quiet()) return;
          throw dropped(err);
        }
        throw httpError(response, text);
      }
      if (response.body === null) return;
      try {
        yield* readEvents(response.body, response.status) as AsyncGenerator<IndexedTurnEvent>;
      } catch (err) {
        if (err instanceof ServerError) throw err;
        if (quiet()) return;
        throw dropped(err);
      }
    } finally {
      call.done();
    }
  }

  private url(path: string, query: Record<string, string> | undefined): string {
    const search = query ? `?${new URLSearchParams(query).toString()}` : "";
    return `${this.baseUrl}${path}${search}`;
  }

  private init(method: string, spec: RequestSpec, call: Call): RequestInit {
    const headers: Record<string, string> = { ...this.headers };
    const init: RequestInit = { method, headers, signal: call.signal };
    if (spec.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(spec.body);
    }
    return init;
  }

  /** Один запрос: свой `AbortController`, таймаут, внешний `signal` и `close()`. */
  private open(timeoutMs: number | null, external: AbortSignal | undefined): Call {
    if (this.closed) throw new ServerError("the Luna client is closed");
    const controller = new AbortController();
    this.live.add(controller);
    let timedOut = false;
    const abort = () => controller.abort();
    external?.addEventListener("abort", abort, { once: true });
    const timer: ReturnType<typeof setTimeout> | undefined =
      timeoutMs === null
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, timeoutMs);
    return {
      signal: controller.signal,
      timedOut: () => timedOut,
      done: () => {
        if (timer !== undefined) clearTimeout(timer);
        external?.removeEventListener("abort", abort);
        this.live.delete(controller);
      },
    };
  }

  private failure(prefix: string, err: unknown, call: Call): ServerError {
    if (this.closed && !call.timedOut()) {
      return new ServerError("the Luna client is closed", { cause: err });
    }
    const name = call.timedOut() ? "TimeoutError" : failureName(err);
    return new ServerError(`${prefix}: ${name}`, { cause: err });
  }
}
