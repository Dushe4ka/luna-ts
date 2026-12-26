import { describe, expect, test } from "bun:test";
import { nextSchedule, scheduleLocal, scheduleOnceAt } from "../src/schedule-time.ts";

const ny = "America/New_York";
const monday = Date.parse("2026-01-05T09:00Z");

function cron(expression: string, after = monday, zone = "UTC"): number {
  return nextSchedule({ type: "cron", cron: expression }, zone, after);
}

describe("planner local time", () => {
  test("uses the requested zone, pads midnight and truncates seconds", () => {
    const at = Date.parse("2025-12-31T18:15Z");
    expect(scheduleLocal(at + 59999, "Asia/Kathmandu")).toEqual({
      date: "2026-01-01",
      time: "00:00",
    });
    expect(scheduleOnceAt("2026-01-01", "00:00", "Asia/Kathmandu")).toBe(at);
    expect(scheduleOnceAt("1970-01-01", "00:00", "UTC")).toBe(0);
    expect(scheduleLocal(-1, "UTC")).toEqual({ date: "1969-12-31", time: "23:59" });
  });

  test("once requires a real date and an instant strictly after the cursor", () => {
    const rule = { type: "once", date: "2028-02-29", time: "12:00" } as const;
    const at = Date.parse("2028-02-29T09:00Z");
    expect(nextSchedule(rule, "Europe/Moscow", at - 1)).toBe(at);
    expect(() => nextSchedule(rule, "Europe/Moscow", at)).toThrow(/будущ/);
    expect(() => nextSchedule(rule, "Europe/Moscow", at + 1)).toThrow(/будущ/);
    for (const date of [
      "2025-02-29",
      "2100-02-29",
      "2025-04-31",
      "2025-2-09",
      "0000-01-01",
      "2024-01-01Z",
    ]) {
      expect(() => scheduleOnceAt(date, "09:00", "UTC")).toThrow(/дат/i);
    }
    for (const time of ["", "9:00", "01:2", "24:00", "00:60", "23:59:60", "09:00:1"]) {
      expect(() => scheduleOnceAt("2024-01-01", time, "UTC")).toThrow(/врем/i);
    }
  });

  test("one-off wall time supports seconds and respects exact timestamps", () => {
    const rule = { type: "once", date: "2030-01-01", time: "23:59:01" } as const;
    const at = Date.parse("2030-01-01T23:59:01+03:00");
    expect(nextSchedule(rule, "Europe/Moscow", at - 1)).toBe(at);
    expect(nextSchedule({ ...rule, atMs: at + 25 }, "Europe/Moscow", at)).toBe(at + 25);
    expect(() => nextSchedule({ ...rule, atMs: at + 1000 }, "Europe/Moscow", at)).toThrow();
    expect(() => nextSchedule({ type: "repeat", days: [2], time: rule.time }, "UTC", at)).toThrow();
  });

  test("rejects invalid timestamps, unknown zones and raw offsets", () => {
    for (const at of [NaN, Infinity, -Infinity, 0.5, Number.MAX_SAFE_INTEGER]) {
      expect(() => scheduleLocal(at, "UTC")).toThrow(/врем/i);
      expect(() => cron("* * * * *", at)).toThrow(/врем/i);
    }
    for (const zone of ["", "Mars/Olympus", "+03:00", "2025-01-01[UTC]", "a".repeat(10000)]) {
      expect(() => scheduleOnceAt("2025-01-01", "00:00", zone)).toThrow(/пояс/);
      expect(() => cron("* * * * *", monday, zone)).toThrow(/пояс/);
    }
  });
});

