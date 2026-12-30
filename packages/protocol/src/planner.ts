import { z } from "zod";
import { EventRule } from "./event-rule.ts";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const onceTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/);
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const ScheduleRule = z.discriminatedUnion("type", [
  EventRule,
  z.strictObject({
    type: z.literal("once"),
    date,
    time: onceTime,
    atMs: z.int().positive().optional(),
  }),
  z.strictObject({
    type: z.literal("repeat"),
    days: z.array(z.int().min(0).max(6)).min(1).max(7),
    time,
  }),
  z.strictObject({ type: z.literal("cron"), cron: z.string().trim().min(1).max(100) }),
]);
export type ScheduleRule = z.output<typeof ScheduleRule>;

export const ScheduleDelivery = z.enum(["local", "telegram", "both", "journal"]);
export type ScheduleDelivery = z.output<typeof ScheduleDelivery>;
export const ScheduleBinding = z.strictObject({
  threadId: z.int().positive().optional(),
  id: z.string().min(1).max(256),
  version: z.union([z.string().min(1).max(256), z.int()]),
  /** Дополнительное разрешение для хода Telegram, использовавшего историю компьютера. */
  historyVersion: z.string().min(1).max(256).optional(),
  projectKey: z.string().min(1),
});
export type ScheduleBinding = z.output<typeof ScheduleBinding>;

const scheduleKind = z.enum(["agent", "reminder"]);
const scheduleFields = z.strictObject({
  kind: scheduleKind.optional(),
  title: z.string().trim().min(1).max(100),
  text: z.string().trim().min(1).max(4000),
  rule: ScheduleRule,
  zone: z.string().trim().min(1).max(80),
  miss: z.enum(["skip", "once"]),
  notify: z.boolean(),
  delivery: ScheduleDelivery.optional(),
});
export const ScheduleInput = scheduleFields
  .extend({
    /** Адрес, показанный пользователю при редактировании. Не входит в сохранённую задачу. */
    expectedBinding: z.string().min(1).max(256).optional(),
  })
  .refine(({ kind, delivery }) => kind !== "reminder" || delivery !== "journal", {
    path: ["delivery"],
    message: "Для напоминания нужен хотя бы один получатель.",
  });
export type ScheduleInput = z.output<typeof ScheduleInput>;

/** Разбор фразы не принимает параметры чата, назначения или запуска. */
export const ScheduleSuggestionRequest = z.strictObject({
  phrase: z.string().max(1000).trim().min(1),
  zone: scheduleFields.shape.zone,
});

/** Только эти поля может предложить модель. */
export const ScheduleSuggestionFields = z.strictObject({
  kind: scheduleKind,
  title: scheduleFields.shape.title,
  text: scheduleFields.shape.text,
  rule: ScheduleRule.refine((rule) => !("atMs" in rule)),
  delivery: z.enum(["local", "telegram", "both"]).default("local"),
});
export const ScheduleSuggestion = ScheduleSuggestionFields.extend({
  zone: scheduleFields.shape.zone,
  miss: z.literal("skip"),
  notify: z.literal(true),
});

/** Старые записи D9 и модели, пропустившие вид задачи. Явный выбор сохраняем дословно. */
export function resolveReminder<T extends ScheduleInput>(task: T): T {
  if (task.kind) return task;
  const legacy = /^(?:напомни(?:ть)?|напомните)\s+(?:(?:мне|пользователю)\s+)?(.+)$/iu.exec(
    task.text,
  );
  if (!legacy?.[1]) return task;
  const text = `Напоминание: ${legacy[1]}`;
  return { ...task, kind: "reminder", text: text.length <= 4000 ? text : legacy[1] };
}

export const ScheduledTask = scheduleFields.extend({
  origin: z.enum(["local", "telegram"]).optional(),
  binding: ScheduleBinding.optional(),
  deliveryIssue: z.literal("revoked").optional(),
  id: z.string(),
  sessionId: z.string(),
  project: z.string(),
  profile: z.string(),
  access: z.string(),
  reviewId: z.string().optional(),
  turnId: z.string().optional(),
  draftDelayMs: z.int().positive().optional(),
  state: z.enum(["draft", "active", "paused", "done"]),
  nextAt: z.int().nullable(),
  revision: z.int().nonnegative(),
  running: z.boolean(),
});
export type ScheduledTask = z.output<typeof ScheduledTask>;
const localStatus = z.enum(["pending", "sent", "skipped"]);
export const TelegramDeliveryStatus = z.enum([
  "pending",
  "sending",
  "sent",
  "failed",
  "unknown",
  "revoked",
  "skipped",
]);
export type TelegramDeliveryStatus = z.output<typeof TelegramDeliveryStatus>;
export const ScheduleRun = z.strictObject({
  id: z.string(),
  taskId: z.string(),
  sessionId: z.string(),
  title: z.string(),
  project: z.string(),
  profile: z.string(),
  at: z.int(),
  status: z.enum(["running", "ok", "skipped", "error"]),
  detail: z.string(),
  deliveries: z
    .strictObject({
      local: localStatus.optional(),
      journal: localStatus.optional(),
      telegram: TelegramDeliveryStatus.optional(),
      attempt: z.int().nonnegative().optional(),
    })
    .optional(),
});
export type ScheduleRun = z.output<typeof ScheduleRun>;
export const PlannerData = z.strictObject({
  automationsV1: z.boolean().optional(),
  tasks: z.array(ScheduledTask),
  history: z.array(ScheduleRun),
});
export type PlannerData = z.output<typeof PlannerData>;
export const ScheduleChange = z.strictObject({
  revision: z.int().nonnegative(),
  action: z.enum(["approve", "pause", "resume", "edit", "delete", "run"]),
  input: ScheduleInput.optional(),
});

export type ScheduleChange = z.output<typeof ScheduleChange>;
