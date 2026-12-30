/**
 * Клиент запущенного сервера Luna (`luna serve`), протокол v1 (`docs/protocol.md`): REST + SSE
 * поверх `fetch`. Порт `luna_core/client.py`.
 *
 * Клиент не знает об окружении: только `fetch`, `ReadableStream`, `TextDecoder` и
 * `AbortSignal`, без `node:*` и без `@luna/core`, поэтому работает в Bun, браузере и
 * React Native.
 */

import {
  AgentActivity,
  AgentChat,
  AutomationRecipients,
  AutomationScope,
  AutomationScopeRequest,
  CANVAS_DOC_LIMIT,
  CANVAS_HISTORY_LIMIT,
  CanvasAction,
  CanvasDoc,
  CanvasHistory,
  CanvasId,
  CanvasList,
  CanvasVersion,
  ChannelChange,
  ChannelStatus,
  type CommandInfo,
  type CommandResultWire,
  ConversationFork,
  EventPreview,
  EventRule,
  ExtensionChange,
  ExtensionList,
  ImportReview,
  IsolatedSession,
  LeadProfile,
  Material,
  MaterialList,
  type MaterialReading,
  MessageQueue,
  OcrIds,
  OcrPages,
  OcrPreparation,
  OcrResult,
  OcrSelection,
  OcrSettings,
  OcrSource,
  OcrStatus,
  type Permissions,
  PlannerData,
  PlannerSignal,
  PluginAction,
  PluginChange,
  PluginInspect,
  PluginPage,
  PluginRefresh,
  ProbeRequest,
  ProbeResult,
  ProfileCard,
  ProfileCatalog,
  ProfileChoice,
  ProfileEdit,
  ProfilePreview,
  ProfileRecord,
  type ProfileRef,
  type ProfileSpec,
  ProjectRow,
  ProtocolError,
  ProviderCheck,
  type ProviderCheckRequest,
  ProviderModels,
  ProviderModelsRequest,
  parseCommandList,
  parseCommandResult,
  parsePermissions,
  parseProviderCheckRequest,
  parseSettings,
  parseSettingsPatch,
  pyTruthy,
  QueueAction,
  Review,
  ReviewAction,
  ReviewQuery,
  ScheduleChange,
  ScheduledTask,
  ScheduleInput,
  ScheduleSuggestion,
  ScheduleSuggestionRequest,
  ServiceRequest,
  ServiceState,
  SessionStatusRow,
  type Settings,
  type SettingsPatch,
  SkillDocument,
  SkillOperation,
  SourceResolution,
  type StreamEvent,
  Submission,
  type TurnEvent,
  type WireDecision,
} from "@luna/protocol";
import { AutomationsClient, automationError, readAutomationEvents } from "./automations.ts";
import {
  decode,
  failureName,
  field,
  httpError,
  type JsonObject,
  readEvents,
  readStreamEvents,
  ServerError,
} from "./sse.ts";

export type {
  CanvasAction,
  CanvasChange,
  CanvasDoc,
  CanvasFormat,
  CanvasVersion,
  CommandInfo,
  CommandResultWire,
  ComponentRef,
  ExtensionChange,
  ExtensionList,
  LeadProfile,
  Material,
  MaterialErrorCode,
  MaterialList,
  MessageQueue,
  Permissions,
  PortableProfile,
  ProfileBinding,
  ProfileCard,
  ProfileCatalog,
  ProfileChoice,
  ProfileEdit,
  ProfileRecord,
  ProfileRef,
  ProfileScope,
  ProfileSpec,
  ProjectRow,
  ProviderCheck,
  ProviderCheckRequest,
  ProviderEntry,
  ProviderModelsRequest,
  QueueAction,
  QueueItem,
  SessionStatusRow,
  Settings,
  SettingsPatch,
  StreamEvent,
  Submission,
} from "@luna/protocol";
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

export interface MaterialSendOptions {
  /** Ожидаемый reviewId при отправке. null требует чата без привязки к профилю. */
  expectedProfile?: string | null;
  materialIds?: readonly string[];
  materialReadings?: Readonly<Record<string, MaterialReading>>;
  clientMessageId?: string;
}

export interface SendOptions extends MaterialSendOptions {
  ocrIds?: readonly string[];
  workdir: string;
  images?: readonly WireImage[];
  /** Перечитать конфигурацию агента после хода (`reload_after`). */
  reloadAfter?: boolean;
  /** Первое сообщение со сводкой, без подстановок команд и упоминаний. */
  automationSuggestions?: boolean;
  literalSummary?: boolean;
  /** Отмена чтения: поток тихо заканчивается, ответ закрывается. Ход на сервере не отменяет. */
  signal?: AbortSignal;
}

export type SendTurnOptions = SendOptions;

/** Настройки новой сессии (`POST /sessions`). */
export interface SessionOptions {
  /** Выбор из проверенной карточки профиля. */
  profile?: ProfileChoice;
  provider?: string;
  model?: string;
  /** Старое: `true` — уровень `auto`; `access` главнее. */
  yolo?: boolean;
  /** Уровень доступа сессии (`ask` / `edits` / `auto` / `full`); нет — из конфига сервера. */
  access?: string;
  /** Человек подтвердил `full` (без этого сервер отвечает `400 confirm_full_required`). */
  confirmFull?: boolean;
}

/** Ответ `DELETE /sessions/{id}`: `files_deleted` есть только у сессий с папкой материалов. */
export interface DeleteResult {
  deleted: boolean;
  files_deleted?: boolean;
}

export interface DeleteSessionOptions {
  /** Что делать с папкой материалов личной сессии; по умолчанию сервер оставляет (`keep`). */
  files?: "keep" | "delete";
}

/** Новая личная сессия: id и папка, которую выбрал сервер. */
export interface PersonalSession {
  id: string;
  workdir: string;
}

export interface AttachOptions {
  /** Повторить события с `index` больше этого; `-1` — с начала. */
  after?: number;
  signal?: AbortSignal;
}

/** Python: `httpx.Timeout(30.0)` на обычный запрос. */
const REQUEST_TIMEOUT_MS = 30_000;

/** Проверка провайдера ходит во внешний сервер сама и держит свой запас по времени. */
const CHECK_TIMEOUT_MS = 60_000;

/** Даже если тело ошибки оборвалось, полученный HTTP-статус уже определяет доступ. */
async function errorText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

