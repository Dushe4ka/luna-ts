import { z } from "zod";
import { JsonObject } from "./util.ts";

const mode = z.enum(["queue", "interrupt"]);
const id = z.int().positive();
const clients = ["desktop", "orb", "tui"] as const;

/** В снимке видны текст и число вложений, сами вложения остаются у сервера. */
export const QueueItem = z.object({
  id,
  content: z.string(),
  source: z.enum([...clients, "telegram"]),
  attachments: z.int().nonnegative(),
  now: z.boolean(),
});
export type QueueItem = z.output<typeof QueueItem>;

export const MessageQueue = z.object({
  sessionId: z.string(),
  mode,
  paused: z.boolean(),
  items: z.array(QueueItem),
  reason: z.string().optional(),
});
export type MessageQueue = z.output<typeof MessageQueue>;

/** Сохраняем исходное тело /messages со всеми полями вложений. Текст может быть пустым. */
const messageBody = JsonObject.refine(
  (body) =>
    typeof body.workdir === "string" && body.workdir.length > 0 && typeof body.content === "string",
);

export const QueueAction = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("send"),
    requestId: z.string().min(1).max(256),
    source: z.enum(clients),
    now: z.boolean().optional(),
    /** Режим на момент нажатия. Не прерывать ход при устаревшем состоянии клиента. */
    expectedMode: mode.optional(),
    body: messageBody,
  }),
  z.strictObject({
    action: z.literal("edit"),
    id,
    content: z.string().refine((text) => text.trim().length > 0),
  }),
  z.strictObject({ action: z.enum(["remove", "now"]), id }),
  z.strictObject({ action: z.enum(["pause", "resume", "clear"]) }),
  z.strictObject({ action: z.literal("mode"), mode }),
]);
export type QueueAction = z.output<typeof QueueAction>;
