import { z } from "zod";

/** Размеры текста и позиции измеряются в кодовых единицах UTF-16, как String.slice. */
export const CANVAS_TEXT_LIMIT = 256 * 1024;
export const CANVAS_DOC_LIMIT = 16;
export const CANVAS_HISTORY_LIMIT = 64;
export const CANVAS_CHANGE_LIMIT = 100;
export const CanvasId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[\w-]+$/);
const version = z.number().int().positive();
const offset = z.number().int().nonnegative().max(CANVAS_TEXT_LIMIT);
const text = z
  .string()
  .max(CANVAS_TEXT_LIMIT)
  .refine((s) => !s.includes("\0") && !/\p{Cs}/u.test(s));
const title = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((s) => !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(s));

export const CanvasFormat = z.enum(["markdown", "html", "code", "text"]);
export type CanvasFormat = z.output<typeof CanvasFormat>;

const range = { start: offset, end: offset, text };
const ordered = ({ start, end }: { start: number; end: number }) => start <= end;
export const CanvasChange = z.strictObject({ id: CanvasId, ...range }).refine(ordered);
export type CanvasChange = z.output<typeof CanvasChange>;

/** Только сервер назначает идентификаторы предложений. */
export const CanvasSuggestions = z
  .array(z.strictObject(range).refine(ordered))
  .min(1)
  .max(CANVAS_CHANGE_LIMIT);

function boundary(content: string, pos: number): boolean {
  const unit = content.charCodeAt(pos);
  return pos <= content.length && !(unit >= 0xdc00 && unit <= 0xdfff);
}

function validChanges({ content, changes }: { content: string; changes: CanvasChange[] }): boolean {
  if (new Set(changes.map((c) => c.id)).size !== changes.length) return false;
  let end = 0;
  let size = 0;
  for (const change of changes) {
    if (change.start < end || !boundary(content, change.start) || !boundary(content, change.end)) {
      return false;
    }
    end = change.end;
    size += change.text.length;
  }
  return size <= CANVAS_TEXT_LIMIT;
}

export const CanvasInput = z.strictObject({ title, format: CanvasFormat, content: text });
export const CanvasDoc = z
  .strictObject({
    id: CanvasId,
    ...CanvasInput.shape,
    version,
    turnId: z.string().min(1).max(256).optional(),
    changes: z.array(CanvasChange).max(CANVAS_CHANGE_LIMIT),
  })
  .refine(validChanges);
export type CanvasDoc = z.output<typeof CanvasDoc>;

export const CanvasVersion = z.strictObject({
  version,
  content: text,
  createdAt: z.number().int().nonnegative(),
});
export type CanvasVersion = z.output<typeof CanvasVersion>;

export const CanvasAction = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("create"), ...CanvasInput.shape }),
  z.strictObject({ kind: z.literal("save"), id: CanvasId, version, content: text }),
  z
    .strictObject({
      kind: z.literal("review"),
      id: CanvasId,
      version,
      ids: z
        .array(CanvasId)
        .min(1)
        .max(CANVAS_CHANGE_LIMIT)
        .refine((ids) => new Set(ids).size === ids.length),
      accept: z.boolean(),
      text: text.optional(),
    })
    .refine((a) => a.text === undefined || (a.accept && a.ids.length === 1)),
]);
export type CanvasAction = z.output<typeof CanvasAction>;

export const CanvasList = z.object({ canvases: z.array(CanvasDoc).max(CANVAS_DOC_LIMIT) });
export const CanvasHistory = z.object({
  versions: z.array(CanvasVersion).max(CANVAS_HISTORY_LIMIT),
});
