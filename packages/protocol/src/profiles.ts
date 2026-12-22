import { z } from "zod";

const token = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[^\p{Cc}]+$/u);
const refs = z
  .array(token)
  .max(64)
  .refine((values) => new Set(values).size === values.length);
const avatar = z.number().int().min(0).max(6).optional();
export const ProfileScope = z.enum(["builtin", "user", "project"]);
export const ProfileRef = z.strictObject({ scope: ProfileScope, id: token });
export const ComponentRef = z.strictObject({
  scope: ProfileScope,
  kind: z.enum(["skill", "mcp"]),
  name: token,
});
export const ProfileSpec = z.strictObject({
  name: token.max(80),
  avatar,
  instructions: z.string().max(8000),
  target: z.union([z.literal("inherit"), z.strictObject({ provider: token, model: token })]),
  capabilities: z
    .array(z.enum(["read", "write", "shell", "canvas"]))
    .max(4)
    .refine((values) => new Set(values).size === values.length),
  components: z
    .array(ComponentRef)
    .max(128)
    .refine(
      (values) =>
        new Set(values.map((v) => JSON.stringify([v.kind, v.scope, v.name]))).size ===
          values.length &&
        ["skill", "mcp"].every((kind) => values.filter((v) => v.kind === kind).length <= 64),
    ),
  plugins: refs,
  delegates: refs,
  assignments: z
    .array(ProfileRef)
    .max(64)
    .refine(
      (values) =>
        new Set(values.map((r) => JSON.stringify([r.scope, r.id]))).size === values.length,
    )
    .optional(),
});
export const ProfileRecord = z.strictObject({
  ref: ProfileRef,
  revision: token,
  spec: ProfileSpec,
});
export const ProfileChoice = z.strictObject({ ref: ProfileRef, revision: token, reviewId: token });
export const ProfileCard = z.strictObject({
  record: ProfileRecord,
  recipients: z.array(
    z.strictObject({
      role: z.string(),
      provider: z.string(),
      model: z.string(),
      address: z.string(),
    }),
  ),
  available: z.array(ComponentRef),
  missing: z.array(z.string()),
  blocked: z.array(z.string()),
  reviewId: token,
});
export const ProfileCatalog = z.strictObject({
  cards: z.array(ProfileCard),
  assignable: z
    .array(
      z.strictObject({
        ref: ProfileRef,
        name: token.max(80),
        key: token,
        rights: z.array(z.string()),
        issue: z.string().optional(),
      }),
    )
    .optional(),
  components: z.array(ComponentRef.extend({ issue: z.string().optional() })),
  delegates: z.array(z.string()),
  providers: z.array(z.strictObject({ provider: z.string(), model: z.string() })),
});
export const ProfileEdit = z.strictObject({
  scope: z.enum(["user", "project"]),
  spec: ProfileSpec,
  previous: z.strictObject({ id: token, revision: token }).optional(),
});
export const ProfileBinding = z.strictObject({
  version: z.literal(1),
  record: ProfileRecord,
  reviewId: token,
});
export const LeadProfile = ProfileChoice.extend({
  recipients: ProfileCard.shape.recipients.optional(),
  name: token.max(80),
  avatar,
  status: z.enum(["ready", "changed", "removed", "blocked"]),
});
export const PortableProfile = z.strictObject({
  format: z.literal("luna-profile"),
  version: z.literal(1),
  spec: ProfileSpec,
});
export type ProfileScope = z.output<typeof ProfileScope>;
export type ProfileRef = z.output<typeof ProfileRef>;
export type ComponentRef = z.output<typeof ComponentRef>;
export type ProfileSpec = z.output<typeof ProfileSpec>;
export type ProfileRecord = z.output<typeof ProfileRecord>;
export type ProfileChoice = z.output<typeof ProfileChoice>;
export type ProfileCard = z.output<typeof ProfileCard>;
export type ProfileCatalog = z.output<typeof ProfileCatalog>;
export type ProfileEdit = z.output<typeof ProfileEdit>;
export type ProfileBinding = z.output<typeof ProfileBinding>;
export type LeadProfile = z.output<typeof LeadProfile>;
export type PortableProfile = z.output<typeof PortableProfile>;
export const ProfileApply = z.strictObject({
  choice: ProfileChoice,
  expected: ProfileChoice.shape.reviewId.nullable(),
  confirmHistory: z.boolean().optional(),
});
export const ProfilePreview = z.strictObject({
  spec: ProfileSpec,
  previous: ProfileRef.extend({ revision: ProfileRecord.shape.revision }).optional(),
});

const text = z.string().trim().min(1);
export const AssignmentParams = z.strictObject({
  key: text.max(256),
  goal: text.max(4000).nullish(),
  done: text.max(1000).nullish(),
  materials: z.array(text.max(500)).max(16).nullish(),
  name: text
    .max(80)
    .regex(/^[^\p{Cc}]+$/u)
    .nullish(),
  instructions: text.max(4000).nullish(),
});