describe("planner exact once time", () => {
  const after = Date.parse("2025-12-31T18:13:47.321Z");
  const zone = "Asia/Kathmandu";
  const rule = { type: "once", date: "2026-01-01", time: "00:00", atMs: after + 120_000 } as const;

  test("keeps exactly two minutes across local midnight, including milliseconds", () => {
    expect(nextSchedule(rule, zone, after) - after).toBe(120_000);
    expect(nextSchedule(rule, zone, rule.atMs - 1)).toBe(rule.atMs);
    expect(() => nextSchedule(rule, zone, rule.atMs)).toThrow(/будущ/);
    expect(() => nextSchedule(rule, zone, rule.atMs + 1)).toThrow(/будущ/);
  });

  test("checks both local fields in the requested zone", () => {
    expect(() => nextSchedule({ ...rule, date: "2025-12-31" }, zone, after)).toThrow(/дат/);
    expect(() => nextSchedule({ ...rule, time: "00:01" }, zone, after)).toThrow(/врем/);
    expect(() => nextSchedule(rule, "UTC", after)).toThrow(/пояс/);
    expect(() => nextSchedule(rule, "Mars/Olympus", after)).toThrow(/пояс/);
  });

  test("rejects invalid atMs instead of falling back to the minute", () => {
    for (const atMs of [null, false, String(rule.atMs)]) {
      const input = JSON.parse(JSON.stringify({ ...rule, atMs }));
      expect(() => nextSchedule(input, zone, after)).toThrow(/миллисекунд/);
    }
    for (const atMs of [NaN, Infinity, -Infinity, rule.atMs + 0.5, Number.MAX_SAFE_INTEGER]) {
      const invalid = { ...rule, atMs };
      expect(() => nextSchedule(invalid, zone, after)).toThrow(/миллисекунд/);
    }
    const epoch = { ...rule, atMs: 0 };
    expect(() => nextSchedule(epoch, zone, -1)).toThrow(/дат/);
    expect(nextSchedule({ ...epoch, date: "1970-01-01" }, "UTC", -1)).toBe(0);
  });

  test("an exact delay can land in the second occurrence of a repeated minute", () => {
    const before = Date.parse("2025-11-02T05:58:12.345Z");
    const wall = { type: "once", date: "2025-11-02", time: "01:00" } as const;
    const exact = { ...wall, atMs: before + 120_000 };
    expect(nextSchedule(exact, ny, before)).toBe(Date.parse("2025-11-02T06:00:12.345Z"));
    expect(() => nextSchedule(wall, ny, before)).toThrow(/будущ/);
  });
});

describe("planner recurrence", () => {
  test("repeat checks weekdays in local time, including Sunday as 0", () => {
    const first = Date.parse("2026-01-03T15:15Z");
    const repeat = (days: number[], after = first) =>
      nextSchedule({ type: "repeat", days, time: "00:15" }, "Asia/Tokyo", after);
    expect(repeat([1, 0], first - 1)).toBe(first);
    expect(repeat([1, 0])).toBe(Date.parse("2026-01-04T15:15Z"));
    for (const days of [[], [-1], [7], [0.5], [NaN], Array(10000).fill(0)]) {
      expect(() => repeat(days)).toThrow(/недел/);
    }
    expect(() => nextSchedule({ type: "repeat", days: [2], time: "25:09" }, "UTC", 0)).toThrow(
      /врем/i,
    );
  });

  test("cron lists, ranges, steps, wrapping days and strict minute boundaries", () => {
    expect(cron("* * * * *", monday - 1)).toBe(monday);
    expect(cron("* * * * *", monday + 59999)).toBe(monday + 60000);
    expect(cron("0,10-40/15 9,12 * 1-12/2 1-5", monday + 600000)).toBe(monday + 25 * 60000);
    expect(cron("5/20 */3 * * *")).toBe(monday + 5 * 60000);
    expect(cron("0 9 * * 7")).toBe(Date.parse("2026-01-11T09:00Z"));
    expect(cron("0 9 * * 0")).toBe(cron("0 9 * * 7"));
    expect(cron("0 0 1 1 *", monday, "Asia/Tokyo")).toBe(Date.parse("2026-12-31T15:00Z"));
  });

  test("explicit day fields are alternatives, a wildcard step is a filter", () => {
    expect(cron("0 9 6 * 5")).toBe(Date.parse("2026-01-06T09:00Z"));
    expect(cron("0 9 31 * 5")).toBe(Date.parse("2026-01-09T09:00Z"));
    expect(cron("0 9 31 2 1")).toBe(Date.parse("2026-02-02T09:00Z"));
    expect(cron("0 9 */2 * 2")).toBe(Date.parse("2026-01-13T09:00Z"));
  });

  test("a leap day filtered by weekday may be decades away", () => {
    expect(cron("0 0 29 2 */7", Date.parse("2032-02-29T00:00Z"))).toBe(
      Date.parse("2060-02-29T00:00Z"),
    );
  });

  test("rare dates cross a non-leap century, impossible dates fail", () => {
    expect(cron("0 0 29 2 *", Date.parse("2096-02-29T00:00Z"))).toBe(
      Date.parse("2104-02-29T00:00Z"),
    );
    expect(() => cron("* * 31 2 *", monday, ny)).toThrow(/дат/);
  });

  test("rejects malformed and oversized cron", () => {
    for (const expr of [
      "",
      "* * * *",
      "0 0 0 * * *",
      "* * * * *\nfoo",
      "0 9 * * MON",
      "60 * * * *",
      "* 24 * * *",
      "* * 0 * *",
      "* * 32 * *",
      "* * * 0 *",
      "* * * 13 *",
      "* * * * 8",
      "*/0 * * * *",
      "*/61 * * * *",
      "1-*/2 * * * *",
      "*-3 * * * *",
      "5-1 * * * *",
      "5, * * * *",
      "1,,2 * * * *",
      "-1 * * * *",
      "1.5 * * * *",
      "1e1 * * * *",
      "*/999 * * * *",
      `${"0,".repeat(10000)}0 * * * *`,
    ]) {
      expect(() => cron(expr)).toThrow(/cron/i);
    }
  });
});

