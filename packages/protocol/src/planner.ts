import { z } from "zod";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const onceTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/);
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const ScheduleRule = z.discriminatedUnion("type", [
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

export const ScheduleInput = z.strictObject({
  kind: z.enum(["agent", "reminder"]).optional(),
  title: z.string().trim().min(1).max(100),
  text: z.string().trim().min(1).max(4000),
  rule: ScheduleRule,
  zone: z.string().trim().min(1).max(80),
  miss: z.enum(["skip", "once"]),
  notify: z.boolean(),
});
export type ScheduleInput = z.output<typeof ScheduleInput>;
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

export const ScheduledTask = ScheduleInput.extend({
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
});
export type ScheduleRun = z.output<typeof ScheduleRun>;
export const PlannerData = z.strictObject({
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
