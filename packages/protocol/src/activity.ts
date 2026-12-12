import { z } from "zod";

/** Один запуск, включая повторное обращение к уже существующей дочерней сессии. */
export const AgentRun = z.object({
  id: z.string().min(1),
  sessionId: z.string(),
  parentId: z.string().nullable(),
  childId: z.string().nullable(),
  callId: z.string().nullable(),
  name: z.string(),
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
