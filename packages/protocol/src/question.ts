import { z } from "zod";

/** Запрос ask_user. Свой ответ доступен и при наличии вариантов. */
export const UserQuestion = z.strictObject({
  question: z.string().trim().min(1).max(2000),
  options: z
    .array(z.string().trim().min(1).max(200))
    .max(6)
    .refine((options) => new Set(options).size === options.length)
    .default([]),
  multiple: z.boolean().default(false),
});
export type UserQuestion = z.infer<typeof UserQuestion>;
