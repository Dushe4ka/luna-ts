import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const repo = join(import.meta.dir, "../../..");
const ALLOWED = "packages/core/src/platform/process.ts";
// десктоп (Electron) не может импортировать @luna/core (Bun API): сервер запускает сам
const ALSO_ALLOWED = new Set([ALLOWED, "apps/desktop/src/main/server.ts"]);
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
    if (ALSO_ALLOWED.has(rel)) continue;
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

// Отсоединённый процесс переживает Luna: он разрешён только как фоновый сервер и браузер для
// входа OAuth, и только через `spawnDetached` (process.ts).
const DETACHED_CALLERS = ["apps/luna/src/server/run.ts", "packages/core/src/mcp/oauth.ts"];

test("detached processes are started only by spawnDetached, only from known callers", () => {
  const callers: string[] = [];
  for (const file of new Bun.Glob("{packages,apps}/*/src/**/*.{ts,tsx}").scanSync({ cwd: repo })) {
    const rel = file.replaceAll("\\", "/");
    if (ALSO_ALLOWED.has(rel)) continue;
    if (/\bspawnDetached\b/.test(readFileSync(join(repo, file), "utf8"))) callers.push(rel);
  }
  expect(callers.sort()).toEqual(DETACHED_CALLERS);

  // внутри process.ts `detached: true` и `.unref()` — только в теле `spawnDetached`
  const source = readFileSync(join(repo, ALLOWED), "utf8");
  const start = source.indexOf("export function spawnDetached(");
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf("\n}\n", start);
  const definition = /export const DETACHED_SPAWN = \{[^}]*\}[^;]*;/;
  expect(source).toMatch(definition);
  const outside = (source.slice(0, start) + source.slice(end)).replace(definition, "");
  expect(outside).not.toMatch(/\.unref\(\)|DETACHED_SPAWN|detached:\s*true/);
});
