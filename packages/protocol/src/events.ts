import { z } from "zod";
import { LeadProfile } from "./profiles.ts";
import { Citation, ViewedSource } from "./sources.ts";
import { Usage } from "./usage.ts";
import { JsonObject } from "./util.ts";

export const NOTICE_LEVELS = ["dim", "info", "ok", "warn", "error"] as const;
export type NoticeLevel = (typeof NOTICE_LEVELS)[number];

/** Событие на проводе: объект с полем `event`; лишние поля допускаются (additive changes). */
function wireEvent<N extends string, S extends z.ZodRawShape>(name: N, shape: S) {
  return z.looseObject({ event: z.literal(name), ...shape });
}

export const ApprovalRequest = z.looseObject({
  call_id: z.string(),
  name: z.string(),
  args: JsonObject,
  description: z.string().default(""),
  suggested_rule: z.string().default(""),
  suggested_rules: z.array(z.string()).optional(),
});
export type ApprovalRequest = z.output<typeof ApprovalRequest>;

/** Снимок автора для интерфейса, без настроек и адресов модели. */
export const TurnAuthor = LeadProfile.pick({ ref: true, name: true, avatar: true });
export type TurnAuthor = z.output<typeof TurnAuthor>;
export const TurnStarted = wireEvent("turn_started", {
  turn_id: z.string(),
  run_id: z.string().optional(),
  author: TurnAuthor.optional(),
});
export const TextDeltaEvent = wireEvent("text_delta", { text: z.string() });
export const ThinkingDeltaEvent = wireEvent("thinking_delta", { text: z.string() });
export const ToolStarted = wireEvent("tool_started", {
  run_id: z.string().optional(),
  call_id: z.string(),
  name: z.string(),
  args: JsonObject,
  args_preview: z.string(),
});
export const ToolFinished = wireEvent("tool_finished", {
  call_id: z.string(),
  name: z.string(),
  ok: z.boolean(),
  detail: z.string(),
  duration: z.number(),
});
export const ApprovalNeeded = wireEvent("approval_needed", {
  value: z.looseObject({ action_requests: z.array(ApprovalRequest) }),
});
export const Todos = wireEvent("todos", { todos: z.array(JsonObject) });
export const NoticeEvent = wireEvent("notice", { level: z.enum(NOTICE_LEVELS), text: z.string() });
export const UsageDelta = wireEvent("usage_delta", {
  usage: Usage,
  /** Привязанные ссылки текущей реплики до запуска следующих инструментов. */
  citations: z.array(Citation).optional(),
});
export const CompactedEvent = wireEvent("compacted", {
  summary: z.string(),
  removed: z.number().int(),
});
export const BackgroundDone = wireEvent("background_done", {
  handle: z.string(),
  ok: z.boolean(),
  summary: z.string(),
});
export const ReloadRequested = wireEvent("reload_requested", {});
export const AnswerSources = z.object({
  citations: z.array(Citation).optional(),
  viewed: z.array(z.string()).optional(),
  viewedSources: z.array(ViewedSource).optional(),
  coverage: z
    .object({
      checked: z.int().nonnegative(),
      skipped: z.int().nonnegative(),
      partial: z.boolean(),
      reasons: z.array(z.string()),
      cursor: z.string().optional(),
      continuation: z
        .object({ expiresAt: z.int().positive(), reading: z.string().optional() })
        .optional(),
    })
    .optional(),
});
export type AnswerSources = z.output<typeof AnswerSources>;
export const TurnDone = wireEvent("turn_done", {
  sources: z.array(AnswerSources.extend({ index: z.int().nonnegative() })).optional(),
  usage: Usage,
  cost: z.number().nullable(),
  stop_reason: z.string(),
  /**
   * Откуда цена модели, на которой шёл ход (после ролей): `[model.pricing]`, кэш OpenRouter
   * или встроенный каталог (`"override"` / `"cache"` / `"catalog"`; на проводе — строка:
   * новые значения добавляются без поломки клиентов). Нет — цена неизвестна (и у событий
   * старых серверов).
   */
  price_source: z.string().optional(),
});
export const ErrorEvent = wireEvent("error", { message: z.string(), kind: z.string() });
export const CancelledEvent = wireEvent("cancelled", {});

export const TurnEvent = z.discriminatedUnion("event", [
  TurnStarted,
  TextDeltaEvent,
  ThinkingDeltaEvent,
  ToolStarted,
  ToolFinished,
  ApprovalNeeded,
  Todos,
  NoticeEvent,
  UsageDelta,
  CompactedEvent,
  BackgroundDone,
  ReloadRequested,
  TurnDone,
  ErrorEvent,
  CancelledEvent,
]);
export type TurnEvent = z.output<typeof TurnEvent>;
export type EventName = TurnEvent["event"];

export const EVENT_NAMES: readonly EventName[] = TurnEvent.options.map(
  (option) => option.shape.event.value,
);
const KNOWN = new Set<string>(EVENT_NAMES);

export class ProtocolError extends Error {
  override name = "ProtocolError";
}

/**
 * Разбирает событие с провода. Неизвестное имя события — `null` (клиент
 * обязан игнорировать события новее себя); известное, но кривое — `ProtocolError`.
 */
export function parseEvent(raw: unknown): TurnEvent | null {
  if (typeof raw !== "object" || raw === null) {
    throw new ProtocolError("a wire event is an object with a string 'event' field");
  }
  const name = (raw as { event?: unknown }).event;
  if (typeof name !== "string") {
    throw new ProtocolError("a wire event is an object with a string 'event' field");
  }
  if (!KNOWN.has(name)) return null;
  const parsed = TurnEvent.safeParse(raw);
  if (!parsed.success) throw new ProtocolError(`${name}: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}
