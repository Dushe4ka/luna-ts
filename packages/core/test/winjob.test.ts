import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand, toAbsPath } from "@luna/core";
import { winJobs } from "../src/platform/winjob.ts";

const cwd = toAbsPath(mkdtempSync(join(tmpdir(), "job-")));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test.if(process.platform !== "win32")("winJobs is null off Windows", () => {
  expect(winJobs()).toBeNull();
});

test.if(process.platform === "win32")("kernel32 loads on Windows", () => {
  expect(winJobs()).not.toBeNull();
});

test.if(process.platform === "win32")(
  "timeout kills a grandchild hidden behind MSYS exec",
  async () => {
    await runCommand("sh -c 'cat /proc/$$/winpid > winpid.txt; exec sleep 60'", {
      cwd,
      timeoutMs: 1_500,
      env: process.env,
    });
    const winpid = Number(readFileSync(join(cwd, "winpid.txt"), "utf8").trim());
    await Bun.sleep(500);
    expect(alive(winpid)).toBe(false);
  },
);
