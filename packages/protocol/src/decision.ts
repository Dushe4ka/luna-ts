/**
 * Решение по подтверждению на проводе (`POST /sessions/{id}/approve`, Python
 * `Decision.to_dict` / `.from_dict`). Одна схема для ядра, сервера и клиента.
 */
import { z } from "zod";

/** Решение в форме провода, как его отправляет клиент и пишет журнал. */
export const WireDecision = z.discriminatedUnion("type", [
  z.object({ type: z.literal("approve"), always: z.string().optional() }),
  z.object({
    type: z.literal("edit"),
    args: z.record(z.string(), z.unknown()),
    always: z.string().optional(),
  }),
  z.object({ type: z.literal("reject"), message: z.string().optional() }),
]);
export type WireDecision = z.infer<typeof WireDecision>;

/**
 * Что сервер принимает на входе (Python `Decision.from_dict` терпит `null` и лишние поля):
 * разбор с этой схемой, затем нормализация в {@link WireDecision}.
 */
export const WireDecisionInput = z.looseObject({
  type: z.enum(["approve", "edit", "reject"]),
  args: z.record(z.string(), z.unknown()).nullish(),
  message: z.string().nullish(),
  always: z.string().nullish(),
});
