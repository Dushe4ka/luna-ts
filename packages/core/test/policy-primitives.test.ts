import { describe, expect, test } from "bun:test";
import { fnmatch, fnmatchcase, ShlexError, shlexSplit } from "@luna/core";
import { loadFixture } from "./fixtures/policy/load.ts";

interface ShlexRow {
  input: string;
  out: string[] | null;
  error: string | null;
}
interface FnRow {
  name: string;
  pattern: string;
  windows: boolean | null;
  out: boolean;
}

describe("shlexSplit matches Python shlex.split(posix=True)", () => {
  test("all corpus lines", async () => {
    const rows = await loadFixture<ShlexRow[]>("shlex");
    const bad: unknown[] = [];
    for (const row of rows) {
      let out: string[] | null = null;
      let error: string | null = null;
      try {
        out = shlexSplit(row.input);
      } catch (err) {
        if (!(err instanceof ShlexError)) throw err;
        error = err.message;
      }
      if (JSON.stringify(out) !== JSON.stringify(row.out) || error !== row.error) {
        bad.push({ input: row.input, want: row.out ?? row.error, got: out ?? error });
      }
    }
    expect(rows.length).toBeGreaterThan(0);
    expect(bad.slice(0, 10)).toEqual([]);
  });
});

describe("fnmatch matches Python", () => {
  test("fnmatch with normcase and fnmatchcase", async () => {
    const rows = await loadFixture<FnRow[]>("fnmatch");
    const bad: unknown[] = [];
    for (const row of rows) {
      const got =
        row.windows === null
          ? fnmatchcase(row.name, row.pattern)
          : fnmatch(row.name, row.pattern, { windows: row.windows, globIgnoresCase: row.windows });
      if (got !== row.out) bad.push({ ...row, got });
    }
    expect(rows.length).toBeGreaterThan(0);
    expect(bad.slice(0, 10)).toEqual([]);
  });
});
