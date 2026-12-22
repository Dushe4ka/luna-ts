import { z } from "zod";

/** Один запуск, включая повторное обращение к уже существующей дочерней сессии. */
export const AgentRun = z.object({
  id: z.string().min(1),
  sessionId: z.string(),
  parentId: z.string().nullable(),
  childId: z.string().nullable(),
  callId: z.string().nullable(),
  name: z.string(),
  assignment: z
    .object({
      key: z.string(),
      name: z.string(),
      temporary: z.string().optional(),
      goal: z.string(),
      done: z.string(),
      materials: z.array(z.string()),
      rights: z.array(z.string()),
      provider: z.string(),
      model: z.string(),
      address: z.string(),
    })
    .optional(),
  dynamic: z.boolean(),
  background: z.boolean(),
  status: z.enum(["queued", "running", "done", "error", "cancelled"]),
  createdAt: z.number(),
  startedAt: z.number().nullable(),
  endedAt: z.number().nullable(),
  maxSteps: z.number(),
  steps: z.number(),
});
export type AgentRun = z.output<typeof AgentRun>;
export const AgentActivity = z.object({ runs: z.array(AgentRun), maxParallel: z.number() });
export type AgentActivity = z.output<typeof AgentActivity>;

/** Только публичная переписка одного запуска, без внутреннего контекста модели. */
export const AgentChat = z.object({
  messages: z.array(
    z.object({
      role: z.enum(["user", "assistant", "activity", "task"]),
      text: z.string(),
    }),
  ),
  canSend: z.boolean(),
});
export type AgentChat = z.output<typeof AgentChat>;
