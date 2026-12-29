import { z } from "zod";
import { AutomationVersion } from "./automation.ts";
import { AutomationId, AutomationItem } from "./automation-values.ts";
import { ScheduleRule } from "./planner.ts";

const revision = z.int().nonnegative();
export const HeldAutomationGroup = z.strictObject({
  id: AutomationId,
  nodeId: AutomationId,
  version: revision.positive(),
  count: revision,
  failed: revision,
  skipped: revision,
  missingKey: z.boolean(),
});
export type HeldAutomationGroup = z.infer<typeof HeldAutomationGroup>;
export const AutomationGroupDecision = z.strictObject({
  version: revision.positive(),
  action: z.enum(["partial", "cancel"]),
  confirmed: z.literal(true),
});
export type AutomationGroupDecision = z.infer<typeof AutomationGroupDecision>;
export const AutomationSummary = z.strictObject({
  automationId: AutomationId,
  sessionId: AutomationId,
  title: z.string(),
  state: z.enum(["draft", "active", "paused", "attention", "archived"]),
  currentVersion: revision,
  revision,
  draftId: AutomationId.nullable(),
  createdAt: revision,
  updatedAt: revision,
});
export type AutomationSummary = z.infer<typeof AutomationSummary>;
export const AutomationDraft = z.strictObject({
  automationId: AutomationId,
  sessionId: AutomationId,
  draftId: AutomationId,
  baseVersion: revision,
  revision,
  definitionRevision: revision,
  title: z.string(),
  content: AutomationVersion,
  updatedAt: revision,
});
export type AutomationDraft = z.infer<typeof AutomationDraft>;
export const AutomationSave = z.strictObject({
  requestId: AutomationId,
  automationId: AutomationId.optional(),
  expectedRevision: revision,
  expectedDraftRevision: revision,
  baseVersion: revision,
  title: z.string().trim().min(1).max(240),
  content: AutomationVersion,
});
export type AutomationSave = z.infer<typeof AutomationSave>;
/** Только предварительный просмотр в чате. Нет ID записи или разрешения на запись. */
export const AutomationSuggestion = AutomationSave.pick({ title: true, content: true })
  .extend({ summary: z.string().trim().min(1).max(800) })
  .refine(({ content }) => !content.permissions.length && content.graph.nodes.length > 0);
export type AutomationSuggestion = z.output<typeof AutomationSuggestion>;

export const AutomationReview = z.strictObject({
  automationId: AutomationId,
  expectedRevision: revision,
  baseVersion: revision,
  expectedDraftRevision: revision,
});
export type AutomationReview = z.infer<typeof AutomationReview>;
export const AutomationPreview = AutomationReview.extend({
  source: AutomationId.optional(),
});
export type AutomationPreview = z.infer<typeof AutomationPreview>;
const telegramRevision = z.string().regex(/^[a-f0-9]{64}$/);
export const AutomationPublish = AutomationReview.extend({
  requestId: AutomationId,
  telegramRevision: telegramRevision.optional(),
  confirmed: z.literal(true),
});
export type AutomationPublish = z.infer<typeof AutomationPublish>;
export const AutomationActionRequest = z.strictObject({
  requestId: AutomationId,
  expectedRevision: revision,
  action: z.enum(["pause", "resume", "archive", "run", "rollback"]),
  fromVersion: z.int().positive().optional(),
  items: z.array(AutomationItem).max(1000).optional(),
});
export type AutomationActionRequest = z.infer<typeof AutomationActionRequest>;
export const AutomationIssue = z.strictObject({
  code: z.string(),
  nodeId: z.string().optional(),
  field: z.string().optional(),
});
export const AutomationValidation = z.strictObject({
  valid: z.boolean(),
  telegram: z
    .strictObject({ revision: telegramRevision, recipients: z.array(z.string().min(1)).min(1) })
    .optional(),
  issues: z.array(AutomationIssue),
  requirements: z.array(z.string()),
  steps: z.array(z.string()),
});
export type AutomationValidation = z.infer<typeof AutomationValidation>;
export const AutomationCard = z.strictObject({
  type: AutomationId,
  version: z.int().positive(),
  title: z.string(),
  category: z.string(),
  trigger: z.boolean(),
  ports: z.array(z.string()),
  requires: z.array(z.string()),
  parameters: z.record(z.string(), z.unknown()).optional(),
  unavailable: z.string().optional(),
  setup: z.string().optional(),
  telegramUnavailable: z.boolean().optional(),
});
export type AutomationCard = z.infer<typeof AutomationCard>;
export const AutomationSnapshot = z.strictObject({
  items: z.array(AutomationSummary),
  seq: revision,
});
export type AutomationSnapshot = z.infer<typeof AutomationSnapshot>;
export const AutomationDetails = z.strictObject({
  definition: AutomationSummary,
  draft: AutomationDraft.nullable(),
  published: AutomationVersion.nullable(),
});
export type AutomationDetails = z.infer<typeof AutomationDetails>;
export const AutomationVersionRef = z.strictObject({
  automationId: AutomationId,
  sessionId: AutomationId,
  version: revision,
  revision,
  title: z.string(),
  grantId: AutomationId,
  createdAt: revision,
});
export type AutomationVersionRef = z.infer<typeof AutomationVersionRef>;
export const AutomationRunSummary = z.strictObject({
  runId: AutomationId,
  automationId: AutomationId,
  version: revision,
  status: z.string(),
  startedAt: revision,
  finishedAt: revision.nullable(),
});
export type AutomationRunSummary = z.infer<typeof AutomationRunSummary>;
export const AutomationUpdate = z.strictObject({
  seq: revision,
  automationId: AutomationId,
  kind: z.enum(["draft", "published", "state", "run", "reset"]),
});
export type AutomationUpdate = z.infer<typeof AutomationUpdate>;

const positive = z.int().positive();
export const AutomationGroupWindow = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("batch") }),
  z.strictObject({ kind: z.literal("count"), n: positive }),
  z.strictObject({ kind: z.literal("interval"), ms: positive, anchor: z.int().default(0) }),
  z.strictObject({ kind: z.literal("quiet"), ms: positive }),
  z.strictObject({ kind: z.literal("calendar"), rule: ScheduleRule, zone: z.string() }),
]);
