import {
  Message,
  type ToolCallBlock,
  type ToolResultBlock,
  toolCalls,
  toolResultsMessage,
} from "@luna/protocol";
import type { EventRecord } from "./eventlog.ts";

const MESSAGE_TYPES: ReadonlySet<string> = new Set(["user", "assistant", "tool_results"]);
export const CANCELLED_RESULT_TEXT = "cancelled by the user";

/** Контекст модели из журнала. Компакция и rewind добавятся в фазе 3. */
export function buildContext(records: readonly EventRecord[]): Message[] {
  const messages = records
    .filter((r) => MESSAGE_TYPES.has(r.type))
    .map((r) => Message.parse(r.payload.message));
  return patchDangling(messages);
}

/** Закрывает tool calls без результатов (краш или отмена) результатом «cancelled». */
export function patchDangling(messages: readonly Message[]): Message[] {
  const out: Message[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i] as Message;
    out.push(message);
    const calls = message.role === "assistant" ? toolCalls(message) : [];
    if (calls.length === 0) continue;
    const next = messages[i + 1];
    const answered = new Set(
      next?.role === "tool"
        ? next.content.flatMap((b) => (b.type === "tool_result" ? [b.call_id] : []))
        : [],
    );
    const missing = calls.filter((c) => !answered.has(c.id)).map(cancelledResult);
    if (missing.length === 0) continue;
    if (next?.role === "tool") {
      out.push({ ...next, content: [...next.content, ...missing] });
      i++;
    } else {
      out.push(toolResultsMessage(missing));
    }
  }
  return out;
}

export function cancelledResult(call: ToolCallBlock): ToolResultBlock {
  return {
    type: "tool_result",
    call_id: call.id,
    content: [{ type: "text", text: CANCELLED_RESULT_TEXT }],
    is_error: true,
    name: call.name,
  };
}
