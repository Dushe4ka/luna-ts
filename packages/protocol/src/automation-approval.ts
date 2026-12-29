import { z } from "zod";
import { AutomationId, AutomationRecipientRef } from "./automation-values.ts";

// Решение по данным сценария не выдаёт разрешение на вызов инструмента.
export const StepApprovalFieldName = z
  .string()
  .max(64)
  .regex(/^[\p{L}_][\p{L}\p{M}\d_-]*$/u)
  .refine(
    (name) =>
      !Object.hasOwn(Object.prototype, name) &&
      !/^(?:decision|prototype|kind|recipient|authorization|cookie|headers|credentials?|passwd|password|.*token|.*secret|api_?key|private_?key)$/i.test(
        name,
      ),
  );
const text = z.string().max(2048);
const scalar = z.union([text, z.number(), z.boolean()]);
const field = z.strictObject({
  name: StepApprovalFieldName,
  type: z.enum(["string", "number", "boolean"]),
  editable: z.boolean().default(true),
});
const configured = field.extend({ type: field.shape.type.or(z.literal("auto")) });
const fields = <T extends typeof configured | typeof filled>(schema: T) =>
  z
    .array(schema)
    .max(16)
    .refine((items) => new Set(items.map((item) => item.name)).size === items.length);
const filled = field
  .extend({ value: scalar.nullable() })
  .refine((f) => (f.value === null ? f.editable : typeof f.value === f.type));
const prompt = z.string().trim().min(1).max(400);
export const StepApprovalConfig = z.strictObject({
  prompt: prompt.default("Подтвердить данные?"),
  seconds: z.int().min(1).max(31536000).default(86400),
  telegram: z.boolean().default(false),
  recipient: AutomationRecipientRef.optional(),
  fields: fields(configured).default([]),
  preview: z.enum(["approved", "rejected", "timeout"]).default("approved"),
});
export type StepApprovalConfig = z.output<typeof StepApprovalConfig>;

const ticket = z.strictObject({
  requestId: z.uuid(),
  runId: AutomationId,
  stepId: AutomationId,
  version: z.int().positive(),
  revision: z.int().positive(),
});
export const StepApproval = ticket.extend({
  sessionId: AutomationId,
  automationId: AutomationId,
  nodeId: AutomationId,
  prompt,
  expiresAt: z.int().positive(),
  fields: fields(filled),
});
export type StepApproval = z.output<typeof StepApproval>;

const edits = z
  .unknown()
  .refine(
    (o) =>
      !!o &&
      typeof o === "object" &&
      !Array.isArray(o) &&
      Object.keys(o).length <= 16 &&
      !Object.hasOwn(o, "__proto__"),
    { abort: true },
  )
  .pipe(z.record(StepApprovalFieldName, scalar));
export const StepApprovalDecision = z.discriminatedUnion("decision", [
  ticket.extend({ decision: z.literal("approve"), edits: edits.optional() }),
  ticket.extend({ decision: z.literal("reject") }),
]);
export type StepApprovalDecision = z.output<typeof StepApprovalDecision>;

export function stepApprovalTicket({ requestId, runId, stepId, version, revision }: StepApproval) {
  return { requestId, runId, stepId, version, revision };
}

/** Одинаковый разбор для формы Desktop и команды Telegram. */
export function approvalInput(type: StepApproval["fields"][number]["type"], raw: string) {
  const value = raw.trim();
  if (!value || raw.length > 2048) return;
  if (type === "string") return raw;
  if (type === "boolean") {
    if (/^(да|true)$/i.test(value)) return true;
    if (/^(нет|false)$/i.test(value)) return false;
    return;
  }
  if (!/^[+-]?(?:\d+(?:[.,]\d+)?|[.,]\d+)(?:e[+-]?\d+)?$/i.test(value)) return;
  const n = Number(value.replace(",", "."));
  if (Number.isFinite(n) && (!Number.isInteger(n) || Number.isSafeInteger(n))) return n;
}
