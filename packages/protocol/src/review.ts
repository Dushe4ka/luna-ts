import { z } from "zod";

export const IsolatedSession = z.object({
  id: z.string().min(1),
  workdir: z.string().min(1),
  projectRoot: z.string().min(1),
});
export type IsolatedSession = z.output<typeof IsolatedSession>;

export const ReviewFile = z.object({
  path: z.string(),
  status: z.string(),
  diff: z.string(),
  binary: z.boolean(),
  truncated: z.boolean(),
});
export type ReviewFile = z.output<typeof ReviewFile>;
export const Review = z.object({
  branch: z.string(),
  isolated: z.boolean(),
  files: z.array(ReviewFile),
  revision: z.string(),
  canPr: z.boolean(),
  prUrl: z.string().optional(),
  prTarget: z.string().optional(),
  baseBranch: z.string().optional(),
  commits: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
export type Review = z.output<typeof Review>;

const text = z.string().refine((s) => !s.includes("\0"));
const revision = z.string().min(1).max(256);
export const ReviewAction = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("commit"),
    message: z.string().trim().min(1).max(8192).pipe(text),
    paths: z.array(z.string().min(1).max(4096).pipe(text)).min(1).max(1000),
    revision,
  }),
  z.strictObject({
    action: z.literal("pr"),
    title: z.string().trim().min(1).max(256).pipe(text),
    body: z.string().max(65536).pipe(text),
    revision,
  }),
]);
export type ReviewAction = z.output<typeof ReviewAction>;
