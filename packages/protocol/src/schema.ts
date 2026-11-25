import { z } from "zod";
import { TurnEvent } from "./events.ts";
import { PROTOCOL_VERSION } from "./version.ts";

/** JSON Schema одного события хода — генерируется из zod, руками не правится. */
export function buildEventSchema(): Record<string, unknown> {
  const { $schema: _drop, ...body } = z.toJSONSchema(TurnEvent, { io: "output" }) as Record<
    string,
    unknown
  >;
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "https://github.com/Dushe4ka/luna-ts/schema/events.schema.json",
    title: `Luna turn event (protocol ${PROTOCOL_VERSION})`,
    ...body,
  };
}
