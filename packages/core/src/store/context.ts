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
/** Результат вызова, прерванного отменой хода (Python `_fill_cancelled`). */
export const CANCELLED_RESULT_TEXT = "cancelled by the user";
/** Результат вызова без записи результата в журнале (Python `patch_dangling`). */
export const DANGLING_RESULT_TEXT = "cancelled: the call did not finish";

/** Видимое сообщение журнала с его позицией и ходом (Python `Entry`). */
export interface ContextEntry {
  seq: number;
  turnId: string | null;
  message: Message;
}

/** Разбор журнала (Python `Session._scan`). */
export interface Scan {
  entries: ContextEntry[];
  /** Последняя сводка компакции. */
  summary: string | null;
  /** Сообщения с `seq <= cut` заменены сводкой. */
  cut: number;
  /** Ходы, скрытые `rewound` (и не возвращённые `restored`). */
  hidden: Set<string>;
  /** Отменённые ходы, которые ещё можно вернуть, старые первыми. */
  redo: string[];
}

/** Python `Session._scan`: сообщения, сводка, отсечка, скрытые ходы и стек повтора. */
export function scanRecords(records: readonly EventRecord[]): Scan {
  const entries: ContextEntry[] = [];
  let summary: string | null = null;
  let cut = 0;
  const hidden = new Set<string>();
  let redo: string[] = [];
  let turn: string | null = null;
  for (const r of records) {
    if (r.type === "turn_started") {
      turn = r.payload.turn_id as string;
      redo = [];
    } else if (MESSAGE_TYPES.has(r.type)) {
      entries.push({ seq: r.seq, turnId: turn, message: Message.parse(r.payload.message) });
    } else if (r.type === "compacted") {
      summary = r.payload.summary as string;
      cut = Number(r.payload.upto_seq);
    } else if (r.type === "rewound") {
      const id = r.payload.turn_id as string;
      hidden.add(id);
      redo.push(id);
    } else if (r.type === "restored") {
      const id = r.payload.turn_id as string;
      hidden.delete(id);
      if (redo.length > 0 && redo.at(-1) === id) redo.pop();
    }
  }
  return { entries, summary, cut, hidden, redo };
}

const visible = ({ entries, cut, hidden }: Scan): ContextEntry[] =>
  entries.filter((e) => e.seq > cut && (e.turnId === null || !hidden.has(e.turnId)));

/** Видимые сообщения (после компакции и отмен) с позициями (Python `Session.entries`). */
export function contextEntries(records: readonly EventRecord[]): ContextEntry[] {
  return visible(scanRecords(records));
}

export function summaryMessage(summary: string): Message {
  return userMessage(`<summary of the earlier conversation>\n${summary}\n</summary>`);
}

/** Контекст модели: сводка (если была компакция), затем видимые сообщения, вызовы закрыты. */
export function buildContext(records: readonly EventRecord[]): Message[] {
  const scan = scanRecords(records);
  const out = scan.summary ? [summaryMessage(scan.summary)] : [];
  out.push(...visible(scan).map((e) => e.message));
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
    const missing = calls
      .filter((c) => !answered.has(c.id))
      .map((c) => cancelledResult(c, DANGLING_RESULT_TEXT));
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

/** Результат-ошибка для вызова, который не дошёл до конца. */
export function cancelledResult(
  call: ToolCallBlock,
  text: string = CANCELLED_RESULT_TEXT,
): ToolResultBlock {
  return {
    type: "tool_result",
    call_id: call.id,
    content: [{ type: "text", text }],
    is_error: true,
    name: call.name,
  };
}
