/**
 * Поток статусов сервера для десктоп-клиента: `GET /stream` (SSE) и строки статуса сессий
 * (`GET /sessions?all=1`). Лишние поля допускаются (протокол меняется только аддитивно).
 */
import { z } from "zod";
import { ProtocolError } from "./events.ts";
import { OcrIds } from "./ocr.ts";

/** Статус задачи (сессии) в боковой панели клиента. */
export const TASK_STATUSES = ["running", "queued", "waiting", "done", "error", "idle"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** Идентификаторы версий и веток. Обычному чату отдельная запись не нужна. */
export const ChatThread = z.object({
  rootId: z.string(),
  chatId: z.string(),
  parentId: z.string().optional(),
  forkTurnId: z.string().optional(),
  editParentId: z.string().optional(),
  editTurnId: z.string().optional(),
  editIndex: z.number().int().nonnegative().optional(),
  editPending: z.boolean().optional(),
  deletedAt: z.number().optional(),
});
export type ChatThread = z.output<typeof ChatThread>;

/** Строка сессии со статусом. `error` — текст ошибки для статуса `error`. */
export const SessionStatusRow = z.looseObject({
  id: z.string(),
  workdir: z.string(),
  projectRoot: z.string().optional(),
  title: z.string(),
  status: z.enum(TASK_STATUSES),
  updated: z.number(),
  /** Меняется при обновлении очереди сообщений, даже если статус хода остался прежним. */
  queueRevision: z.int().nonnegative().optional(),
  error: z.string().optional(),
  /** Просмотренная задача осталась прерванной до следующего запуска. */
  activeRunId: z.string().optional(),
  activeChannel: z.literal("telegram").optional(),
  interrupted: z.boolean().optional(),
  thread: ChatThread.optional(),
  /** Идентификатор хода для сверки уведомлений после переподключения, включая его итог. */
  noticeRunId: z.string().optional(),
  /** Время завершения запуска по расписанию в секундах Unix. Правки чата его не меняют. */
  noticeFinishedAt: z.number().optional(),
  /** Не показывать системное уведомление об этом ходе, включая ожидание решения. */
  silent: z.boolean().optional(),
  scheduledTitle: z.string().optional(),
  reminder: z.boolean().optional(),
  access: z.string().optional(),
});
export type SessionStatusRow = z.output<typeof SessionStatusRow>;

/** Сколько задач папки в каждом статусе (без `idle`). */
export const ProjectCounts = z.looseObject({
  running: z.number(),
  queued: z.number(),
  waiting: z.number(),
  done: z.number(),
  error: z.number(),
});
export type ProjectCounts = z.output<typeof ProjectCounts>;

/** Строка проекта в `GET /projects`; «Личное» — `kind: "personal"`. */
export const ProjectRow = z.looseObject({
  workdir: z.string(),
  name: z.string(),
  kind: z.enum(["project", "personal"]),
  exists: z.boolean(),
  counts: ProjectCounts,
});
export type ProjectRow = z.output<typeof ProjectRow>;

/** Событие потока `GET /stream`; первым всегда идёт `snapshot`. */
export const StreamEvent = z.discriminatedUnion("event", [
  z.looseObject({ event: z.literal("snapshot"), sessions: z.array(SessionStatusRow) }),
  z.looseObject({ event: z.literal("session_status"), session: SessionStatusRow }),
  z.looseObject({ event: z.literal("session_removed"), id: z.string() }),
  z.looseObject({ event: z.literal("projects_changed") }),
  z.looseObject({ event: z.literal("settings_changed") }),
  z.looseObject({ event: z.literal("planner_changed"), finished: z.string().optional() }),
]);
export type StreamEvent = z.output<typeof StreamEvent>;

/** Имена известных событий `/stream`; протокол растёт аддитивно, остальные клиент пропускает. */
export const STREAM_EVENT_NAMES = [
  "snapshot",
  "session_status",
  "session_removed",
  "projects_changed",
  "settings_changed",
  "planner_changed",
] as const;

/** Известно ли имя события (`event`) в сыром объекте; форму полей не проверяет. */
export function isKnownStreamEvent(raw: unknown): boolean {
  if (typeof raw !== "object" || raw === null) return false;
  const name = (raw as { event?: unknown }).event;
  return typeof name === "string" && (STREAM_EVENT_NAMES as readonly string[]).includes(name);
}

/** Разобрать событие `/stream`; кривое — `ProtocolError`. */
export function parseStreamEvent(raw: unknown): StreamEvent {
  const parsed = StreamEvent.safeParse(raw);
  if (!parsed.success) throw new ProtocolError(`stream event: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/** Провайдер в `GET /settings`: встроенный или свой сервер; ключ не отдаётся — только `has_key`. */
export const ProviderEntry = z.looseObject({
  name: z.string(),
  kind: z.enum(["preset", "custom"]),
  base_url: z.string().optional(),
  default_model: z.string().optional(),
  vision: z.boolean().optional(),
  has_key: z.boolean(),
});
export type ProviderEntry = z.output<typeof ProviderEntry>;

/** Ответ `GET /settings` и `PATCH /settings`: только пользовательский конфиг. */
export const AutomationCapacity = z.union([
  z.strictObject({ mode: z.enum(["eco", "balanced", "performance"]) }),
  z.strictObject({ mode: z.literal("custom"), limit: z.number().int().min(1).max(32) }),
]);
export type AutomationCapacity = z.output<typeof AutomationCapacity>;
export const Settings = z.looseObject({
  automation_capacity: AutomationCapacity.optional(),
  provider: z.string(),
  model: z.string().nullable(),
  providers: z.array(ProviderEntry),
  offline: z.boolean(),
  access: z.enum(["ask", "edits", "auto", "full"]),
  max_concurrent: z.number().nullable(),
  max_concurrent_effective: z.number(),
  max_cost: z.number().nullable(),
  personal_dir: z.string().nullable(),
  /**
   * Откуда `personal_dir`: `config` (`[personal] dir`), `env` (`LUNA_PERSONAL_DIR` сервера)
   * или `default`. Нет поля — сервер старее.
   */
  // строка, а не enum: новый источник у будущего сервера не ломает разбор настроек
  personal_dir_source: z.string().optional(),
});
export type Settings = z.output<typeof Settings>;

/** Правка своего сервера модели: добавить/изменить или удалить. */
export const CustomProviderPatch = z.union([
  z.strictObject({ name: z.string(), remove: z.literal(true) }),
  z.strictObject({
    name: z.string(),
    base_url: z.string(),
    default_model: z.string().optional(),
    vision: z.boolean().optional(),
  }),
]);
export type CustomProviderPatch = z.output<typeof CustomProviderPatch>;

/**
 * Тело `PATCH /settings`: любое подмножество полей. Строгая схема — опечатка в имени поля
 * не должна молча пропасть. `null` у `max_concurrent`/`max_cost` — вернуть значение по умолчанию.
 */
export const SettingsPatch = z.strictObject({
  automation_capacity: AutomationCapacity.optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
  offline: z.boolean().optional(),
  access: z.string().optional(),
  confirm_full: z.boolean().optional(),
  max_concurrent: z.number().nullable().optional(),
  max_cost: z.number().nullable().optional(),
  personal_dir: z.string().optional(),
  custom: CustomProviderPatch.optional(),
});
export type SettingsPatch = z.output<typeof SettingsPatch>;

/** Разобрать ответ `/settings`; кривой — `ProtocolError`. */
export function parseSettings(raw: unknown): Settings {
  const parsed = Settings.safeParse(raw);
  if (!parsed.success) throw new ProtocolError(`settings: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/** Разобрать тело `PATCH /settings`; кривое — `ProtocolError`. */
export function parseSettingsPatch(raw: unknown): SettingsPatch {
  const parsed = SettingsPatch.safeParse(raw);
  if (!parsed.success) {
    throw new ProtocolError(`settings patch: ${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

/** Только список моделей, без пробного сообщения. Адрес и имя взаимоисключающие. */
export const ProviderModelsRequest = z.union([
  z.strictObject({ provider: z.string().min(1), key: z.string().optional() }),
  z.strictObject({ base_url: z.string().min(1), key: z.string().optional() }),
]);
export type ProviderModelsRequest = z.output<typeof ProviderModelsRequest>;

/** null — список недоступен, [] — сервер вернул пустой список. */
export const ProviderModels = z.object({ models: z.array(z.string()).nullable() });

/**
 * Тело `POST /providers/check`: уже сохранённый провайдер по имени либо ещё не сохранённый
 * адрес (`base_url`, необязательные `key` и `model`). Строгая схема: опечатка не пропадёт.
 */
export const ProviderCheckRequest = z.union([
  z.strictObject({
    provider: z.string(),
    key: z.string().optional(),
    model: z.string().optional(),
  }),
  z.strictObject({
    base_url: z.string(),
    key: z.string().optional(),
    model: z.string().optional(),
  }),
]);
export type ProviderCheckRequest = z.output<typeof ProviderCheckRequest>;

/** Ответ `POST /providers/check`: итог проверки своего сервера модели (всегда код 200). */
export const ProviderCheck = z.looseObject({
  ok: z.boolean(),
  latency_ms: z.number().nullable(),
  models: z.array(z.string()),
  tools: z.enum(["yes", "no", "unknown"]),
  context: z.number().nullable(),
  error: z.string().nullable(),
});
export type ProviderCheck = z.output<typeof ProviderCheck>;

/** Разобрать тело `POST /providers/check`; кривое — `ProtocolError`. */
export function parseProviderCheckRequest(raw: unknown): ProviderCheckRequest {
  const parsed = ProviderCheckRequest.safeParse(raw);
  if (!parsed.success) {
    throw new ProtocolError(`provider check: ${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

/**
 * Правила доступа пользователя (`GET/PUT /permissions`): таблица `[permissions]`
 * пользовательского `config.toml`, правила вида `<инструмент или группа>:<шаблон>`. Строгая
 * схема: тело `PUT` с опечаткой в имени списка не должно молча стереть правила.
 */
export const Permissions = z.strictObject({
  allow: z.array(z.string()),
  ask: z.array(z.string()),
  deny: z.array(z.string()),
});
export type Permissions = z.output<typeof Permissions>;

/** Разобрать правила доступа (ответ или тело `PUT /permissions`); кривые — `ProtocolError`. */
export function parsePermissions(raw: unknown): Permissions {
  const parsed = Permissions.safeParse(raw);
  if (!parsed.success) throw new ProtocolError(`permissions: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

export const MATERIAL_ERROR_CODES = [
  "corrupt",
  "password_required",
  "no_text",
  "limit",
  "timeout",
  "interrupted",
] as const;
export const MaterialErrorCode = z.enum(MATERIAL_ERROR_CODES);
export type MaterialErrorCode = z.output<typeof MaterialErrorCode>;

export const MaterialId = z.uuid();
export const SubmissionKey = z.uuid();
const materialName = z.string().min(1).max(255);

export const Material = z.looseObject({
  id: MaterialId,
  sessionId: z.string().min(1).max(128),
  kind: z.enum(["input", "result"]),
  displayName: materialName,
  mediaType: z.string().min(1).max(255),
  byteSize: z.int().nonnegative(),
  createdAt: z.number().nonnegative(),
  status: z.enum(["processing", "ready", "failed"]),
  errorCode: MaterialErrorCode.optional(),
  locatorCount: z.int().nonnegative().optional(),
});
export type Material = z.output<typeof Material>;

export const ConversationFork = z.object({
  id: z.string(),
  thread: ChatThread,
  expectedProfile: z.string().nullable(),
  title: z.string().optional(),
  materials: z.array(Material).optional(),
});
export type ConversationFork = z.output<typeof ConversationFork>;

export const MaterialList = z.looseObject({
  draft: z.array(Material),
  inputs: z.array(Material),
  results: z.array(Material),
});
export type MaterialList = z.output<typeof MaterialList>;

export const Submission = z.looseObject({
  status: z.enum(["reserved", "accepted", "interrupted"]),
  turnId: z.string().min(1).max(128).optional(),
});
export type Submission = z.output<typeof Submission>;

export const MaterialUploadQuery = z.object({
  name: materialName,
  requestId: SubmissionKey,
});
export type MaterialUploadQuery = z.output<typeof MaterialUploadQuery>;

export const MAX_MESSAGE_FILES = 10;

export const MaterialReading = z.strictObject({
  encoding: z.enum(["utf-8", "utf-16le", "utf-16be", "windows-1251"]),
  separator: z.enum([",", ";", "\t", "|"]),
  header: z.boolean(),
});
export type MaterialReading = z.output<typeof MaterialReading>;

const materialReadings = z
  .unknown()
  .refine(
    (raw) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
      // Ограничиваем карту до разбора значений. z.record пропускает __proto__.
      const keys = Object.keys(raw);
      return keys.length <= MAX_MESSAGE_FILES && !keys.includes("__proto__");
    },
    { abort: true },
  )
  .pipe(z.record(MaterialId, MaterialReading));

/** Общие поля POST messages и background. Порядок входов сохраняется. */
export const MaterialSendFields = z
  .object({
    material_ids: z
      .array(MaterialId)
      .max(MAX_MESSAGE_FILES)
      .refine(
        (ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length,
        "Duplicate material IDs",
      )
      .optional(),
    material_readings: materialReadings.optional(),
    ocr_ids: OcrIds.optional(),
    client_message_id: SubmissionKey.optional(),
  })
  .refine(
    (body) =>
      (body.material_ids === undefined && body.ocr_ids === undefined) ||
      body.client_message_id !== undefined,
    {
      path: ["client_message_id"],
      message: "Required with material_ids or ocr_ids",
    },
  )
  .refine(
    ({ material_ids, material_readings }) => {
      if (material_readings === undefined) return true;
      if (!material_ids) return false;
      const ids = new Set(material_ids.map((id) => id.toLowerCase()));
      return Object.keys(material_readings).every((id) => ids.delete(id.toLowerCase()));
    },
    { path: ["material_readings"], message: "Expected unique attached material IDs" },
  );
export type MaterialSendFields = z.output<typeof MaterialSendFields>;

/** Строка истории UI. Блоки Message и события TurnEvent идут по прежней схеме. */
export const UserHistoryMessage = z.looseObject({
  turnId: z.string().optional(),
  role: z.literal("user"),
  content: z.string(),
  materials: z.array(Material).max(10).optional(),
});
export type UserHistoryMessage = z.output<typeof UserHistoryMessage>;
