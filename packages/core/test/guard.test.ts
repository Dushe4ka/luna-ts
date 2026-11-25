import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const repo = join(import.meta.dir, "../../..");
const ALLOWED = "packages/core/src/platform/process.ts";
const FORBIDDEN = /from\s+["']node:child_process["']|Bun\.spawn/;

test("child processes are spawned only in platform/process.ts", () => {
  const offenders: string[] = [];
  for (const file of new Bun.Glob("{packages,apps}/*/src/**/*.{ts,tsx}").scanSync({ cwd: repo })) {
    const rel = file.replaceAll("\\", "/");
    if (rel === ALLOWED) continue;
    if (FORBIDDEN.test(readFileSync(join(repo, file), "utf8"))) offenders.push(rel);
  }
  expect(offenders).toEqual([]);
});
