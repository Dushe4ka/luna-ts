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
  builtins: z
    .array(
      ExtensionItem.omit({ scope: true, revision: true }).extend({
        title: z.string(),
        programStatus: z.enum(["found", "missing"]).optional(),
        configurable: z.boolean().optional(),
        configured: z.boolean().optional(),
        description: z.string(),
      }),
    )
    .optional(),
  offline: z.boolean(),
});
export type ExtensionList = z.output<typeof ExtensionList>;

export const ExtensionChange = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("builtin"), kind, name, enabled: z.boolean() }),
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

const skillRef = {
  scope: z.enum(["builtin", "user", "project"]),
  name: z
    .string()
    .min(1)
    .max(255)
    .refine((n) => !/[\\/:\0]/.test(n) && n !== "." && n !== ".."),
};
export const SkillOperation = z.discriminatedUnion("action", [
  z.strictObject({ ...skillRef, action: z.literal("read") }),
  z.strictObject({
    ...skillRef,
    action: z.literal("save"),
    revision,
    body: z
      .string()
      .max(100000)
      .refine((s) => !!s.trim() && !s.includes("\0")),
  }),
  z.strictObject({
    ...skillRef,
    action: z.literal("reset"),
    scope: z.literal("builtin"),
    revision,
  }),
]);
export type SkillOperation = z.output<typeof SkillOperation>;
export const SkillDocument = z.object({ body: z.string(), revision, customized: z.boolean() });
export type SkillDocument = z.output<typeof SkillDocument>;

// Профиль подключения существует только в сборке с дополнительным сервером.
// Значение секрета разрешено только во входящем запросе.
const serviceFields = {
  url: z
    .string()
    .trim()
    .min(1)
    .max(2048)
    .refine((text) => {
      try {
        const url = new URL(text);
        return (
          url.protocol === "https:" &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash &&
          !/[\s\\\0]/.test(text)
        );
      } catch {
        return false;
      }
    }),
  auth: z.enum(["password", "token", "cookie", "none"]),
  user: z
    .string()
    .trim()
    .max(256)
    .regex(/^[^\r\n\0]*$/),
  verify: z.boolean(),
  ca: z
    .string()
    .trim()
    .max(4096)
    .regex(/^[^\r\n\0]*$/),
  timeout: z.number().int().min(1).max(600),
};
export const ServiceFields = z.strictObject(serviceFields);
export type ServiceFields = z.output<typeof ServiceFields>;
export const ServiceState = ServiceFields.extend({
  unreadable: z.boolean().optional(),
  saved: z.boolean(),
  revision: z.string(),
  hasSecret: z.boolean(),
});
export type ServiceState = z.output<typeof ServiceState>;
export const ServiceProfile = ServiceFields.extend({
  secret: z
    .string()
    .max(16384)
    .regex(/^[^\r\n\0]*$/),
});
export type ServiceProfile = z.output<typeof ServiceProfile>;
export const ServiceRequest = z.union([
  z.strictObject({ action: z.literal("read") }),
  z.strictObject({ action: z.literal("clear"), revision: z.string() }),
  ServiceProfile.extend({ action: z.enum(["save", "test"]), revision: z.string() }),
]);
export type ServiceRequest = z.output<typeof ServiceRequest>;
export function sameService(a: ServiceFields, b: ServiceFields) {
  return (
    a.url === b.url &&
    a.auth === b.auth &&
    a.user === b.user &&
    a.verify === b.verify &&
    a.ca === b.ca
  );
}
