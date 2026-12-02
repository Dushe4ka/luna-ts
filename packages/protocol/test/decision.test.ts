import { expect, test } from "bun:test";
import { pyTruthy, WireDecision, WireDecisionInput } from "@luna/protocol";

test("WireDecision accepts the three wire forms, always on edit too", () => {
  for (const d of [
    { type: "approve" },
    { type: "approve", always: "execute:ls *" },
    { type: "edit", args: { command: "ls" }, always: "execute:ls" },
    { type: "reject", message: "no" },
  ]) {
    expect(WireDecision.parse(d)).toEqual(d as WireDecision);
  }
  expect(WireDecision.safeParse({ type: "edit" }).success).toBe(false);
  expect(WireDecision.safeParse({ type: "maybe" }).success).toBe(false);
});

test("WireDecisionInput is lenient like Python from_dict", () => {
  expect(WireDecisionInput.safeParse({ type: "approve", always: null, extra: 1 }).success).toBe(
    true,
  );
});

test("pyTruthy is Python bool() of a JSON value", () => {
  for (const v of [null, undefined, false, 0, "", [], {}]) expect(pyTruthy(v)).toBe(false);
  for (const v of [true, 1, "x", [0], { a: 0 }, Number.NaN]) expect(pyTruthy(v)).toBe(true);
});
