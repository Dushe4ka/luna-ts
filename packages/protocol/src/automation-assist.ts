import { z } from "zod";
import { AutomationSave } from "./automation-api.ts";
import { AutomationId } from "./automation-values.ts";
import { UserQuestion } from "./question.ts";

const text = z.string().trim().min(1).max(8000);

/** Снимок редактора может быть незавершённым, в том числе без названия и узлов. */
export const AutomationAssistRequest = z
  .strictObject({
    message: text,
    title: z.string().max(240),
    content: AutomationSave.shape.content,
    selectedNodeId: AutomationId.optional(),
    history: z
      .array(z.strictObject({ role: z.enum(["user", "assistant"]), text }))
      .max(20)
      .optional(),
  })
  .refine(
    ({ selectedNodeId, content }) =>
      selectedNodeId === undefined ||
      content.graph.nodes.some((node) => node.nodeId === selectedNodeId),
  );
export type AutomationAssistRequest = z.infer<typeof AutomationAssistRequest>;

export const AutomationAssistResult = z
  .strictObject({
    reply: text,
    question: UserQuestion.optional(),
    proposal: AutomationSave.pick({ title: true, content: true })
      .extend({ changes: z.array(z.string().trim().min(1).max(500)).min(1).max(32) })
      .optional(),
  })
  .refine(({ question, proposal }) => !question || !proposal);
export type AutomationAssistResult = z.infer<typeof AutomationAssistResult>;
