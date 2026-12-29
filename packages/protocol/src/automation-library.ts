import { z } from "zod";
import { AutomationDependency, AutomationGraph } from "./automation.ts";
import { AutomationId } from "./automation-values.ts";

export const BlockRef = AutomationDependency.extend({ digest: z.string().regex(/^[a-f0-9]{64}$/) });
export type BlockRef = z.output<typeof BlockRef>;
export const BlockMetadata = z.strictObject({
  name: z.string().trim().min(1).max(240),
  description: z.string().max(8192),
  icon: z.string().max(128),
  category: z.string().trim().min(1).max(128),
  favorite: z.boolean(),
  scope: z.enum(["project", "global"]),
});
export type BlockMetadata = z.output<typeof BlockMetadata>;
const ports = z
  .array(z.strictObject({ name: AutomationId, nodeId: AutomationId, port: AutomationId }))
  .max(512)
  .refine((p) => new Set(p.map((x) => x.name)).size === p.length);
export const BlockDraft = BlockMetadata.extend({
  inputs: ports,
  outputs: ports,
  dependencies: z
    .array(BlockRef)
    .max(256)
    .refine((d) => new Set(d.map((x) => x.blockId)).size === d.length),
  source: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("graph"), graph: AutomationGraph }),
    z.strictObject({ kind: z.literal("description") }),
    z.strictObject({
      kind: z.literal("code"),
      language: z.enum(["javascript", "python"]),
      code: z.string().min(1).max(262144),
    }),
  ]),
}).refine((d) => {
  if (d.source.kind !== "graph")
    return (
      !d.inputs.length &&
      !d.outputs.length &&
      (d.source.kind !== "description" || !!d.description.trim())
    );
  const { nodes, edges } = d.source.graph;
  const ids = new Set(nodes.map((n) => n.nodeId));
  return (
    ids.size > 0 &&
    ids.size === nodes.length &&
    edges.every((e) => ids.has(e.from.nodeId) && ids.has(e.to.nodeId)) &&
    [...d.inputs, ...d.outputs].every((p) => ids.has(p.nodeId)) &&
    nodes.every((n) => {
      if (n.type.startsWith("block.")) {
        return d.dependencies.some(
          (r) => n.type === `block.${r.blockId}.${r.digest}` && r.version === n.version,
        );
      }
      if (n.type !== "block") return true;
      return d.dependencies.some(
        (r) =>
          r.blockId === n.config.blockId &&
          r.version === n.version &&
          r.version === n.config.version &&
          r.digest === n.config.digest,
      );
    })
  );
});
export type BlockDraft = z.output<typeof BlockDraft>;
export const LocalBlockManifest = z.strictObject({
  format: z.literal(1),
  draft: BlockDraft,
  digest: BlockRef.shape.digest,
});

/** Every selected draft must still match the version shown at confirmation. */
export const BlockUpgrade = z
  .strictObject({
    ref: BlockRef,
    confirmed: z.literal(true),
    requestId: AutomationId,
    automationIds: z.array(AutomationId).min(1).max(100),
    revisions: z
      .array(
        z.strictObject({
          automationId: AutomationId,
          expectedRevision: z.int().positive(),
          expectedDraftId: AutomationId.nullable(),
          expectedDraftRevision: z.int().nonnegative(),
        }),
      )
      .min(1)
      .max(100),
  })
  .refine(
    ({ automationIds, revisions }) =>
      new Set(automationIds).size === automationIds.length &&
      automationIds.length === revisions.length &&
      automationIds.every((id, i) => id === revisions[i]?.automationId) &&
      revisions.every((r) => (r.expectedDraftId === null) === (r.expectedDraftRevision === 0)),
  );
export type BlockUpgrade = z.output<typeof BlockUpgrade>;
