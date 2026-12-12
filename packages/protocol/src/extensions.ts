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

/** В ответ не попадают команды, адреса, переменные окружения и сообщения процессов. */
export const ExtensionItem = z.object({
  kind,
  scope,
  name,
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
  z.strictObject({
    action: z.literal("connect"),
    scope,
    name: z.string().trim().min(1).max(128),
    mode: z.enum(["command", "fastmcp", "url"]),
    value,
  }),
  z.strictObject({ action: z.literal("install"), scope, value }),
]);
export type ExtensionChange = z.output<typeof ExtensionChange>;
