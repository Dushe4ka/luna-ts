import { z } from "zod";

const projectMode = z.enum(["all", "selected"]);
export const ChannelControl = z.enum(["limited", "session", "ask", "full"]);
export type ChannelControl = z.output<typeof ChannelControl>;
const projects = z.array(
  z.strictObject({
    path: z.string().min(1).max(4096),
    access: z.enum(["read", "edit"]),
    chats: z.boolean().optional(),
  }),
);

/** Host-only settings. A binding is an opaque generation, never a bot credential. */
export const ChannelStatus = z.strictObject({
  revision: z.string().optional(),
  state: z.enum(["closed", "off", "pairing", "confirm", "connected", "disabled", "error"]),
  bot: z.string().optional(),
  account: z.string().optional(),
  link: z.string().optional(),
  expiresAt: z.int().optional(),
  error: z.string().optional(),
  binding: z.string().optional(),
  /** GET и POST /channels?control=1. Без параметра сохраняется строгий ответ D9.1. */
  control: ChannelControl.optional(),
  projectMode: projectMode.optional(),
  projects,
  selected: z.string().optional(),
});
export type ChannelStatus = z.output<typeof ChannelStatus>;

const expectedRevision = z.string().min(1).max(128).optional();
export const ChannelChange = z.discriminatedUnion("action", [
  z.strictObject({
    expectedRevision,
    action: z.literal("setup"),
    token: z.string().trim().min(1).max(256),
  }),
  z.strictObject({
    expectedRevision,
    action: z.literal("confirm"),
    projectMode: projectMode.optional(),
    account: z.string().min(1).max(256),
  }),
  z.strictObject({
    expectedRevision,
    action: z.literal("control"),
    binding: z.string().min(1).max(256),
    control: ChannelControl,
  }),
  z.strictObject({
    expectedRevision,
    action: z.literal("projects"),
    projectMode: projectMode.optional(),
    binding: z.string().min(1).max(256),
    projects,
  }),
  z.strictObject({
    expectedRevision,
    action: z.enum(["enable", "disable", "unlink", "test", "pair"]),
  }),
]);
export type ChannelChange = z.output<typeof ChannelChange>;
