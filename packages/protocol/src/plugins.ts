import { z } from "zod";
import { ProfileRef } from "./profiles.ts";

const label = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[^\p{Cc}]+$/u);
const scope = z.enum(["project", "user"]);
const path = z
  .string()
  .min(1)
  .max(2048)
  .refine(
    (s) =>
      s.trim() === s &&
      !/[\\:\p{Cc}]/u.test(s) &&
      s.split("/").every((p) => p !== "" && p !== "." && p !== ".."),
  );
const fields = z.record(label, z.string().max(8192));
export const PluginFormat = z.enum(["portable", "codex", "claude", "skill", "mcp"]);
export const PluginPart = z
  .strictObject({
    kind: z.enum(["skill", "mcp", "unsupported"]),
    name: label,
    path: path.optional(),
    description: z.string().max(4096).optional(),
    requiresParts: z.array(label).max(128).optional(),
    connectionId: label.optional(),
    fingerprint: label.optional(),
    issue: z.string().max(2048).optional(),
    server: z
      .strictObject({
        type: z.enum(["stdio", "http"]),
        command: label.optional(),
        args: z.array(z.string().max(8192)).max(256).optional(),
        cwd: z.string().max(2048).optional(),
        url: z.string().max(4096).optional(),
        oauth: z.boolean().optional(),
        env: fields.optional(),
        headers: fields.optional(),
      })
      .optional(),
  })
  .refine(({ kind, path: file, server: s, fingerprint }) => {
    if (kind === "skill") return !!file && !s && !fingerprint;
    if (kind === "unsupported") return !s && !fingerprint;
    if (!s || file) return false;
    if (s.type === "stdio") {
      const valid = (p: string) => path.safeParse(p.replace(/^\.\//, "")).success;
      return (
        !fingerprint &&
        !!s.command &&
        valid(s.command) &&
        (!s.cwd || s.cwd === "." || valid(s.cwd)) &&
        s.url === undefined &&
        !s.headers &&
        s.oauth === undefined &&
        Object.entries(s.env ?? {}).every(
          ([k, v]) =>
            /^(LANG|LC_ALL|LOG_LEVEL|NODE_ENV|NO_COLOR|TZ)$/.test(k) && /^[\w./+-]{1,64}$/.test(v),
        )
      );
    }
    if (!s.url || s.command !== undefined || s.args || s.env || s.cwd !== undefined) return false;
    try {
      const u = new URL(s.url);
      return (
        /^https?:$/.test(u.protocol) &&
        !u.username &&
        !u.password &&
        !u.hash &&
        !u.search &&
        Object.entries(s.headers ?? {}).every(
          ([k, v]) =>
            /^(accept|content-type|accept-language)$/i.test(k) && /^[\w.*+ ,;=/-]{1,128}$/.test(v),
        )
      );
    } catch {
      return false;
    }
  });
export const PackageManifest = z.strictObject({
  format: PluginFormat,
  name: label,
  version: label,
  description: z.string().max(4096),
  parts: z.array(PluginPart).max(256),
  issues: z.array(z.string().max(2048)).max(256),
});
export const PluginSource = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("review"), reviewId: label, name: label, probeId: label }),
  z.strictObject({ kind: z.enum(["folder", "zip", "catalog", "mcp"]), ticket: label }),
  z.strictObject({
    kind: z.literal("direct"),
    name: label,
    url: z.string().max(4096),
    oauth: z.boolean(),
    probeId: label.optional(),
  }),
  z.strictObject({ kind: z.literal("remote"), url: z.string().max(4096), index: z.boolean() }),
  z.strictObject({ kind: z.literal("entry"), id: label }),
]);
export const PluginCard = PackageManifest.extend({
  curated: label.optional(),
  id: label,
  origin: label,
  scope,
  revision: label,
  installed: z.boolean(),
  enabled: z.boolean().default(false),
  favorite: z.boolean().default(false),
  rollback: z.boolean().default(false),
  update: label.optional(),
  updateEntry: label.optional(),
  remoteUrl: z.string().max(4096).optional(),
  hasOtherGrants: z.boolean().optional(),
  profiles: z.array(ProfileRef).default([]),
});
export const ImportReview = PackageManifest.extend({
  reviewId: label,
  origin: label,
  scope,
  revision: label,
  expiresAt: z.number().int(),
  replacement: label.optional(),
});
export const PluginInspect = z.strictObject({
  source: PluginSource,
  scope,
  hint: PluginFormat.optional(),
  replaceId: label.optional(),
});
const parts = z
  .array(label)
  .nonempty()
  .max(128)
  .refine((a) => new Set(a).size === a.length);
