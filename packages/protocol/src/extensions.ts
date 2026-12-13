import { z } from "zod";

const scope = z.enum(["user", "project"]);
const kind = z.enum(["skill", "mcp"]);
const name = z.string().min(1);
const value = z
  .string()
  .trim()
  .min(1)
  .max(8192)
  .refine((s) => !/[\r\n]/.test(s) && !s.includes("\0"));

const revision = z.string().regex(/^[a-f0-9]{64}$/);
const safeKey = (key: string) =>
  !["__proto__", "prototype", "constructor"].includes(key.toLowerCase());
const variable = z
  .string()
  .max(128)
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
  .refine(safeKey);
const argument = z
  .string()
  .max(8192)
  .refine((s) => !/[\r\n]/.test(s) && !s.includes("\0"));
const reservedHeaders = new Set([
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "upgrade",
  "trailer",
  "te",
  "expect",
  "proxy-authorization",
  "proxy-connection",
  "keep-alive",
]);

/** В ответ не попадают команды, адреса, переменные окружения и сообщения процессов. */
export const ExtensionItem = z.object({
  kind,
  scope,
  name,
  revision: revision.optional(),
  enabled: z.boolean(),
  shadowed: z.boolean(),
  status: z.enum(["connected", "error", "offline", "pending"]).optional(),
});
export type ExtensionItem = z.output<typeof ExtensionItem>;

export const ExtensionList = z.object({
  items: z.array(ExtensionItem),
  offline: z.boolean(),
});
export type ExtensionList = z.output<typeof ExtensionList>;

export const ExtensionChange = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("toggle"), scope, kind, name, enabled: z.boolean() }),
  z
    .strictObject({
      action: z.literal("connect"),
      scope,
      name: z.string().trim().min(1).max(128),
      mode: z.enum(["command", "fastmcp", "url"]),
      value,
      args: z.array(argument).max(256).optional(),
      // z.record отбрасывает __proto__ при разборе, проверяем исходные ключи.
      refs: z
        .unknown()
        .refine((raw) => !raw || typeof raw !== "object" || Object.keys(raw).every(safeKey))
        .pipe(z.record(z.string().max(128), variable))
        .optional(),
      replaceRevision: revision.optional(),
    })
    .refine(({ mode, args, refs }) => {
      if (mode === "url" && args !== undefined) return false;
      const keys = Object.keys(refs ?? {});
      if (keys.length > 64 || new Set(keys.map((k) => k.toLowerCase())).size !== keys.length)
        return false;
      return keys.every((key) =>
        mode === "url"
          ? /^[a-zA-Z0-9_-]+$/.test(key) && !reservedHeaders.has(key.toLowerCase())
          : variable.safeParse(key).success,
      );
    }),
  z.strictObject({ action: z.literal("install"), scope, value }),
]);
export type ExtensionChange = z.output<typeof ExtensionChange>;
