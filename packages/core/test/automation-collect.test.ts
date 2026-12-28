import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import type { AutomationGroupRef } from "../src/automation/collect.ts";
import { AutomationGroups } from "../src/store/automation-groups.ts";

const dbs: Database[] = [];
function open() {
  const db = new Database(":memory:");
  dbs.push(db);
  return new AutomationGroups(db);
}
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});
const ref: AutomationGroupRef = {
  automationId: "a",
  version: 1,
  scope: "s",
  recipient: "me",
  nodeId: "join",
  key: "X",
  runId: "r",
  policy: { kind: "batch" },
};
const result = (i: number) => ({ id: String(i), fields: { amount: i } });
test("ten contracts: final page before last result, no duplicate after another drain", () => {
  const s = open();
  const group = s.acceptMember(ref, result(0), 0);
  s.seal(group.id, 10);
  for (let i = 1; i < 9; i++) s.acceptMember(ref, result(i), i);
  expect(s.closeDue(8)).toEqual([]);
  s.acceptMember(ref, result(9), 9);
  const summaries = s.closeDue(9);
  expect(summaries.map((c) => s.members(c.id).length)).toEqual([10]);
  expect(s.acceptMember(ref, result(0), 10).id).toBe(group.id);
  expect(s.closeDue(12)).toEqual([]);
  expect(s.pending()[0]?.id).toBe(group.id);
  s.acknowledge(group.id);
  expect(s.pending()).toEqual([]);
});
test("interval is half-open, separate versions, quiet time resets, never emits empty windows", () => {
  const s = open();
  const window = { ...ref, policy: { kind: "interval", ms: 10, anchor: 0 } as const };
  for (let i = 0; i < 3; i++) s.acceptMember(window, result(i), i + 7);
  s.acceptMember(window, result(3), 10);
  s.acceptMember({ ...window, version: 2 }, result(3), 10);
  const first = s.closeDue(10);
  const second = s.closeDue(20);
  expect([first.length, first[0]?.count, second[0]?.count, s.closeDue(100).length]).toEqual([
    1, 3, 1, 0,
  ]);
  expect(second.length).toBe(2);
  const quiet = { ...ref, nodeId: "q", policy: { kind: "quiet", ms: 10 } as const };
  s.acceptMember(quiet, result(0), 1);
  s.acceptMember(quiet, result(1), 5);
  s.acceptMember(quiet, result(1), 11);
  expect(s.closeDue(11)).toEqual([]);
  expect(s.closeDue(15)[0]?.count).toBe(2);
});
test("count groups span runs and a partial remainder requires explicit flush", () => {
  const s = open(),
    r = { ...ref, policy: { kind: "count", n: 2 } as const };
  s.acceptMember(r, result(0), 1);
  s.acceptMember({ ...r, runId: "r2" }, result(0), 2);
  const tail = s.acceptMember(r, result(1), 3);
  expect(s.closeDue(3).map((g) => g.count)).toEqual([2]);
  expect(s.closeDue(100)).toEqual([]);
  expect(s.hasOpen("a", 1)).toBe(true);
  s.finish(tail.id, "partial");
  expect(s.closeDue(100).map((g) => g.count)).toEqual([1]);
  expect(s.hasOpen("a", 1)).toBe(false);
});
test("calendar respects timezone and strict group holds a failed branch", () => {
  const s = open(),
    r = {
      ...ref,
      strict: true,
      policy: {
        kind: "calendar",
        zone: "Europe/Moscow",
        rule: { type: "cron", cron: "0 18 * * *" },
      } as const,
    };
  const now = Date.parse("2026-12-28T14:59Z");
  const g = s.acceptMember(r, result(1), now, "failed");
  expect(g.due).toBe(now + 60000);
  expect(s.closeDue(now + 60000)).toEqual([]);
  s.finish(g.id, "partial");
  expect(s.closeDue(now + 60000)[0]?.failed).toBe(1);
});
test("no delivery on filtered-only groups or after explicit cancellation", () => {
  const s = open();
  const g = s.acceptMember(ref, result(1), 10, "skipped");
  s.seal(g.id, 1);
  expect(s.closeDue(11)).toEqual([]);
  const g2 = s.acceptMember({ ...ref, runId: "another" }, result(2), 12);
  s.finish(g2.id, "cancel");
  expect(s.closeDue(13)).toEqual([]);
});
for (const policy of [
  { kind: "batch" },
  { kind: "count", n: 1 },
  { kind: "interval", ms: 10, anchor: 0 },
  { kind: "quiet", ms: 10 },
  { kind: "calendar", zone: "UTC", rule: { type: "cron", cron: "* * * * *" } },
] as const)
  test(`a lost key blocks strict ${policy.kind} windows until explicit resolution`, () => {
    const store = open();
    const start = Date.parse("2026-12-28T12:00Z");
    const config = { ...ref, policy, strict: true };
    const missing = store.acceptMember({ ...config, key: "missing" }, result(0), start, "failed");
    const held = store.acceptMember(config, result(1), start + 1);
    const safe = store.acceptMember({ ...config, version: 2 }, result(2), start + 1);
    store.sealRun(ref.runId);
    expect(store.closeDue(start + 60000).map((c) => c.id)).toEqual([safe.id]);
    store.finish(missing.id, "cancel");
    store.finish(held.id, "partial");
    expect(store.closeDue(start + 60001).map((c) => c.id)).toEqual([held.id]);
  });

test("a missing key stays resolvable without waiting for a second failure", () => {
  const s = open(),
    config = { ...ref, strict: true, policy: { kind: "count", n: 2 } as const };
  const missing = s.acceptMember({ ...config, key: "missing" }, result(0), 0, "failed");
  s.acceptMember(config, result(1), 1);
  const other = s.acceptMember(config, result(2), 2);
  expect(s.closeDue(2)).toEqual([]);
  const held = s.held("a", 1, "s");
  expect(held.map((row) => row.id)).toEqual([missing.id, other.id]);
  s.finish(missing.id, "cancel");
  s.finish(other.id, "partial");
  expect(s.closeDue(3).map((row) => row.id)).toEqual([other.id]);
});
