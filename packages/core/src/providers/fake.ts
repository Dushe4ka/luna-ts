import { assistantMessage, emptyUsage, type Message, toolCalls } from "@luna/protocol";
import type { ModelEvent, ModelRequest, Provider } from "./types.ts";

export type ScriptItem = Message | Array<ModelEvent | Error>;

/** Провайдер для тестов: каждый stream() отдаёт следующий элемент сценария. */
export class FakeProvider implements Provider {
  readonly name = "fake";
  readonly requests: ModelRequest[] = [];
  private readonly script: ScriptItem[];

  constructor(script: ScriptItem[]) {
    this.script = [...script];
  }

  static text(text: string): Message {
    return assistantMessage([{ type: "text", text }]);
  }

  static call(name: string, args: Record<string, unknown>, id?: string): Message {
    return assistantMessage([
      { type: "tool_call", id: id ?? `call_${name}`, name, args, extra: {} },
    ]);
  }

  async *stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
    this.requests.push(request);
    const item = this.script.shift();
    if (item === undefined) throw new Error("FakeProvider script exhausted");
    const events = Array.isArray(item) ? item : eventsFor(item);
    for (const event of events) {
      if (event instanceof Error) throw event;
      if (request.signal.aborted) throw request.signal.reason;
      yield event;
    }
  }
}

function eventsFor(message: Message): ModelEvent[] {
  const events: ModelEvent[] = [];
  let index = 0;
  for (const block of message.content) {
    if (block.type === "text") events.push({ type: "text_delta", text: block.text });
    else if (block.type === "thinking") {
      events.push({
        type: "thinking_delta",
        text: block.text,
        signature: block.signature ?? undefined,
      });
    } else if (block.type === "tool_call") {
      events.push({
        type: "tool_call_start",
        index,
        id: block.id,
        name: block.name,
        extra: block.extra,
      });
      events.push({ type: "tool_call_delta", index, argsJson: JSON.stringify(block.args) });
      index++;
    }
  }
  events.push({ type: "usage", usage: { ...emptyUsage(), input: 10, output: 5 } });
  events.push({ type: "stop", reason: toolCalls(message).length ? "tool_use" : "end" });
  return events;
}
