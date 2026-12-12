import { z } from "zod";
import { JsonObject } from "./util.ts";

/** Повышается при несовместимом изменении JSON-формы сообщений. */
export const MESSAGE_SCHEMA_VERSION = 1;

export const TextBlock = z.object({ type: z.literal("text"), text: z.string() });
export const ThinkingBlock = z.object({
  type: z.literal("thinking"),
  text: z.string(),
  signature: z.string().nullable().default(null),
  provider: z.string().nullable().default(null),
});
export const ImageBlock = z.object({
  type: z.literal("image"),
  media_type: z.string(),
  data: z.string(),
});
export const ToolCallBlock = z.object({
  type: z.literal("tool_call"),
  id: z.string(),
  name: z.string(),
  args: JsonObject,
  extra: JsonObject.default({}),
});
export const ResultPart = z.discriminatedUnion("type", [TextBlock, ImageBlock]);
export const ToolResultBlock = z.object({
  type: z.literal("tool_result"),
  run_id: z.string().optional(),
  call_id: z.string(),
  content: z.array(ResultPart),
  is_error: z.boolean().default(false),
  name: z.string().default(""),
});
export const Block = z.discriminatedUnion("type", [
  TextBlock,
  ThinkingBlock,
  ImageBlock,
  ToolCallBlock,
  ToolResultBlock,
]);
export const Role = z.enum(["user", "assistant", "tool"]);
export const Message = z.object({
  v: z.literal(MESSAGE_SCHEMA_VERSION).default(MESSAGE_SCHEMA_VERSION),
  role: Role,
  content: z.array(Block),
});

export type TextBlock = z.output<typeof TextBlock>;
export type ThinkingBlock = z.output<typeof ThinkingBlock>;
export type ImageBlock = z.output<typeof ImageBlock>;
export type ToolCallBlock = z.output<typeof ToolCallBlock>;
export type ResultPart = z.output<typeof ResultPart>;
export type ToolResultBlock = z.output<typeof ToolResultBlock>;
export type Block = z.output<typeof Block>;
export type Role = z.output<typeof Role>;
export type Message = z.output<typeof Message>;

export const text = (value: string): TextBlock => ({ type: "text", text: value });

export function userMessage(value: string, images: readonly ImageBlock[] = []): Message {
  const content: Block[] = value ? [text(value)] : [];
  content.push(...images);
  return { v: MESSAGE_SCHEMA_VERSION, role: "user", content };
}

export function assistantMessage(blocks: readonly Block[]): Message {
  return { v: MESSAGE_SCHEMA_VERSION, role: "assistant", content: [...blocks] };
}

export function toolResultsMessage(results: readonly ToolResultBlock[]): Message {
  return { v: MESSAGE_SCHEMA_VERSION, role: "tool", content: [...results] };
}

/** Текст сообщения без reasoning. */
export function messageText(message: Message): string {
  return message.content
    .filter((b): b is TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
}

export function toolCalls(message: Message): ToolCallBlock[] {
  return message.content.filter((b): b is ToolCallBlock => b.type === "tool_call");
}

export function resultText(result: ToolResultBlock): string {
  return result.content
    .filter((p): p is TextBlock => p.type === "text")
    .map((p) => p.text)
    .join("");
}
