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

/** Разобрать событие `/stream`; кривое — `ProtocolError`. */
export function parseStreamEvent(raw: unknown): StreamEvent {
  const parsed = StreamEvent.safeParse(raw);
  if (!parsed.success) throw new ProtocolError(`stream event: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}
