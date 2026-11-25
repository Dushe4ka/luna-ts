import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withFileLock } from "../src/config/files.ts";

let dir: string;
let lock: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "luna-lock-"));
  lock = join(dir, "x.lock");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("withFileLock", () => {
  test("a lock left by a dead pid is taken over promptly", () => {
    writeFileSync(lock, "99999999\nghost");
    const started = Date.now();
    expect(withFileLock(lock, () => "ok", { staleMs: 60_000 })).toBe("ok");
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(existsSync(lock)).toBe(false);
  });

  test("an empty lock left by the Python flock version does not block", () => {
    writeFileSync(lock, "");
    const started = Date.now();
    expect(withFileLock(lock, () => "ok", { timeoutMs: 5_000, staleMs: 60_000 })).toBe("ok");
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(existsSync(lock)).toBe(false);
  });

  test("a lock of a foreign format is treated as abandoned", () => {
    writeFileSync(lock, "not-a-pid");
    expect(withFileLock(lock, () => "ok", { timeoutMs: 5_000, staleMs: 60_000 })).toBe("ok");
  });

  test("the lock is released after fn throws", () => {
    expect(() =>
      withFileLock(lock, () => {
        expect(readFileSync(lock, "utf8")).toContain(String(process.pid));
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(existsSync(lock)).toBe(false);
  });

  test("a foreign owner's lock is not deleted by our release", () => {
    withFileLock(lock, () => writeFileSync(lock, `${process.pid}\nsomeone-else`));
    expect(readFileSync(lock, "utf8")).toBe(`${process.pid}\nsomeone-else`);
  });

  test("a live foreign lock times out with the supplied error", () => {
    writeFileSync(lock, `${process.pid}\nlive`);
    expect(() =>
      withFileLock(lock, () => 1, { timeoutMs: 100, onTimeout: () => new RangeError("custom") }),
    ).toThrow("custom");
    expect(existsSync(lock)).toBe(true);
  });
});
