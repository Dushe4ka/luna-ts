import { z } from "zod";
import { AutomationId, AutomationRecipientRef } from "./automation-values.ts";

const workdir = z
  .string()
  .min(1)
  .max(32768)
  .refine((path) => !path.includes("\0"));

/** Владелец, права и идентификатор области всегда определяются локальным сервером. */
export const AutomationScopeRequest = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("personal") }),
  z.strictObject({ kind: z.literal("project"), workdir }),
]);
export type AutomationScopeRequest = z.output<typeof AutomationScopeRequest>;

export const AutomationScope = z.strictObject({
  kind: z.enum(["personal", "project"]),
  sessionId: AutomationId,
  workdir,
  legacy: z.array(z.strictObject({ sessionId: AutomationId, title: z.string() })),
});
export type AutomationScope = z.output<typeof AutomationScope>;

/** Получатель закрепляется в config.recipient, не подставляется из входных данных шага. */
export const AutomationRecipients = z.strictObject({
  items: z.array(
    z.strictObject({
      recipient: AutomationRecipientRef,
      title: z.string(),
      telegram: z.boolean().optional(),
      telegramNotify: z.boolean().optional(),
    }),
  ),
});
export type AutomationRecipients = z.output<typeof AutomationRecipients>;
