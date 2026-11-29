import { describe, expect, test } from "bun:test";
import { fnmatch, fnmatchcase, ShlexError, shlexQuote, shlexSplit } from "@luna/core";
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

describe("fnmatchcase edge cases (verified against Python)", () => {
  test("`?` and classes match one code point, not one UTF-16 unit", () => {
    expect(fnmatchcase("secret😀.txt", "secret?.txt")).toBe(true);
    expect(fnmatchcase("a😀b", "a??b")).toBe(false);
    expect(fnmatchcase("a😀b", "a[😀]b")).toBe(true);
    expect(fnmatchcase("a😀b", "a[!x]b")).toBe(true);
  });

  test("a leading `]` in a class is a literal", () => {
    expect(fnmatchcase("a]b", "a[]]b")).toBe(true);
    expect(fnmatchcase("axb", "a[!]]b")).toBe(true);
    expect(fnmatchcase("a]b", "a[!]]b")).toBe(false);
  });
});

// Python `shlex.quote` (ожидания сняты с CPython 3.12)
test("shlexQuote matches Python shlex.quote", () => {
  const rows: Array<[string, string]> = [
    ["", "''"],
    ["a", "a"],
    ["./a b", "'./a b'"],
    ["it's", "'it'\"'\"'s'"],
    ["x$(touch P).py", "'x$(touch P).py'"],
    ["é", "'é'"],
    ["--version", "--version"],
    ["a@b%c+=:,./-_", "a@b%c+=:,./-_"],
  ];
  for (const [input, out] of rows) expect(shlexQuote(input)).toBe(out);
  // кавычки снимаются тем же разбором shell
  for (const [input] of rows) expect(shlexSplit(shlexQuote(input))).toEqual([input]);
});
