import { z } from "zod";
import type { MaterialReading } from "./desktop.ts";

const position = z.int().positive();
const nonblank = z.string().regex(/\S/);

// desktop → events → sources: импорт схемы из desktop замкнул бы цикл.
const reading = z.strictObject({
  encoding: z.enum(["utf-8", "utf-16le", "utf-16be", "windows-1251"]),
  separator: z.enum([",", ";", "\t", "|"]),
  header: z.boolean(),
}) satisfies z.ZodType<MaterialReading>;

function cellPosition(address: string) {
  const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(address);
  if (!match?.[1]) return;
  let column = 0;
  for (const letter of match[1]) column = column * 26 + letter.charCodeAt(0) - 64;
  const row = Number(match[2]);
  if (column <= 16384 && row <= 1048576) return { column, row };
}

/** Нумерация с единицы. Верхняя граница диапазона включена. */
export const SourceLocator = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("page"), page: position, quote: nonblank.max(256).optional() }),
  z.strictObject({ kind: z.literal("paragraph"), paragraph: position }),
  z.strictObject({ kind: z.literal("table"), table: position, row: position }),
  z
    .strictObject({
      kind: z.literal("cell"),
      sheet: nonblank,
      cell: z.string(),
      endCell: z.string().optional(),
    })
    .refine(({ cell, endCell }) => {
      const start = cellPosition(cell);
      if (!start) return false;
      if (endCell === undefined) return true;
      const end = cellPosition(endCell);
      return end !== undefined && start.column <= end.column && start.row <= end.row;
    }),
  z
    .strictObject({
      kind: z.literal("record"),
      row: position,
      column: position,
      endColumn: position.optional(),
      reading,
    })
    .refine(({ column, endColumn }) => endColumn === undefined || endColumn >= column),
  z.strictObject({ kind: z.literal("slide"), slide: position }),
  z
    .strictObject({ kind: z.literal("lines"), start: position, end: position })
    .refine(({ start, end }) => start <= end),
  z.strictObject({ kind: z.literal("image"), page: position.optional() }),
]);
export type SourceLocator = z.output<typeof SourceLocator>;

// Только форма пути. Корень и права проверяются сервером при каждом открытии.
const relativePath = nonblank.refine(
  (path) =>
    !/[:\0]/.test(path) &&
    path.split(/[\\/]/).every((part) => part !== "" && part !== "." && part !== ".."),
);
// Workspace.resolve обрезает пробелы и раскрывает домашний каталог до проверки корня.
const projectPath = relativePath
  .max(4096)
  .refine((path) => path === path.trim() && !/^~(?:[\\/]|$)/.test(path));
export const SourceOrigin = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("project"), path: projectPath }),
  z.strictObject({
    kind: z.literal("material"),
    id: relativePath.refine((id) => !/[\\/]/.test(id)),
  }),
]);
export type SourceOrigin = z.output<typeof SourceOrigin>;

const fragment = { displayName: relativePath, locator: SourceLocator, ocr: z.boolean().optional() };

/** Внутренняя привязка, в ответ клиенту целиком не передаётся. */
export const SourceRef = z.strictObject({
  sessionId: nonblank,
  turnId: nonblank,
  origin: SourceOrigin,
  ...fragment,
  revision: nonblank,
  fragmentHash: nonblank,
});
export type SourceRef = z.output<typeof SourceRef>;

export const markerPattern =
  /^S[1-9]\d*(?:[ \t]*[-–—][ \t]*S?[1-9]\d*|(?:[ \t]*,[ \t]*S[1-9]\d*)+)?$/;

/** marker — исходная метка или группа без скобок. Одна группа может иметь несколько целей. [start, end) в UTF-16 включает скобки. */
export const Citation = z
  .strictObject({
    sourceId: nonblank.refine((id) => !markerPattern.test(id)),
    marker: z.string().max(256).regex(markerPattern),
    start: z.int().nonnegative(),
    end: position,
    ...fragment,
  })
  .refine(({ start, end }) => start < end);
export type Citation = z.output<typeof Citation>;

/** Файл из контекста хода, без приписывания модели конкретной цитаты. */
export const ViewedSource = z.strictObject({
  sourceId: nonblank.refine((id) => !markerPattern.test(id)),
  displayName: relativePath,
  locator: SourceLocator.optional(),
  ocr: z.boolean().optional(),
});
export type ViewedSource = z.output<typeof ViewedSource>;

const target = { origin: SourceOrigin, locator: SourceLocator, revision: nonblank };
export const SourceResolution = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("current"), ...target }),
  z.strictObject({ status: z.literal("changed"), ...target }),
  z.strictObject({ status: z.literal("missing") }),
  z.strictObject({ status: z.literal("denied") }),
]);
export type SourceResolution = z.output<typeof SourceResolution>;
