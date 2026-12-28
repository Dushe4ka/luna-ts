import { z } from "zod";

export const AutomationId = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\s\p{Cc}]+$/u);
export type AutomationId = z.output<typeof AutomationId>;

const ref = z
  .string()
  .max(256)
  .regex(/^[a-zA-Z0-9_-]+$/)
  .refine((id) => !/^-?\d+$/.test(id));
export const AutomationFileRef = z.strictObject({
  kind: z.literal("file"),
  ref,
  version: z.union([AutomationId, z.int().nonnegative()]),
});
export type AutomationFileRef = z.output<typeof AutomationFileRef>;

export const AutomationRecipientRef = z.strictObject({ kind: z.literal("recipient"), ref });
export type AutomationRecipientRef = z.output<typeof AutomationRecipientRef>;

export type AutomationValue =
  | null
  | boolean
  | number
  | string
  | AutomationFileRef
  | AutomationRecipientRef
  | AutomationValue[]
  | { [key: string]: AutomationValue };

// Ограничиваем глубину до рекурсивного разбора JSON, в том числе для циклического
// входа. Ошибочная ссылка не должна пройти проверку как обычный JSON-объект.
function validReferences(value: unknown, depth = 0): boolean {
  if (value === null || typeof value !== "object") return true;
  if (depth >= 64 || Object.hasOwn(value, "__proto__")) return false;
  if ("kind" in value) {
    if (value.kind === "file") return AutomationFileRef.safeParse(value).success;
    if (value.kind === "recipient") return AutomationRecipientRef.safeParse(value).success;
  }
  return Object.values(value).every((child) => validReferences(child, depth + 1));
}

export const AutomationValue: z.ZodType<AutomationValue> = z
  .unknown()
  .refine((value) => validReferences(value), { abort: true })
  .pipe(z.json());

// z.record пропускает __proto__. На проводе нельзя терять поле без диагностики.
const dictionary = z
  .unknown()
  .refine(
    (data) => data !== null && typeof data === "object" && !Object.hasOwn(data, "__proto__"),
    { abort: true },
  );

export const AutomationConfig = dictionary.pipe(z.record(AutomationId, AutomationValue));
export type AutomationConfig = z.output<typeof AutomationConfig>;

/** Сохранённое имя из текста разрешается только по ID, независимо от новых подписей. */
export const AutomationExpressionRef = z.strictObject({
  name: z
    .string()
    .max(65536)
    .regex(/^[\p{L}_][\p{L}\p{M}\d_]*$/u),
  nodeId: AutomationId,
});
export type AutomationExpressionRef = z.output<typeof AutomationExpressionRef>;

const expressionRefs = z
  .array(AutomationExpressionRef)
  .max(1024)
  .refine((refs) => new Set(refs.map((ref) => ref.name)).size === refs.length);

export const AutomationInputBinding = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("auto") }),
  z.strictObject({ kind: z.literal("literal"), value: AutomationValue }),
  z.strictObject({
    kind: z.literal("field"),
    nodeId: AutomationId,
    field: AutomationId,
    default: AutomationValue.optional(),
  }),
  z.strictObject({
    kind: z.literal("expression"),
    text: z.string().min(1),
    refs: expressionRefs.optional(),
  }),
]);
export type AutomationInputBinding = z.output<typeof AutomationInputBinding>;

export const AutomationInputs = dictionary.pipe(z.record(AutomationId, AutomationInputBinding));
export type AutomationInputs = z.output<typeof AutomationInputs>;

export const AutomationStepStatus = z.enum([
  "ready",
  "running",
  "succeeded",
  "skipped",
  "failed",
  "waiting",
  "uncertain",
  "cancelled",
]);
export type AutomationStepStatus = z.output<typeof AutomationStepStatus>;

export const AutomationItem = z.strictObject({
  id: AutomationId,
  fields: dictionary.pipe(z.record(z.string(), AutomationValue)),
  sourceId: AutomationId.optional(),
  version: z.union([AutomationId, z.int().nonnegative()]).optional(),
  type: AutomationId.optional(),
  files: z.array(AutomationFileRef).optional(),
  status: AutomationStepStatus.optional(),
});
export type AutomationItem = z.output<typeof AutomationItem>;

/** На границе приёма источник обязан указать происхождение и состояние объекта. */
export const AutomationAcceptedItem = AutomationItem.required({
  sourceId: true,
  version: true,
  type: true,
  status: true,
});
export type AutomationAcceptedItem = z.output<typeof AutomationAcceptedItem>;

export const AutomationPort = z.strictObject({
  type: z.enum([
    "flow",
    "string",
    "number",
    "boolean",
    "date",
    "file",
    "table",
    "list",
    "object",
    "null",
    "any",
  ]),
  label: z.string().optional(),
  required: z.boolean().optional(),
  multiple: z.boolean().optional(),
  nullable: z.boolean().optional(),
});
export type AutomationPort = z.output<typeof AutomationPort>;

export const AutomationBlockDescriptor = z.strictObject({
  type: AutomationId,
  version: z.int().positive(),
  trigger: z.boolean(),
  inputs: dictionary.pipe(z.record(AutomationId, AutomationPort)),
  outputs: dictionary.pipe(z.record(AutomationId, AutomationPort)),
  network: z.boolean(),
  tools: z.array(AutomationId),
  effects: z.array(AutomationId),
  preview: z.enum(["pure", "simulate", "disabled"]),
});
export type AutomationBlockDescriptor = z.output<typeof AutomationBlockDescriptor>;
