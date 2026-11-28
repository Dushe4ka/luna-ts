import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "@luna/core";
import { writeProjectFile, writeProjectFileAsync } from "../src/util/projectwrite.ts";

const posix = process.platform !== "win32";
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pwrite-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("writeProjectFileAsync", () => {
  test("yields to the event loop while writing; the sync variant does not", async () => {
    const ws = new Workspace(dir);
    const big = "x".repeat(8 * 1024 * 1024);
    let ticked = false;
    setImmediate(() => {
      ticked = true;
    });
    await writeProjectFileAsync(ws, [".luna", "out"], "a.txt", big, "replace");
    expect(ticked).toBe(true);
    ticked = false;
    setImmediate(() => {
      ticked = true;
    });
    await writeProjectFile(ws, [".luna", "out"], "b.txt", big, "replace");
    expect(ticked).toBe(false);
    expect(readFileSync(join(dir, ".luna", "out", "a.txt"), "utf8").length).toBe(big.length);
  });

  test("replace truncates, append appends", async () => {
    const ws = new Workspace(dir);
    await writeProjectFileAsync(ws, ["o"], "f", "long text", "replace");
    await writeProjectFileAsync(ws, ["o"], "f", "ab", "replace");
    await writeProjectFileAsync(ws, ["o"], "f", "c", "append");
    expect(readFileSync(join(dir, "o", "f"), "utf8")).toBe("abc");
  });

  test.if(posix)("refuses symlinks and hard links like the sync variant", async () => {
    const ws = new Workspace(dir);
    mkdirSync(join(dir, "o"));
    writeFileSync(join(dir, "main.py"), "code");
    symlinkSync(join(dir, "main.py"), join(dir, "o", "s"));
    linkSync(join(dir, "main.py"), join(dir, "o", "h"));
    await expect(writeProjectFileAsync(ws, ["o"], "s", "x", "replace")).rejects.toThrow();
    await expect(writeProjectFileAsync(ws, ["o"], "h", "x", "replace")).rejects.toThrow(
      "o/h is not a plain file",
    );
    expect(readFileSync(join(dir, "main.py"), "utf8")).toBe("code");
  });
});
