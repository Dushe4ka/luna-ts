import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  assertNever,
  buildEventSchema,
  EVENT_NAMES,
  Message,
  ProtocolError,
  parseEvent,
  type TurnEvent,
} from "@luna/protocol";

const root = join(import.meta.dir, "../../..");
const fixtures = JSON.parse(
  readFileSync(join(import.meta.dir, "fixtures/python-wire.json"), "utf8"),
) as { events: unknown[]; messages: unknown[] };

describe("python compatibility", () => {
  test("every Python wire event parses unchanged", () => {
    expect(fixtures.events).toHaveLength(15);
    for (const raw of fixtures.events) {
      expect(parseEvent(raw)).toEqual(raw as TurnEvent);
    }
  });

  test("every Python message parses unchanged", () => {
    for (const raw of fixtures.messages) {
      expect(Message.parse(raw)).toEqual(raw as Message);
    }
  });

  test("the fixture covers every event name", () => {
    const names = fixtures.events.map((e) => (e as { event: string }).event).sort();
    expect(names).toEqual([...EVENT_NAMES].sort());
  });
});

describe("parseEvent", () => {
  test("unknown event names are ignored (null), per protocol versioning", () => {
    expect(parseEvent({ event: "from_the_future", x: 1 })).toBeNull();
  });

  test("a known event with a bad field throws ProtocolError", () => {
    expect(() => parseEvent({ event: "text_delta", text: 5 })).toThrow(ProtocolError);
  });

  test("not an object throws", () => {
    expect(() => parseEvent("text_delta")).toThrow(ProtocolError);
  });

  test("unknown extra fields are kept", () => {
    expect(parseEvent({ event: "cancelled", reason: "x" })).toEqual({
      event: "cancelled",
      reason: "x",
    } as unknown as TurnEvent);
  });

  test("an unknown price_source value parses (the field is additive)", () => {
    const usage = { input: 1, output: 2, cache_read: 0, cache_write: 0, reasoning: 0 };
    const ev = { event: "turn_done", usage, cost: 0.01, stop_reason: "end", price_source: "x" };
    expect(parseEvent(ev)).toEqual(ev as unknown as TurnEvent);
  });

  test("notice level is validated", () => {
    expect(() => parseEvent({ event: "notice", level: "loud", text: "x" })).toThrow(ProtocolError);
  });
});

describe("schema and docs", () => {
  test("schema/events.schema.json is up to date (run: bun run gen:schema)", () => {
    const onDisk = readFileSync(join(root, "schema/events.schema.json"), "utf8");
    expect(onDisk).toBe(`${JSON.stringify(buildEventSchema(), null, 2)}\n`);
  });

  test("docs/protocol.md lists exactly the events of the schema", () => {
    const doc = readFileSync(join(root, "docs/protocol.md"), "utf8");
    const section = doc.split("## Event catalogue")[1]?.split(/\n## /)[0] ?? "";
    const documented = [...section.matchAll(/^### `([a-z_]+)`$/gm)].map((m) => m[1]).sort();
    expect(documented).toEqual([...EVENT_NAMES].sort());
  });
});

// Проверка на уровне типов: если в TurnEvent появится новое событие,
// этот switch перестанет компилироваться (bun run typecheck).
export function describeEvent(e: TurnEvent): string {
  switch (e.event) {
    case "turn_started":
    case "text_delta":
    case "thinking_delta":
    case "tool_started":
    case "tool_finished":
    case "approval_needed":
    case "todos":
    case "notice":
    case "usage_delta":
    case "compacted":
    case "background_done":
    case "reload_requested":
    case "turn_done":
    case "error":
    case "cancelled":
      return e.event;
    default:
      return assertNever(e, "event");
  }
}
