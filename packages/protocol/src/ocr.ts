import { z } from "zod";
import { SourceOrigin } from "./sources.ts";

export const OcrLanguage = z.enum(["rus", "eng"]);
export type OcrLanguage = z.output<typeof OcrLanguage>;
export const OcrSettings = z.strictObject({
  enabled: z.boolean(),
  languages: z
    .array(OcrLanguage)
    .min(1)
    .max(2)
    .refine((items) => new Set(items).size === items.length),
  save: z.boolean(),
});
export type OcrSettings = z.output<typeof OcrSettings>;
export const OcrStatus = OcrSettings.extend({
  pack: z.enum(["missing", "ready", "invalid_pack", "incompatible", "untrusted"]),
  version: z.string().max(32).optional(),
  canSave: z.boolean(),
});
export type OcrStatus = z.output<typeof OcrStatus>;
export const OcrSource = z.strictObject({
  origin: SourceOrigin.refine(
    (origin) => origin.kind !== "material" || z.uuid().safeParse(origin.id).success,
  ),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
});
export type OcrSource = z.output<typeof OcrSource>;
export const OcrSelection = OcrSource.extend({
  page: z.int().positive(),
  rasterHash: OcrSource.shape.revision,
});
export type OcrSelection = z.output<typeof OcrSelection>;
export const OcrResult = z.strictObject({
  id: z.uuid(),
  page: z.int().positive(),
  text: z.string().max(100000),
  lowConfidence: z.boolean(),
});
export type OcrResult = z.output<typeof OcrResult>;
export const OcrPages = z.strictObject({ pages: z.array(OcrResult).max(512) });
export const OcrPreparation = z.union([
  z.strictObject({ ticket: z.uuid() }),
  z.strictObject({ result: OcrResult }),
]);
export const OcrIds = z
  .array(z.uuid())
  .min(1)
  .max(20)
  .refine((ids) => new Set(ids).size === ids.length);
