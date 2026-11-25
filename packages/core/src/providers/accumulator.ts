import {
  addUsage,
  assertNever,
  assistantMessage,
  type Block,
  emptyUsage,
  type Message,
  type Usage,
} from "@luna/protocol";
import { malformed } from "./retry.ts";
import type { ModelEvent, StopReason } from "./types.ts";

type Segment =
  | { kind: "text"; parts: string[] }
  | { kind: "thinking"; parts: string[]; signature: string | null }
  | { kind: "call"; id: string; name: string; args: string[]; extra: Record<string, unknown> };

/** Собирает события модели в сообщение ассистента, сохраняя порядок блоков. */
export class StreamAccumulator {
  usage: Usage = emptyUsage();
  stopReason: StopReason = "end";
  private readonly segments: Segment[] = [];
  private readonly calls = new Map<number, Extract<Segment, { kind: "call" }>>();

  constructor(private readonly providerName: string) {}

  feed(event: ModelEvent): void {
    const last = this.segments.at(-1);
    switch (event.type) {
      case "text_delta":
        if (last?.kind === "text") last.parts.push(event.text);
        else this.segments.push({ kind: "text", parts: [event.text] });
        return;
      case "thinking_delta":
        if (last?.kind === "thinking" && last.signature === null) {
          last.parts.push(event.text);
          last.signature = event.signature ?? null;
        } else {
          this.segments.push({
            kind: "thinking",
            parts: [event.text],
            signature: event.signature ?? null,
          });
        }
        return;
      case "tool_call_start": {
        const call: Extract<Segment, { kind: "call" }> = {
          kind: "call",
          id: event.id,
          name: event.name,
          args: [],
          extra: { ...(event.extra ?? {}) },
        };
        this.calls.set(event.index, call);
        this.segments.push(call);
        return;
      }
      case "tool_call_delta": {
        const call = this.calls.get(event.index);
        if (!call) throw malformed(`arguments for tool call ${event.index}, which never started`);
        call.args.push(event.argsJson);
        return;
      }
      case "usage":
        this.usage = addUsage(this.usage, event.usage);
        return;
      case "stop":
        this.stopReason = event.reason;
        return;
      default:
        assertNever(event, "model event");
    }
  }

  message(): Message {
    const blocks: Block[] = this.segments.map((seg): Block => {
      switch (seg.kind) {
        case "text":
          return { type: "text", text: seg.parts.join("") };
        case "thinking":
          return {
            type: "thinking",
            text: seg.parts.join(""),
            signature: seg.signature,
            provider: this.providerName,
          };
        case "call":
          return {
            type: "tool_call",
            id: seg.id,
            name: seg.name,
            args: parseArgs(seg.args.join("")),
            extra: seg.extra,
          };
        default:
          return assertNever(seg, "segment");
      }
    });
    return assistantMessage(blocks);
  }
}

function parseArgs(raw: string): Record<string, unknown> {
  const text = raw || "{}";
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // ниже вернём сырой текст
  }
  return { __invalid_json__: text };
}
