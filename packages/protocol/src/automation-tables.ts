/** Локальные таблицы. Владелец и проект никогда не передаются в теле команды. */
import { z } from "zod";
import { AutomationValue } from "./automation-values.ts";

const printable = (text: string) => !/[\p{Cc}\p{Cs}]/u.test(text);
export const AutomationTableName = z.string().trim().min(1).max(96).refine(printable);
export const AutomationRecordKey = z
  .string()
  .min(1)
  .max(256)
  .refine((s) => s.trim().length > 0 && printable(s));
export const AutomationRecordOperation = z.enum(["get", "list", "upsert", "delete"]);

const bytes = new TextEncoder();
// Оставляем запас глубины для массива строк, результата шага и объекта следующего шага.
function storable(value: unknown, depth = 0): boolean {
  if (typeof value !== "object" || !value) return true;
  if (depth >= 48) return false;
  return Object.values(value).every((child) => storable(child, depth + 1));
}
export const AutomationRecordValue = AutomationValue.refine(
  (value) => storable(value) && bytes.encode(JSON.stringify(value)).length <= 65536,
);

const revision = z.uuid();
const table = AutomationTableName;
const key = AutomationRecordKey;
const limit = z.int().min(1).max(100).optional();
export const AutomationTableQuery = z.strictObject({
  search: z.string().max(256).refine(printable).optional(),
  after: key.optional(),
  limit,
});
export type AutomationTableQuery = z.output<typeof AutomationTableQuery>;

/** Для ручного создания строки ожидается отсутствие ключа, для правок — версия из ответа. */
export const AutomationTableCommand = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("tables"), after: table.optional(), limit }),
  z.strictObject({ operation: z.literal("create"), table }),
  z.strictObject({
    operation: z.literal("rename"),
    table,
    name: table,
    expectedRevision: revision,
  }),
  z.strictObject({
    operation: z.literal("drop"),
    table,
    expectedRevision: revision,
    confirmed: z.literal(true),
  }),
  z.strictObject({ operation: z.literal("get"), table, key }),
  AutomationTableQuery.extend({ operation: z.literal("list"), table }),
  z.strictObject({
    operation: z.literal("upsert"),
    table,
    key,
    value: AutomationRecordValue,
    expectedRevision: revision.nullable(),
  }),
  z.strictObject({ operation: z.literal("delete"), table, key, expectedRevision: revision }),
]);
export type AutomationTableCommand = z.output<typeof AutomationTableCommand>;

const info = z.strictObject({ name: table, count: z.int().nonnegative(), revision });
export type AutomationTableInfo = z.output<typeof info>;
const row = z.strictObject({ key, value: AutomationRecordValue, revision });
export type AutomationRecordRow = z.output<typeof row>;

/** Для tables возвращается страница имён, для остальных команд — текущая таблица, если есть. */
export const AutomationTablePage = z.strictObject({
  tables: z.array(info).max(100),
  rows: z.array(row).max(100),
  next: key.nullable(),
  deleted: z.boolean().optional(),
});
export type AutomationTablePage = z.output<typeof AutomationTablePage>;
