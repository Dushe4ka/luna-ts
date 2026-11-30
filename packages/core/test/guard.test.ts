import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const repo = join(import.meta.dir, "../../..");
const ALLOWED = "packages/core/src/platform/process.ts";
// `child_process`; `Bun.spawn`/`Bun.spawnSync`/`Bun.$` (и через `[...]`); деструктуризация
// `{ $, spawn } = Bun`; импорт модуля `bun`
const FORBIDDEN =
  /(?:node:)?child_process|\bBun\s*(?:\.|\[)\s*["']?(?:(?:spawn|spawnSync)\b|\$)|\{[^}]*(?:\bspawn|\$)[^}]*\}\s*=\s*(?:globalThis\s*\.\s*)?Bun\b|(?:from|import\s*\(|require\s*\()\s*["']bun["']/;

test("child processes are spawned only in platform/process.ts", () => {
  const offenders: string[] = [];
  const scanned: string[] = [];
  for (const file of new Bun.Glob("{packages,apps}/*/src/**/*.{ts,tsx}").scanSync({ cwd: repo })) {
    const rel = file.replaceAll("\\", "/");
    scanned.push(rel);
    if (rel === ALLOWED) continue;
    if (FORBIDDEN.test(readFileSync(join(repo, file), "utf8"))) offenders.push(rel);
  }
  expect(scanned.length).toBeGreaterThan(0);
  expect(scanned).toContain(ALLOWED);
  expect(offenders).toEqual([]);
});

test("the guard regex catches known bypasses and ignores ordinary code", () => {
  const bypasses = [
    'import { spawn } from "node:child_process";',
    'import { spawn } from "child_process";',
    'const cp = require("node:child_process");',
    'import "node:child_process";',
    'const cp = await import("node:child_process");',
    'import { spawn } from "bun";',
    'const b = await import("bun");',
    "Bun.spawn(['ls']);",
    "Bun.spawnSync(['ls']);",
    'Bun["spawn"](["ls"]);',
    "await Bun.$`ls`;",
    "const out = await Bun .$`ls`.text();",
    'Bun["$"]`ls`;',
    "const { $ } = Bun;",
    "const { spawn: run } = Bun;",
    "const { spawnSync } = globalThis.Bun;",
  ];
  for (const code of bypasses) expect(FORBIDDEN.test(code)).toBe(true);
  const ordinary = [
    'import { join } from "node:path";',
    'import { test } from "bun:test";',
    "const s = Bun.which('git');",
    "const x = await Bun.file('a').text();",
    "const { file } = Bun;",
    "const label = `cost $` + Bun.version;",
  ];
  for (const code of ordinary) expect(FORBIDDEN.test(code)).toBe(false);
});