interface Call {
  signal: AbortSignal;
  timedOut(): boolean;
  done(): void;
}

type RequestSpec = {
  query?: Record<string, string>;
  mapError?: (error: ServerError, text: string) => ServerError;
  onResponse?: (status: number, headers: Headers) => void;
} & ({ file: Blob } | { body?: JsonObject });

function materialFields(options: MaterialSendOptions): JsonObject {
  return {
    ...(options.materialIds === undefined ? {} : { material_ids: [...options.materialIds] }),
    ...(options.materialReadings === undefined
      ? {}
      : {
          material_readings: Object.fromEntries(
            Object.entries(options.materialReadings).map(([id, reading]) => [id, { ...reading }]),
          ),
        }),
    ...(options.clientMessageId === undefined
      ? {}
      : { client_message_id: options.clientMessageId }),
  };
}

/** Тело `POST /sessions`: общие поля новой сессии. */
function sessionBody(base: JsonObject, options: SessionOptions): JsonObject {
  const body = base;
  if (options.profile !== undefined) {
    body.profile = validated(ProfileChoice, options.profile, "profile choice");
  }
  if (options.provider) body.provider = options.provider;
  if (options.model) body.model = options.model;
  if (options.yolo) body.yolo = true;
  if (options.access) body.access = options.access;
  if (options.confirmFull) body.confirm_full = true;
  return body;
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

/** Ответ, проверенный zod-схемой `@luna/protocol`; кривой — `ServerError` «malformed». */
function validated<T>(
  schema: {
    safeParse(raw: unknown): { success: true; data: T } | { success: false; error: Error };
  },
  raw: unknown,
  what: string,
): T {
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  throw new ServerError(`malformed ${what} from the Luna server: ${parsed.error.message}`, {
    cause: parsed.error,
  });
}

const canvasRef = CanvasVersion.pick({ version: true }).extend({ id: CanvasId });
const canvasDelta = canvasRef.or(CanvasDoc).array().max(CANVAS_DOC_LIMIT);

/** Сегмент пути: id сессии не может уйти в соседний маршрут. */
const seg = (value: string): string => encodeURIComponent(value);

function queueSnapshot(sessionId: string, data: JsonObject): MessageQueue {
  const queue = validated(MessageQueue, data, "message queue");
  if (queue.sessionId !== sessionId || (sessionId === "_" && queue.items.length > 0))
    throw new ServerError("unexpected message queue for session");
  return queue;
}

function profilesPath(id: string | null): string {
  return id === null ? "/settings/profiles" : `/sessions/${seg(id)}/profiles`;
}

const MIB = 1024 * 1024;
const previewTypes = new Set([
  "text/plain",
  "text/markdown",
  "text/csv",
  "text/tab-separated-values",
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
]);

interface PreviewRange {
  offset: number;
  length: number;
}

function previewType(item: Material, imageOnly: boolean): string {
  const { mediaType, byteSize, status, kind, errorCode, sessionId } = item;
  const image = mediaType === "image/jpeg" || mediaType === "image/png";
  // У опубликованного HTML тип берётся из имени файла. Никогда не создаём активный Blob.
  const type = kind === "result" && mediaType === "text/html" ? "text/plain" : mediaType;
  const max = image ? 5 : kind === "result" ? 100 : 25;
  // Отсутствие текстового слоя PDF и предел индексатора не мешают просмотру оригинала.
  const originalOnly =
    kind === "input" &&
    status === "failed" &&
    ((type === "application/pdf" && errorCode === "no_text") ||
      (type.startsWith("text/") && errorCode === "limit"));
  if (
    sessionId === "." ||
    sessionId === ".." ||
    (status !== "ready" && !originalOnly) ||
    (!image && (imageOnly || !previewTypes.has(type))) ||
    byteSize <= 0 ||
    byteSize > max * MIB
  )
    throw new ServerError("unsupported material preview");
  return type;
}

/** Контролируем фактическую длину при чтении, даже если сервер объявил меньший размер. */
async function previewBytes(response: Response, limit: number, signal: AbortSignal) {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const bytes = new Uint8Array(limit);
    let offset = 0;
    for (;;) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) return bytes.subarray(0, offset);
      if (chunk.value.length > limit - offset) throw new ServerError("oversized material response");
      bytes.set(chunk.value, offset);
      offset += chunk.value.length;
    }
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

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

  /** Открыть самостоятельную область без создания чата или загрузки агента. */
  async automationScope(
    input: AutomationScopeRequest,
    signal?: AbortSignal,
  ): Promise<AutomationScope> {
    const body = AutomationScopeRequest.parse(input);
    const data = await this.json(
      "POST",
      "/automation-scopes",
      { body },
      REQUEST_TIMEOUT_MS,
      signal,
    );
    const scope = validated(AutomationScope, data, "automation scope");
    if (scope.kind !== body.kind) throw new ServerError("malformed automation scope");
    return scope;
  }

  async automationRecipients(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<AutomationRecipients> {
    const path = `/sessions/${seg(sessionId)}/automations/recipients`;
    const data = await this.json("GET", path, {}, REQUEST_TIMEOUT_MS, signal);
    return validated(AutomationRecipients, data, "automation recipients");
  }

  /** Изолированные команды и поток самостоятельной области или прежнего чата. */
  automations(sessionId: string): AutomationsClient {
    return new AutomationsClient(sessionId, {
      request: async (method, path, { array, ...spec }, signal) => {
        const request = { ...spec, mapError: automationError };
        if (!array) return this.json(method, path, request, REQUEST_TIMEOUT_MS, signal);
        // Сравнение блоков возвращает массив полей на верхнем уровне.
        const { text } = await this.requestText(method, path, request, REQUEST_TIMEOUT_MS, signal);
        return { items: JSON.parse(text) };
      },
      stream: (path, after, signal, onOpen) =>
        this.openStream(
          "GET",
          path,
          { query: { after: String(after) }, ...(onOpen ? { onResponse: onOpen } : {}) },
          signal,
          readAutomationEvents,
        ),
    });
  }

  /** Сессии проекта, новые первыми. */
  async previewRoot(sessionId: string, signal?: AbortSignal): Promise<string> {
    const data = await this.json(
      "GET",
      `/sessions/${seg(sessionId)}/preview-root`,
      {},
      REQUEST_TIMEOUT_MS,
      signal,
    );
    const root = field(data, "workdir");
    if (typeof root !== "string" || !root) throw new ServerError("invalid project directory");
    return root;
  }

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
    const body = sessionBody({ workdir }, options);
    return field(await this.json("POST", "/sessions", { body }), "id") as string;
  }

  async createIsolatedSession(
    workdir: string,
    options: SessionOptions = {},
  ): Promise<IsolatedSession> {
    const body = sessionBody({ workdir, isolated: true }, options);
    return validated(
      IsolatedSession,
      await this.json("POST", "/sessions", { body }, 120_000),
      "isolated session",
    );
  }

  /** known — сохранённые документы этой сессии, без локальных правок. */
  async canvases(
    sessionId: string,
    known?: readonly CanvasDoc[],
    signal?: AbortSignal,
  ): Promise<CanvasDoc[]> {
    const path = `/sessions/${seg(sessionId)}/canvases`;
    if (!known?.length) {
      const data = await this.json("GET", path, {}, REQUEST_TIMEOUT_MS, signal);
      return validated(CanvasList, data, "canvas list").canvases;
    }

    if (known.length > CANVAS_DOC_LIMIT) throw new ServerError("too many known canvases");
    const cache = new Map(known.map((doc) => [doc.id, doc]));
    if (cache.size !== known.length) throw new ServerError("duplicate known canvas");
    const refs = known.map(({ id, version }) =>
      validated(canvasRef, { id, version }, "canvas ref"),
    );
    const spec = { query: { known: JSON.stringify(refs) } };
    const data = await this.json("GET", path, spec, REQUEST_TIMEOUT_MS, signal);
    const rows = validated(canvasDelta, field(data, "canvases"), "canvas list");
    // Порядок и состав задаёт сервер. Старый сервер может вернуть все тексты.
    const seen = new Set<string>();
    return rows.map((row) => {
      if (seen.has(row.id)) throw new ServerError("duplicate canvas in response");
      seen.add(row.id);
      const cached = cache.get(row.id);
      if (cached?.version === row.version) return cached;
      if ("content" in row) return row;
      throw new ServerError("unknown canvas version in response");
    });
  }

  async canvasAction(sessionId: string, action: CanvasAction): Promise<CanvasDoc> {
    const body = validated(CanvasAction, action, "canvas action");
    const data = await this.json("POST", `/sessions/${seg(sessionId)}/canvases`, { body });
    return validated(CanvasDoc, data, "canvas");
  }

  /** Список без текстов, начиная с последней сохранённой версии. */
  async canvasVersions(
    sessionId: string,
    id: string,
    signal?: AbortSignal,
  ): Promise<Omit<CanvasVersion, "content">[]> {
    const canvasId = validated(CanvasId, id, "canvas id");
    const path = `/sessions/${seg(sessionId)}/canvases/${seg(canvasId)}/versions`;
    const data = await this.json("GET", path, {}, REQUEST_TIMEOUT_MS, signal);
    const schema = CanvasVersion.omit({ content: true }).array().min(1).max(CANVAS_HISTORY_LIMIT);
    const versions = validated(schema, field(data, "versions"), "canvas versions");
    let previous = Infinity;
    for (const row of versions) {
      if (row.version >= previous || Number.isNaN(new Date(row.createdAt).getTime())) {
        throw new ServerError("malformed canvas versions");
      }
      previous = row.version;
    }
    return versions;
  }

  async canvasVersion(
    sessionId: string,
    id: string,
    version: number,
    signal?: AbortSignal,
  ): Promise<CanvasVersion> {
    const canvasId = validated(CanvasId, id, "canvas id");
    const number = validated(CanvasVersion.shape.version, version, "canvas version");
    const path = `/sessions/${seg(sessionId)}/canvases/${seg(canvasId)}/versions/${number}`;
    const data = await this.json("GET", path, {}, REQUEST_TIMEOUT_MS, signal);
    const result = validated(CanvasVersion, data, "canvas version");
    if (result.version !== number) throw new ServerError("unexpected canvas version");
    return result;
  }

  async canvasHistory(sessionId: string, id: string): Promise<CanvasVersion[]> {
    const canvasId = validated(CanvasId, id, "canvas id");
    const data = await this.json(
      "GET",
      `/sessions/${seg(sessionId)}/canvases/${seg(canvasId)}/history`,
    );
    return validated(CanvasHistory, data, "canvas history").versions;
  }

  async review(sessionId: string, query?: ReviewQuery): Promise<Review> {
    const spec: RequestSpec = {};
    if (query !== undefined) {
      const input = validated(ReviewQuery, query, "review query");
      spec.query = { view: input.view };
      if (input.view === "history") spec.query.offset = String(input.offset ?? 0);
      if (input.view === "commit") spec.query.oid = input.oid;
    }
    return validated(
      Review,
      await this.json("GET", `/sessions/${seg(sessionId)}/review`, spec, 60_000),
      "review",
    );
  }

  async reviewAction(sessionId: string, input: ReviewAction): Promise<Review> {
    const body = validated(ReviewAction, input, "review action");
    return validated(
      Review,
      await this.json("POST", `/sessions/${seg(sessionId)}/review`, { body }, 180_000),
      "review",
    );
  }

  /** Сервер выбирает папку. expectedPersonalDir фиксирует показанный клиентом канонический путь. */
  async createPersonalSession(
    options: SessionOptions & { expectedPersonalDir?: string } = {},
  ): Promise<PersonalSession> {
    const body = sessionBody({ personal: true }, options);
    if (options.expectedPersonalDir !== undefined)
      body.expected_personal_dir = options.expectedPersonalDir;
    const data = await this.json("POST", "/sessions", { body });
    const id = field(data, "id");
    const workdir = field(data, "workdir");
    if (typeof id !== "string" || typeof workdir !== "string") {
      throw new ServerError("malformed answer from the Luna server: personal session");
    }
    return { id, workdir };
  }

  async forkConversation(
    id: string,
    workdir: string,
    turnId: string,
    mode: "edit" | "branch",
  ): Promise<ConversationFork> {
    return validated(
      ConversationFork,
      await this.json("POST", `/sessions/${seg(id)}/fork`, { body: { workdir, turnId, mode } }),
      "conversation fork",
    );
  }

  async trashBranch(id: string, restore: boolean): Promise<void> {
    await this.json("POST", `/sessions/${seg(id)}/branch-trash`, { body: { restore } });
  }

  /** Изменить название чата, сохранив историю и время последнего хода. */
  async renameSession(id: string, title: string): Promise<void> {
    await this.json("PATCH", `/sessions/${seg(id)}`, { body: { title } });
  }

  /** Удалить сессию; `files: "delete"` убирает и папку материалов личной сессии. */
  async deleteSession(
    sessionId: string,
    options: DeleteSessionOptions = {},
  ): Promise<DeleteResult> {
    const spec: RequestSpec = options.files ? { query: { files: options.files } } : {};
    const data = await this.json("DELETE", `/sessions/${seg(sessionId)}`, spec);
    const result: DeleteResult = { deleted: pyTruthy(field(data, "deleted")) };
    if (typeof data.files_deleted === "boolean") result.files_deleted = data.files_deleted;
    return result;
  }

  /** Проекты (папки) со счётчиками задач; «Личное» — `kind: "personal"`. */
  async listProjects(): Promise<ProjectRow[]> {
    const data = await this.json("GET", "/projects");
    const rows = field(data, "projects");
    if (!Array.isArray(rows))
      throw new ServerError("malformed answer from the Luna server: projects");
    return rows.map((row) => validated(ProjectRow, row, "project"));
  }

  /** Добавить папку в проекты и сразу доверять ей (человек выбрал её сам). */
  async addProject(workdir: string): Promise<ProjectRow> {
    const body = { workdir, trust: true };
    return validated(ProjectRow, await this.json("POST", "/projects", { body }), "project");
  }

  /** Убрать папку из проектов; файлы на диске не трогаются. */
  async removeProject(workdir: string): Promise<void> {
    await this.json("DELETE", "/projects", { query: { workdir } });
  }

  /** Сессии всех проектов со статусами (`GET /sessions?all=1`). */
  async listAllSessions(): Promise<SessionStatusRow[]> {
    const data = await this.json("GET", "/sessions", { query: { all: "1" } });
    const rows = field(data, "sessions");
    if (!Array.isArray(rows))
      throw new ServerError("malformed answer from the Luna server: sessions");
    return rows.map((row) => validated(SessionStatusRow, row, "session"));
  }

  /** Отметить итог сессии просмотренным (статус `done`/`error` → `idle`). */
  async markSeen(sessionId: string): Promise<void> {
    await this.json("POST", `/sessions/${seg(sessionId)}/seen`);
  }

  /**
   * Поток статусов `GET /stream`: первым идёт `snapshot`, дальше изменения. Заканчивается тихо
   * по `signal` или `close()`; обрыв связи — `ServerError` (переподключается вызывающий).
   */
  stream(signal?: AbortSignal): AsyncGenerator<StreamEvent> {
    return this.openStream("GET", "/stream", {}, signal, readStreamEvents);
  }

  /** Настройки сервера (`GET /settings`). */
  async getSettings(): Promise<Settings> {
    const data = await this.json("GET", "/settings");
    return checked(() => parseSettings(data), "settings");
  }

  /** Изменить настройки (`PATCH /settings`); возвращает настройки после изменения. */
  async patchSettings(patch: SettingsPatch): Promise<Settings> {
    // схема строгая: опечатка в поле — ошибка до отправки, а не молчаливая потеря
    const body = parseSettingsPatch(patch) as JsonObject;
    const data = await this.json("PATCH", "/settings", { body });
    return checked(() => parseSettings(data), "settings");
  }

  /** Правила доступа пользователя «разрешено / спрашивать / запрещено» (`GET /permissions`). */
  async getPermissions(): Promise<Permissions> {
    const data = await this.json("GET", "/permissions");
    return checked(() => parsePermissions(data), "permissions");
  }

  /** Заменить правила доступа целиком (`PUT /permissions`); возвращает записанные правила. */
  async putPermissions(rules: Permissions): Promise<Permissions> {
    const body = parsePermissions(rules) as unknown as JsonObject;
    const data = await this.json("PUT", "/permissions", { body });
    return checked(() => parsePermissions(data), "permissions");
  }

  /** Получить модели без генерации и сохранения ключа. */
  async providerModels(
    request: ProviderModelsRequest,
    signal?: AbortSignal,
  ): Promise<string[] | null> {
    const parsed = ProviderModelsRequest.safeParse(request);
    if (!parsed.success) throw new ProtocolError("invalid provider models request");
    const body = parsed.data as JsonObject;
    const data = await this.json("POST", "/providers/models", { body }, CHECK_TIMEOUT_MS, signal);
    return validated(ProviderModels, data, "provider models").models;
  }

  /**
   * Проверить свой сервер модели (`POST /providers/check`). Ключ идёт только в теле запроса,
   * не в адресе.
   */
  async checkProvider(request: ProviderCheckRequest): Promise<ProviderCheck> {
    const body = parseProviderCheckRequest(request) as JsonObject;
    const data = await this.json("POST", "/providers/check", { body }, CHECK_TIMEOUT_MS);
    return validated(ProviderCheck, data, "provider check");
  }

  /** Записи транскрипта, старые первыми. */
  async history(sessionId: string, workdir: string, turnIds = false): Promise<JsonObject[]> {
    const path = `/sessions/${seg(sessionId)}/messages`;
    return field(
      await this.json("GET", path, { query: { workdir, ...(turnIds ? { turnIds: "1" } : {}) } }),
      "messages",
    ) as JsonObject[];
  }

  /** Очередь чата. Идентификатор «_» позволяет прочитать общий режим без открытой сессии. */
  async messageQueue(sessionId: string): Promise<MessageQueue> {
    const data = await this.json("GET", `/sessions/${seg(sessionId)}/queue`);
    return queueSnapshot(sessionId, data);
  }

  async queueAction(sessionId: string, action: QueueAction): Promise<MessageQueue> {
    const body = validated(QueueAction, action, "queue action");
    if (sessionId === "_" && body.action !== "mode")
      throw new ServerError("only the queue mode can be changed without a session");
    const data = await this.json("POST", `/sessions/${seg(sessionId)}/queue`, { body });
    return queueSnapshot(sessionId, data);
  }

  /** Вызывается один раз при закрытии окна, без загрузки самих задач. */
  async hasActiveSchedules(): Promise<boolean> {
    const { count } = await this.json("GET", "/planner/count", { query: { active: "1" } }, 1500);
    if (typeof count !== "number") throw new ServerError("malformed schedule count");
    return count > 0;
  }

  async wakePlanner(): Promise<void> {
    await this.json("POST", "/planner/wake", {}, 5000);
  }

  async scheduleCount(): Promise<number> {
    return (await this.plannerSummary()).count;
  }

  /** Один запрос боковой панели. Старый сервер возвращает только счётчик. */
  async plannerSummary(): Promise<{ count: number; automationsV1: boolean }> {
    const data = await this.json("GET", "/planner/count", { query: { features: "1" } });
    if (typeof data.count !== "number") throw new ServerError("malformed schedule count");
    return { count: data.count, automationsV1: data.automationsV1 === true };
  }
  async channels(): Promise<ChannelStatus> {
    return validated(
      ChannelStatus,
      await this.json("GET", "/channels", { query: { control: "1" } }),
      "channels",
    );
  }

  async channel(change: ChannelChange): Promise<ChannelStatus> {
    const body = validated(ChannelChange, change, "channel action");
    return validated(
      ChannelStatus,
      await this.json("POST", "/channels", { body, query: { control: "1" } }, 30000),
      "channels",
    );
  }

  async retryDelivery(runId: string, attempt: number): Promise<void> {
    await this.json("POST", `/planner/runs/${seg(runId)}/retry`, { body: { attempt } }, 30000);
  }

  async planner(options?: { features: boolean }): Promise<PlannerData> {
    const params = options?.features ? { query: { features: "1" } } : {};
    return validated(PlannerData, await this.json("GET", "/planner", params), "planner");
  }

  async sessionSchedules(id: string): Promise<ScheduledTask[]> {
    const data = await this.json("GET", `/sessions/${seg(id)}/schedules`);
    return validated(PlannerData.shape.tasks, data.tasks, "session schedules");
  }

  /** Только по запросу пользователя. Даже при delivery=telegram/both получателя выбирают отдельно. */
  async suggestSchedule(
    id: string,
    phrase: string,
    zone: string,
    signal?: AbortSignal,
  ): Promise<ScheduleInput> {
    const input = ScheduleSuggestionRequest.safeParse({ phrase, zone });
    if (!input.success || !id.trim()) {
      const detail = "Выберите чат, укажите часовой пояс и фразу до 1000 символов.";
      throw new ServerError(detail, { code: "bad_request", detail });
    }
    try {
      const data = await this.json(
        "POST",
        `/sessions/${seg(id)}/schedules/suggest`,
        { body: input.data },
        65_000,
        signal,
      );
      const parsed = ScheduleSuggestion.safeParse(data);
      if (parsed.success && parsed.data.zone === input.data.zone && !signal?.aborted)
        return parsed.data;
    } catch (error) {
      if (
        !signal?.aborted &&
        error instanceof ServerError &&
        error.status &&
        error.status >= 400 &&
        error.code
      ) {
        const detail =
          error.detail ??
          (error.status === 401
            ? "Нет доступа к серверу Luna."
            : "Сервер Luna не смог разобрать фразу.");
        throw new ServerError(detail, { code: error.code, status: error.status, detail });
      }
    }
    // Не передаём UI тело некорректного ответа или причину отмены.
    const cancelled = signal?.aborted;
    const detail = cancelled
      ? "Разбор отменён."
      : "Не удалось получить предложение от сервера Luna.";
    throw new ServerError(detail, {
      code: cancelled ? "schedule_cancelled" : "schedule_unavailable",
      detail,
    });
  }

  async previewEvent(id: string, rule: EventRule, signal?: AbortSignal): Promise<EventPreview> {
    const body = validated(EventRule, rule, "event");
    return validated(
      EventPreview,
      await this.json(
        "POST",
        `/sessions/${seg(id)}/schedules/preview`,
        { body },
        body.condition.type === "semantic" ? 85_000 : 30_000,
        signal,
      ),
      "event preview",
    );
  }

  async emitEvent(id: string, event: PlannerSignal): Promise<number> {
    const body = validated(PlannerSignal, event, "signal");
    const { status, text } = await this.requestText("POST", `/sessions/${seg(id)}/schedules/emit`, {
      body,
    });
    if (status < 200 || status >= 300)
      throw new ServerError("missing event receipt from the Luna server");
    const data = decode(text, "event receipt", status);
    if (
      typeof data.accepted !== "number" ||
      !Number.isSafeInteger(data.accepted) ||
      data.accepted < 0
    )
      throw new ServerError("malformed event receipt from the Luna server");
    return data.accepted;
  }

  async createSchedule(id: string, input: ScheduleInput): Promise<ScheduledTask> {
    const data = await this.json("POST", `/sessions/${seg(id)}/schedules`, {
      body: validated(ScheduleInput, input, "schedule"),
    });
    return validated(ScheduledTask, data, "schedule");
  }

  async changeSchedule(
    id: string,
    revision: number,
    action: "approve" | "pause" | "resume" | "edit" | "delete" | "run",
    input?: ScheduleInput,
  ): Promise<void> {
    const body = validated(ScheduleChange, { revision, action, input }, "schedule action");
    const data = await this.json("POST", `/planner/${seg(id)}`, { body });
    if (data.ok !== true) throw new ServerError("malformed schedule change from the Luna server");
  }

  async agentActivity(sessionId: string): Promise<AgentActivity> {
    const path = `/sessions/${seg(sessionId)}/agents`;
    return validated(AgentActivity, await this.json("GET", path), "agent activity");
  }

  async agentChat(sessionId: string, runId: string): Promise<AgentChat> {
    const path = `/sessions/${seg(sessionId)}/agents/${seg(runId)}/chat`;
    return validated(AgentChat, await this.json("GET", path), "agent chat");
  }

  async sendAgentMessage(sessionId: string, runId: string, text: string): Promise<AgentChat> {
    const path = `/sessions/${seg(sessionId)}/agents/${seg(runId)}/chat`;
    return validated(AgentChat, await this.json("POST", path, { body: { text } }), "agent chat");
  }

  async stopAgent(sessionId: string, runId: string): Promise<AgentActivity> {
    const path = `/sessions/${seg(sessionId)}/agents/${seg(runId)}/stop`;
    return validated(AgentActivity, await this.json("POST", path, { body: {} }), "agent activity");
  }

  /** Без сессии доступны встроенные и личные профили. */
  async profiles(id: string | null): Promise<ProfileCatalog> {
    return validated(ProfileCatalog, await this.json("GET", profilesPath(id)), "profile catalog");
  }

  async previewProfile(
    id: string | null,
    spec: ProfileSpec,
    previous?: ProfileRef & { revision: string },
  ): Promise<ProfileCard> {
    const body = validated(
      ProfilePreview,
      { spec, ...(previous ? { previous } : {}) },
      "profile spec",
    );
    const data = await this.json("POST", `${profilesPath(id)}/preview`, { body });
    return validated(ProfileCard, data, "profile card");
  }

  async saveProfile(id: string | null, edit: ProfileEdit): Promise<ProfileRecord> {
    const body = validated(ProfileEdit, edit, "profile edit");
    const data = await this.json("POST", `${profilesPath(id)}/save`, { body });
    return validated(ProfileRecord, data, "profile record");
  }

  async removeProfile(id: string | null, ref: ProfileRef, revision: string): Promise<void> {
    const body = {
      ref: validated(ProfileRecord.shape.ref, ref, "profile ref"),
      revision: validated(ProfileRecord.shape.revision, revision, "profile revision"),
    };
    const data = await this.json("POST", `${profilesPath(id)}/remove`, { body });
    if (data.ok !== true) throw new ServerError("malformed profile removal from the Luna server");
  }

  /** expected — текущий reviewId или null для чата без привязки. */
  async applyProfile(
    id: string,
    choice: ProfileChoice,
    expected: string | null,
    confirmHistory = false,
  ): Promise<ProfileCard> {
    const body = {
      choice: validated(ProfileChoice, choice, "profile choice"),
      expected:
        expected === null ? null : validated(ProfileChoice.shape.reviewId, expected, "review id"),
      confirmHistory,
    };
    const data = await this.json("POST", `${profilesPath(id)}/apply`, { body });
    return validated(ProfileCard, data, "profile card");
  }

  async listPlugins(
    id: string,
    params: { query?: string; cursor?: number; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<PluginPage> {
    const query = Object.fromEntries(
      Object.entries(params)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, String(v)]),
    );
    return validated(
      PluginPage,
      await this.json("GET", `/sessions/${seg(id)}/plugins`, { query }, REQUEST_TIMEOUT_MS, signal),
      "plugins",
    );
  }
  async inspectPlugin(
    id: string,
    input: PluginInspect,
    signal?: AbortSignal,
  ): Promise<ImportReview> {
    const body = validated(PluginInspect, input, "inspectPlugin");
    return validated(
      ImportReview,
      await this.json("POST", `/sessions/${seg(id)}/plugins/inspect`, { body }, 120000, signal),
      "inspectPlugin",
    );
  }
  async applyPlugin(id: string, input: PluginAction, signal?: AbortSignal): Promise<PluginChange> {
    const body = validated(PluginAction, input, "applyPlugin");
    return validated(
      PluginChange,
      await this.json("POST", `/sessions/${seg(id)}/plugins/apply`, { body }, 120000, signal),
      "applyPlugin",
    );
  }
  async previewPluginChange(
    id: string,
    input: PluginAction,
    signal?: AbortSignal,
  ): Promise<PluginChange> {
    const body = validated(PluginAction, input, "previewPluginChange");
    return validated(
      PluginChange,
      await this.json(
        "POST",
        `/sessions/${seg(id)}/plugins/preview-change`,
        { body },
        120000,
        signal,
      ),
      "previewPluginChange",
    );
  }
  async refreshPluginSource(
    id: string,
    input: PluginRefresh,
    signal?: AbortSignal,
  ): Promise<PluginChange> {
    const body = validated(PluginRefresh, input, "refreshPluginSource");
    return validated(
      PluginChange,
      await this.json("POST", `/sessions/${seg(id)}/plugins/refresh`, { body }, 120000, signal),
      "refreshPluginSource",
    );
  }
  async probeMcp(id: string, input: ProbeRequest, signal?: AbortSignal): Promise<ProbeResult> {
    const body = validated(ProbeRequest, input, "probeMcp");
    return validated(
      ProbeResult,
      await this.json("POST", `/sessions/${seg(id)}/extensions/probe`, { body }, 120000, signal),
      "probeMcp",
    );
  }
  async extensions(sessionId: string): Promise<ExtensionList> {
    const path = `/sessions/${seg(sessionId)}/extensions`;
    return validated(ExtensionList, await this.json("GET", path), "extensions");
  }

  async serviceSettings(
    sessionId: string,
    operation: ServiceRequest,
    signal?: AbortSignal,
  ): Promise<ServiceState> {
    const path = `/sessions/${seg(sessionId)}/extensions/service`;
    const body = validated(ServiceRequest, operation, "service request");
    return validated(
      ServiceState,
      await this.json("POST", path, { body }, 60000, signal),
      "service settings",
    );
  }

  async skillDocument(sessionId: string, operation: SkillOperation): Promise<SkillDocument> {
    const path = `/sessions/${seg(sessionId)}/extensions/skill`;
    const body = validated(SkillOperation, operation, "skill request");
    return validated(SkillDocument, await this.json("POST", path, { body }), "skill document");
  }

  async changeExtension(sessionId: string, change: ExtensionChange): Promise<ExtensionList> {
    const path = `/sessions/${seg(sessionId)}/extensions`;
    const body = validated(ExtensionChange, change, "extension change");
    return validated(ExtensionList, await this.json("POST", path, { body }, 120_000), "extensions");
  }

  async ocrStatus(): Promise<OcrStatus> {
    return validated(OcrStatus, await this.json("GET", "/ocr"), "OCR status");
  }

  async installOcrPack(pack: Blob): Promise<OcrStatus> {
    const data = await this.json("POST", "/ocr/pack", { file: pack }, 120_000);
    return validated(OcrStatus, data, "OCR status");
  }

  async removeOcrPack(): Promise<OcrStatus> {
    return validated(OcrStatus, await this.json("DELETE", "/ocr/pack"), "OCR status");
  }

  async configureOcr(settings: OcrSettings): Promise<OcrStatus> {
    const body = validated(OcrSettings, settings, "OCR settings");
    return validated(OcrStatus, await this.json("POST", "/ocr/settings", { body }), "OCR status");
  }

  async ocrPages(sessionId: string, source: OcrSource): Promise<OcrResult[]> {
    const body = validated(OcrSource, source, "OCR source");
    const path = `/sessions/${seg(sessionId)}/ocr/pages`;
    return validated(OcrPages, await this.json("POST", path, { body }), "OCR pages").pages;
  }

  async clearOcr(sessionId: string, source: OcrSource): Promise<void> {
    const body = validated(OcrSource, source, "OCR source");
    await this.requestText("POST", `/sessions/${seg(sessionId)}/ocr/clear`, { body });
  }

  /** Отправляем только PNG. Билет связан с проверенным источником и действует один раз. */
  async recognizeOcrPage(
    sessionId: string,
    source: OcrSource,
    page: number,
    png: Blob,
    signal?: AbortSignal,
  ): Promise<OcrResult> {
    if (!png.size || png.size > 16 * 1024 * 1024)
      throw new ServerError("Недопустимый размер страницы OCR.");
    signal?.throwIfAborted();
    const hash = await crypto.subtle.digest("SHA-256", await png.arrayBuffer());
    const rasterHash = Array.from(new Uint8Array(hash), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
    const body = validated(OcrSelection, { ...source, page, rasterHash }, "OCR selection");
    const base = `/sessions/${seg(sessionId)}/ocr`;
    const data = await this.json("POST", `${base}/prepare`, { body }, 60_000, signal);
    const ready = validated(OcrPreparation, data, "OCR preparation");
    if ("result" in ready) return ready.result;
    const path = `${base}/page/${ready.ticket}`;
    const result = await this.json("POST", path, { file: png }, 120_000, signal);
    return validated(OcrResult, result, "OCR result");
  }

  /** Разрешить сохранённую ссылку по ID без пути или адреса фрагмента от клиента. */
  async resolveSource(sessionId: string, sourceId: string): Promise<SourceResolution> {
    const path = `/sessions/${seg(sessionId)}/sources/${seg(sourceId)}`;
    return validated(SourceResolution, await this.json("GET", path), "source resolution");
  }

  /** Повторная проверка прав Desktop без загрузки содержимого документа. */
  async projectSourceSession(sessionId: string, key: string) {
    const data = await this.json("GET", `/sessions/${seg(sessionId)}/source-previews/${seg(key)}`);
    const { workdir, materials } = data;
    if (typeof workdir !== "string") return;
    if (materials === null) return { workdir };
    if (typeof materials === "string") return { workdir, materials };
  }

  /** Черновики, отправленные входы и опубликованные результаты. */
  async listMaterials(sessionId: string): Promise<MaterialList> {
    const path = `/sessions/${seg(sessionId)}/materials`;
    return validated(MaterialList, await this.json("GET", path), "material list");
  }

  /** Передать оригинальные байты файла. При повторе загрузки после обрыва сохраните requestId. */
  async uploadMaterial(
    sessionId: string,
    file: File,
    requestId: string,
    signal?: AbortSignal,
  ): Promise<Material> {
    const path = `/sessions/${seg(sessionId)}/materials`;
    const spec = { query: { name: file.name, requestId }, file };
    const data = await this.json("POST", path, spec, REQUEST_TIMEOUT_MS, signal);
    return validated(Material, data, "material");
  }

  async getMaterial(sessionId: string, id: string): Promise<Material> {
    const path = `/sessions/${seg(sessionId)}/materials/${seg(id)}`;
    return validated(Material, await this.json("GET", path), "material");
  }

  /** Только растровые вложения. Сервер возвращает оригинал как octet-stream. */
  async materialImage(material: Material, signal?: AbortSignal): Promise<Blob> {
    return this.readMaterial(material, signal, true);
  }

  /** Исходные байты вложения или результата. HTML доступен только как обычный текст. */
  async materialPreview(material: Material, signal?: AbortSignal): Promise<Blob> {
    return this.readMaterial(material, signal, false);
  }

  /** Точный интервал в байтах (не символах), до 1 МиБ за запрос. */
  async materialPreviewRange(
    material: Material,
    offset: number,
    length: number,
    signal?: AbortSignal,
  ): Promise<Blob> {
    return this.readMaterial(material, signal, false, { offset, length });
  }

  private async readMaterial(
    material: Material,
    signal: AbortSignal | undefined,
    imageOnly: boolean,
    range?: PreviewRange,
  ): Promise<Blob> {
    const item = validated(Material, material, "material");
    const type = previewType(item, imageOnly);
    const { sessionId, id, byteSize } = item;
    const { offset, length } = range ?? { offset: 0, length: byteSize };
    if (
      range &&
      (!Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isSafeInteger(length) ||
        length < 1 ||
        length > MIB ||
        offset + length > byteSize)
    ) {
      throw new ServerError("invalid material range");
    }
    const interval = `${offset}-${offset + length - 1}`;
    const call = this.open(REQUEST_TIMEOUT_MS, signal);
    try {
      const path = `/sessions/${seg(sessionId)}/materials/${seg(id)}/content`;
      call.signal.throwIfAborted();
      const response = await this.fetchImpl(this.url(path, undefined), {
        method: "GET",
        headers: { ...this.headers, ...(range ? { Range: `bytes=${interval}` } : {}) },
        signal: call.signal,
        redirect: "error",
        cache: "no-store",
      });
      if (response.status >= 400) {
        const body = await previewBytes(response, 8192, call.signal);
        throw httpError(response, new TextDecoder().decode(body));
      }
      if (
        response.redirected ||
        response.status !== (range ? 206 : 200) ||
        response.headers.get("content-type") !== "application/octet-stream" ||
        response.headers.get("content-range") !==
          (range ? `bytes ${interval}/${byteSize}` : null) ||
        response.headers.get("content-length") !== String(length)
      ) {
        await response.body?.cancel();
        throw new ServerError(
          imageOnly ? "unexpected image length" : "unexpected material response",
        );
      }
      const bytes = await previewBytes(response, length, call.signal);
      if (bytes.byteLength !== length) throw new ServerError("incomplete material");
      return new Blob([bytes], { type });
    } catch (error) {
      if (error instanceof ServerError) throw error;
      throw this.failure("cannot load material preview", error, call);
    } finally {
      call.done();
    }
  }

  async deleteDraftMaterial(sessionId: string, id: string): Promise<void> {
    await this.requestText("DELETE", `/sessions/${seg(sessionId)}/materials/${seg(id)}`, {});
  }

  /** Отменить загрузку, в том числе если ответ с ID материала потерян. */
  async cancelMaterialUpload(sessionId: string, requestId: string): Promise<void> {
    await this.requestText("DELETE", `/sessions/${seg(sessionId)}/materials`, {
      query: { requestId },
    });
  }

  async getSubmission(sessionId: string, key: string): Promise<Submission> {
    const path = `/sessions/${seg(sessionId)}/submissions/${seg(key)}`;
    return validated(Submission, await this.json("GET", path), "submission");
  }

  /** Состояние строки статуса сессии. */
  async state(
    sessionId: string,
    workdir: string,
  ): Promise<JsonObject & { lead_profile?: LeadProfile }> {
    const data = await this.json("GET", `/sessions/${seg(sessionId)}/state`, {
      query: { workdir },
    });
    if (data.lead_profile === undefined) return data;
    return { ...data, lead_profile: validated(LeadProfile, data.lead_profile, "lead profile") };
  }

  /** Запустить ход; отдаёт события провода, пока ход не закончится. */
  send(sessionId: string, text: string, options: SendOptions): AsyncGenerator<TurnEvent> {
    const body: JsonObject = {
      content: text,
      workdir: options.workdir,
      ...materialFields(options),
    };
    if (options.ocrIds?.length) body.ocr_ids = validated(OcrIds, options.ocrIds, "OCR IDs");
    if (options.images?.length) body.images = [...options.images];
    if (options.reloadAfter) body.reload_after = true;
    if (options.automationSuggestions !== undefined)
      body.automation_suggestions = options.automationSuggestions;
    if (options.literalSummary) body.literal_summary = true;
    if (options.expectedProfile !== undefined) body.expected_profile = options.expectedProfile;
    return this.openStream(
      "POST",
      `/sessions/${seg(sessionId)}/messages`,
      { body },
      options.signal,
      readEvents,
    );
  }

  /** Ответить на подтверждение; открытый поток хода продолжается. */
  async decide(sessionId: string, callId: string, decision: WireDecision): Promise<void> {
    const path = `/sessions/${seg(sessionId)}/approve`;
    await this.json("POST", path, { body: { call_id: callId, decision } });
  }

  /** Отменить идущий ход. */
  async cancel(sessionId: string, expectedRunId?: string): Promise<boolean> {
    const data = await this.json(
      "POST",
      `/sessions/${seg(sessionId)}/cancel`,
      expectedRunId === undefined ? {} : { query: { expected_run: expectedRunId } },
    );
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
  async runCommand(
    sessionId: string,
    line: string,
    workdir: string,
    expectedProfile?: string | null,
  ): Promise<CommandResultWire> {
    const path = `/sessions/${seg(sessionId)}/command`;
    const body: JsonObject = { line, workdir };
    if (expectedProfile !== undefined) body.expected_profile = expectedProfile;
    const data = await this.json("POST", path, { body }, null);
    return checked(() => parseCommandResult(data), "command result");
  }

  /**
   * Сохранить API-ключ провайдера на сервере (`POST /credentials`).
   *
   * Ключ идёт только в теле запроса, никогда строкой команды, поэтому не попадает в транскрипт
   * и историю. Возвращает `{"ok", "provider"}`.
   */
  setKey(provider: string, key: string, workdir?: string): Promise<JsonObject> {
    // без папки сервер знает только пользовательских провайдеров (десктоп без проекта)
    const body = workdir === undefined ? { provider, key } : { provider, key, workdir };
    return this.json("POST", "/credentials", { body });
  }

  /** Запустить ход в фоне, отдельно от этого клиента. */
  background(
    sessionId: string,
    text: string,
    workdir: string,
    options: MaterialSendOptions = {},
  ): Promise<JsonObject> {
    const path = `/sessions/${seg(sessionId)}/background`;
    return this.json("POST", path, {
      body: {
        content: text,
        workdir,
        ...materialFields(options),
        ...(options.expectedProfile === undefined
          ? {}
          : { expected_profile: options.expectedProfile }),
      },
    });
  }

  /** Фоновые запуски и задачи. */
  agents(): Promise<JsonObject> {
    return this.json("GET", "/agents");
  }

  /** Повторить и дальше читать события фонового запуска. */
  attach(sessionId: string, options: AttachOptions = {}): AsyncGenerator<IndexedTurnEvent> {
    const query = { after: String(options.after ?? -1) };
    const path = `/sessions/${seg(sessionId)}/events`;
    return this.openStream(
      "GET",
      path,
      { query },
      options.signal,
      readEvents as (b: ReadableStream<Uint8Array>, s: number) => AsyncGenerator<IndexedTurnEvent>,
    );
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
    signal?: AbortSignal,
  ): Promise<JsonObject> {
    const { text, status } = await this.requestText(method, path, spec, timeoutMs, signal);
    return decode(text, "answer", status);
  }

  private async requestText(
    method: string,
    path: string,
    spec: RequestSpec,
    timeoutMs: number | null = REQUEST_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<{ text: string; status: number }> {
    const call = this.open(timeoutMs, signal);
    try {
      let response: Response;
      let text: string;
      try {
        if (call.signal.aborted) throw call.signal.reason;
        response = await this.fetchImpl(this.url(path, spec.query), this.init(method, spec, call));
        text = response.status >= 400 ? await errorText(response) : await response.text();
      } catch (err) {
        throw this.failure("cannot reach the Luna server", err, call);
      }
      if (response.status >= 400) {
        const error = httpError(response, text);
        throw spec.mapError?.(error, text) ?? error;
      }
      spec.onResponse?.(response.status, response.headers);
      return { text, status: response.status };
    } finally {
      call.done();
    }
  }

  private async *openStream<T>(
    method: string,
    path: string,
    spec: RequestSpec,
    signal: AbortSignal | undefined,
    read: (body: ReadableStream<Uint8Array>, status: number) => AsyncGenerator<T>,
  ): AsyncGenerator<T> {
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
        const text = await errorText(response);
        if (quiet()) return;
        throw httpError(response, text);
      }
      if (response.body === null) return;
      try {
        // У тихой подписки сразу есть ответ, но до первого изменения могут пройти часы.
        if (response.ok && !call.signal.aborted)
          spec.onResponse?.(response.status, response.headers);
        yield* read(response.body, response.status);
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
    const init: RequestInit = { method, headers, signal: call.signal, redirect: "error" };
    if ("file" in spec) {
      headers["Content-Type"] = spec.file.type || "application/octet-stream";
      init.body = spec.file;
    } else if (spec.body !== undefined) {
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
    if (external?.aborted) abort();
    else external?.addEventListener("abort", abort, { once: true });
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
