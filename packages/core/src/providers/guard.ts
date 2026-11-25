import { ProviderError } from "../errors.ts";
import { malformed } from "./retry.ts";
import type { ModelEvent } from "./types.ts";

/** Почему у события неверные типы полей, или null, если оно в порядке. */
function problem(event: ModelEvent, opened: Set<number>): string | null {
  switch (event.type) {
    case "text_delta":
      return typeof event.text === "string" ? null : `text is ${typeof event.text}, not string`;
    case "thinking_delta":
      return typeof event.text === "string" &&
        (event.signature === undefined || typeof event.signature === "string")
        ? null
        : "thinking text/signature is not a string";
    case "tool_call_start":
      if (!Number.isInteger(event.index)) return "tool call index is not an integer";
      if (typeof event.id !== "string" || typeof event.name !== "string")
        return "tool call id/name is not a string";
      opened.add(event.index);
      return null;
    case "tool_call_delta":
      if (typeof event.argsJson !== "string") return "tool call arguments are not a string";
      return opened.has(event.index)
        ? null
        : `arguments for tool call ${event.index}, which never started`;
    case "usage":
    case "stop":
      return null;
    default: {
      const unknown: never = event;
      return `unknown event type ${String((unknown as { type?: unknown }).type)}`;
    }
  }
}

/**
 * Пропускает события адаптера, превращая всё неожиданное в ProviderError("server"):
 * исключение разбора (TypeError, SyntaxError…), поле не того типа, дельту несуществующего
 * вызова. Отмена хода и уже классифицированные ProviderError проходят как есть.
 */
export async function* guardStream(
  events: AsyncIterable<ModelEvent>,
  signal: AbortSignal,
): AsyncGenerator<ModelEvent> {
  const opened = new Set<number>();
  try {
    for await (const event of events) {
      const why = problem(event, opened);
      if (why !== null) throw malformed(why);
      yield event;
    }
  } catch (err) {
    if (err instanceof ProviderError || signal.aborted) throw err;
    const name = err instanceof Error ? err.name : typeof err;
    const message = err instanceof Error ? err.message : String(err);
    throw malformed(`${name}: ${message}`);
  }
}