describe("planner clock changes", () => {
  test("rejects a missing once time and skips gaps for recurring jobs", () => {
    const before = Date.parse("2025-03-09T06:59:59.999Z");
    expect(() => scheduleOnceAt("2025-03-09", "02:30", ny)).toThrow(/не существует/);
    expect(cron("30 2 * * *", before, ny)).toBe(Date.parse("2025-03-10T06:30Z"));
    expect(cron("* * * * *", before, ny)).toBe(before + 1);
    expect(nextSchedule({ type: "repeat", days: [0], time: "02:30" }, ny, before)).toBe(
      Date.parse("2025-03-16T06:30Z"),
    );
  });

  test("once uses the first instant, recurrence follows both in chronological order", () => {
    const first = Date.parse("2025-11-02T05:30Z");
    const second = Date.parse("2025-11-02T06:30Z");
    expect(scheduleOnceAt("2025-11-02", "01:30", ny)).toBe(first);
    expect(() =>
      nextSchedule({ type: "once", date: "2025-11-02", time: "01:30" }, ny, first),
    ).toThrow(/будущ/);
    expect(nextSchedule({ type: "repeat", days: [0], time: "01:30" }, ny, first)).toBe(second);
    expect(cron("30 1 * * *", first - 1, ny)).toBe(first);
    expect(cron("30 1 * * *", first, ny)).toBe(second);
    expect(cron("0,30 1 * * *", first, ny)).toBe(Date.parse("2025-11-02T06:00Z"));
    expect(cron("30 1 * * *", second, ny)).toBe(Date.parse("2025-11-03T06:30Z"));
  });

  test("supports a half-hour fold and a skipped calendar day", () => {
    const first = Date.parse("2025-04-05T14:45Z");
    expect(cron("45 1 * * *", first, "Australia/Lord_Howe")).toBe(first + 30 * 60000);
    expect(() => scheduleOnceAt("2011-12-30", "12:00", "Pacific/Apia")).toThrow(/не существует/);
    expect(cron("0 12 * * *", Date.parse("2011-12-29T22:00Z"), "Pacific/Apia")).toBe(
      Date.parse("2011-12-30T22:00Z"),
    );
  });
});
