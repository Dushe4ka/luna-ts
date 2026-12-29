import { expect, test } from "bun:test";
import { advanceLoop, checkCondition, selectPorts } from "../src/automation/flow.ts";
import { joinArrival, openJoin } from "../src/automation/joins.ts";

test("active branches only, ordered merge, one winner and two per-arrivals", () => {
  const results = [];
  for (const mode of ["all", "first", "each"] as const) {
    const join = openJoin(mode, ["a", "x", "b"], ["a", "b"]);
    const skipped = joinArrival(join, "x", { value: 42 });
    expect(skipped).toBeNull();
    const second = joinArrival(join, "b", { value: 2 });
    const first = joinArrival(join, "a", { value: 1 });
    expect(joinArrival(join, "a", { value: 1 })).toBeNull();
    results.push([second, first].filter(Boolean).length);
    if (mode === "all") expect(first?.values).toEqual([1, 2]);
    if (mode === "first") expect(second?.cancel).toEqual(["a"]);
    if (mode === "each") expect(second?.continuation).not.toBe(first?.continuation);
  }
  expect(results).toEqual([1, 1, 2]);
});
test("first successful reports all failures once, no duplicate continuation after restore", () => {
  const join = openJoin("first", ["a", "b"], ["a", "b"]);
  expect(joinArrival(join, "a", { error: "bad" })).toBeNull();
  const restored = JSON.parse(JSON.stringify(join));
  expect(joinArrival(restored, "b", { error: "bad" })).toMatchObject({
    failed: ["a", "b"],
    values: [],
  });
  expect(joinArrival(restored, "b", { value: 123 })).toBeNull();
});
test("short circuit and switch with fallback", () => {
  const never = () => {
    throw new Error("must not evaluate");
  };
  expect(checkCondition({ and: [false, "never"] }, never)).toBe(false);
  expect(checkCondition({ or: [{ not: false }, "never"] }, never)).toBe(true);
  const cases = [
    { port: "a", when: true },
    { port: "b", when: true },
  ];
  expect(selectPorts(cases, "first", never)).toEqual(["a"]);
  expect(selectPorts(cases, "all", never)).toEqual(["a", "b"]);
  expect(selectPorts([], "all", never)).toEqual(["default"]);
  expect(() => checkCondition("empty", () => null)).toThrow();
});
test("bounded loops, zero, before/after, break, continue and cancellation", () => {
  const base = { index: 0, steps: 5, condition: false, control: "next", cancelled: false } as const;
  expect(advanceLoop({ kind: "repeat", count: 0 }, base)).toEqual({ port: "done" });
  expect(advanceLoop({ kind: "each", items: ["a"] }, base)).toMatchObject({
    port: "body",
    value: "a",
    index: 0,
  });
  expect(advanceLoop({ kind: "while" }, base)).toEqual({ port: "done" });
  expect(advanceLoop({ kind: "until" }, { ...base, condition: true })).toMatchObject({
    port: "body",
  });
  expect(advanceLoop({ kind: "until" }, { ...base, index: 1, condition: true })).toEqual({
    port: "done",
  });
  expect(
    advanceLoop({ kind: "repeat", count: 3 }, { ...base, index: 1, control: "continue" }),
  ).toMatchObject({ port: "body", index: 1 });
  expect(advanceLoop({ kind: "while" }, { ...base, condition: true, control: "break" })).toEqual({
    port: "done",
  });
  expect(() => advanceLoop({ kind: "until" }, { ...base, index: 1000 })).toThrow("iteration_limit");
  expect(() => advanceLoop({ kind: "until" }, { ...base, steps: 10000 })).toThrow("step_limit");
  expect(() => advanceLoop({ kind: "until" }, { ...base, cancelled: true })).toThrow("cancelled");
});