const ref = { confirmation: label.optional(), id: label, expectedRevision: label };
export const PluginAction = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("install"),
    confirmation: label.optional(),
    reviewId: label,
    parts,
  }),
  z.strictObject({ action: z.literal("enable"), ...ref, profile: ProfileRef }),
  z.strictObject({ action: z.literal("disable"), ...ref, profile: ProfileRef.optional() }),
  z.strictObject({ action: z.literal("favorite"), ...ref, value: z.boolean() }),
  z.strictObject({ action: z.literal("rollback"), ...ref }),
  z.strictObject({ action: z.literal("remove"), ...ref }),
]);
export const PluginPage = z.strictObject({
  items: z.array(PluginCard).max(100),
  next: z.number().int().nonnegative().optional(),
  total: z.number().int().nonnegative(),
  mode: z.enum(["local", "intranet", "online"]),
  sources: z.array(z.strictObject({ id: label, name: label })),
});
export const PluginChange = z.strictObject({
  confirmation: label.optional(),
  message: z.string(),
  profiles: z.array(ProfileRef),
  issues: z.array(z.string()),
});
export const partId = (p: PluginPart) => p.kind + ":" + p.name;
export type PluginFormat = z.output<typeof PluginFormat>;
export type PluginPart = z.output<typeof PluginPart>;
export type PackageManifest = z.output<typeof PackageManifest>;
export type PluginSource = z.output<typeof PluginSource>;
export type PluginCard = z.output<typeof PluginCard>;
export type ImportReview = z.output<typeof ImportReview>;
export type PluginInspect = z.output<typeof PluginInspect>;
export type PluginAction = z.output<typeof PluginAction>;
export type PluginPage = z.output<typeof PluginPage>;
export type PluginChange = z.output<typeof PluginChange>;

export const PluginRefresh = z.union([
  z.strictObject({ id: label }),
  z.strictObject({ ticket: label }),
  z.strictObject({ url: z.string().max(4096) }),
]);
export const ProbeRequest = z
  .strictObject({
    name: z
      .string()
      .refine((s) => s === s.trim())
      .pipe(label),
    url: z.string().max(4096),
    oauth: z.boolean(),
    token: z
      .string()
      .min(1)
      .max(8192)
      .regex(/^[A-Za-z0-9._~+/-]+=*$/)
      .optional(),
    packageId: label.optional(),
    draftId: label.optional(),
    login: z.boolean().optional(),
    logout: z.boolean().optional(),
    scope,
  })
  .refine((v) => !(v.login && v.logout) && !(v.packageId && v.draftId))
  .refine((v) => v.token === undefined || (!v.oauth && !v.logout));
export const ProbeResult = z.strictObject({
  status: z.enum(["connected", "needs_login", "denied", "failed"]),
  tools: z.array(label).max(512),
  message: z.string().max(512).optional(),
  probeId: label.optional(),
  fingerprint: label.optional(),
});
export type ProbeRequest = z.infer<typeof ProbeRequest>;
export type ProbeResult = z.infer<typeof ProbeResult>;
export type PluginRefresh = z.infer<typeof PluginRefresh>;
export const PluginCatalogIndex = z
  .strictObject({
    version: z.literal(1),
    name: label.optional(),
    entries: z
      .array(
        z.strictObject({
          id: label,
          name: label,
          version: label,
          description: z.string().max(1024).optional(),
          path: path.refine((p) => /\.zip$/i.test(p) && !/[?#%]/.test(p)),
          sha256: z.string().regex(/^[a-f0-9]{64}$/),
          platforms: z.array(label).max(24).optional(),
        }),
      )
      .max(5000),
  })
  .refine(({ entries }) => new Set(entries.map((e) => e.id)).size === entries.length);
export type PluginCatalogIndex = z.infer<typeof PluginCatalogIndex>;
