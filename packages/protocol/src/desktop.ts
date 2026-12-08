/**
 * Поток статусов сервера для десктоп-клиента: `GET /stream` (SSE) и строки статуса сессий
 * (`GET /sessions?all=1`). Лишние поля допускаются (протокол меняется только аддитивно).
 */
import { z } from "zod";
import { ProtocolError } from "./events.ts";

/** Статус задачи (сессии) в боковой панели клиента. */
export const TASK_STATUSES = ["running", "queued", "waiting", "done", "error", "idle"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** Строка сессии со статусом. `error` — текст ошибки для статуса `error`. */
export const SessionStatusRow = z.looseObject({
  id: z.string(),
  workdir: z.string(),
  title: z.string(),
  status: z.enum(TASK_STATUSES),
  updated: z.number(),
  error: z.string().optional(),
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
]);
export type StreamEvent = z.output<typeof StreamEvent>;

/** Имена известных событий `/stream`; протокол растёт аддитивно, остальные клиент пропускает. */
export const STREAM_EVENT_NAMES = [
  "snapshot",
  "session_status",
  "session_removed",
  "projects_changed",
  "settings_changed",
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
export const Settings = z.looseObject({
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

/**
 * Тело `POST /providers/check`: уже сохранённый провайдер по имени либо ещё не сохранённый
 * адрес (`base_url`, необязательные `key` и `model`). Строгая схема: опечатка не пропадёт.
 */
export const ProviderCheckRequest = z.union([
  z.strictObject({ provider: z.string(), model: z.string().optional() }),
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
