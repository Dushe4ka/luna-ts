import {
  Message,
  type ToolCallBlock,
  type ToolResultBlock,
  toolCalls,
  toolResultsMessage,
  userMessage,
} from "@luna/protocol";
import type { EventRecord } from "./eventlog.ts";

const MESSAGE_TYPES: ReadonlySet<string> = new Set(["user", "assistant", "tool_results"]);
export const CANCELLED_RESULT_TEXT = "cancelled by the user";

/** Видимое сообщение журнала с его позицией и ходом (Python `Entry`). */
export interface ContextEntry {
  seq: number;
  turnId: string | null;
  message: Message;
}

interface Scan {
  entries: ContextEntry[];
  summary: string | null;
  cut: number;
}

/** Python `Session._scan`: сообщения, последняя сводка и её отсечка. Rewind — в фазе 3c. */
function scan(records: readonly EventRecord[]): Scan {
  const entries: ContextEntry[] = [];
  let summary: string | null = null;
  let cut = 0;
  let turn: string | null = null;
  for (const r of records) {
    if (r.type === "turn_started") turn = r.payload.turn_id as string;
    else if (MESSAGE_TYPES.has(r.type)) {
      entries.push({ seq: r.seq, turnId: turn, message: Message.parse(r.payload.message) });
    } else if (r.type === "compacted") {
      summary = r.payload.summary as string;
      cut = Number(r.payload.upto_seq);
    }
  }
  return { entries, summary, cut };
}

/** Видимые сообщения (после компакции) с позициями (Python `Session.entries`). */
export function contextEntries(records: readonly EventRecord[]): ContextEntry[] {
  const { entries, cut } = scan(records);
  return entries.filter((e) => e.seq > cut);
}

/** Контекст модели: сводка (если была компакция), затем видимые сообщения, вызовы закрыты. */
export function buildContext(records: readonly EventRecord[]): Message[] {
  const { entries, summary, cut } = scan(records);
  const out = summary
    ? [userMessage(`<summary of the earlier conversation>\n${summary}\n</summary>`)]
    : [];
  for (const e of entries) if (e.seq > cut) out.push(e.message);
  return patchDangling(out);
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
