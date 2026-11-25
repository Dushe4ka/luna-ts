import { expect, test } from "bun:test";
import { PROTOCOL_VERSION } from "@luna/protocol";

test("protocol version is 1", () => {
  expect(PROTOCOL_VERSION).toBe(1);
});
