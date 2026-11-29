import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Rules, runArgv, splitCommand, toAbsPath } from "@luna/core";

const HAS_SH = process.platform !== "win32" && existsSync("/bin/sh");
const TOKS = ["$'", "'", "\\", '"', "\\'", "#", "`", "a", "$(", ")", "${", "}", "\n"];
const TAILS = ["", "'", "$'", '"', "\\'", "#'", "`"];
const EXTRA = [
  "a",
  " ",
  ";",
  "&&",
  "|",
  "&",
  "(",
  "<<E\n",
  "\nE\n",
  "2>&1",
  ">f",
  "sudo ",
  "env X=1 ",
  "bash -c ",
  "eval ",
  "$(touch PWNED)",
  "rm -rf x",
];

function corpus(maxLen: number): string[] {
  const out: string[] = [];
  const rec = (prefix: string, left: number) => {
    if (prefix) for (const tail of TAILS) out.push(`echo ${prefix} ; touch PWNED ; echo ${tail}`);
    if (left === 0) return;
    for (const t of TOKS) rec(prefix + t, left - 1);
  };
  rec("", maxLen);
  return out;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seeded(seed: number, count: number): string[] {
  const rnd = mulberry32(seed);
  const pool = [...TOKS, ...EXTRA];
  const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)] as T;
  return Array.from({ length: count }, () => {
    const n = 3 + Math.floor(rnd() * 6);
    const body = Array.from({ length: n }, () => pick(pool)).join("");
    return `echo ${body} ; touch PWNED ; echo ${pick(TAILS)}`;
  });
}

interface FuzzResult {
  hits: string[];
  failures: string[];
}

/** Запускает строки в `/bin/sh` параллельно (по своему каталогу на строку). */
async function runsTouch(commands: string[]): Promise<FuzzResult> {
  const root = mkdtempSync(join(tmpdir(), "luna-fuzz-"));
  const hits = new Set<string>();
  const failures: string[] = [];
  try {
    let next = 0;
    const worker = async () => {
      for (;;) {
        const i = next++;
        if (i >= commands.length) return;
        const dir = join(root, String(i));
        await Bun.write(join(dir, ".keep"), "");
        const res = await runArgv(["/bin/sh", "-c", commands[i] as string], {
          cwd: toAbsPath(dir),
          timeoutMs: 5000,
          env: process.env,
        });
        // Harness-level failures (not sh's own exit codes, e.g. 127 for "not found").
        const reason = res.timedOut
          ? "timeout"
          : res.aborted
            ? "aborted"
            : res.output.startsWith("failed to start")
              ? "spawn error"
              : null;
        if (reason) failures.push(`${reason}: ${JSON.stringify(commands[i])}`);
        if (existsSync(join(dir, "PWNED"))) hits.add(commands[i] as string);
      }
    };
    await Promise.all(Array.from({ length: 16 }, worker));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  return { hits: [...hits], failures };
}

const ALLOW_ECHO = new Rules({ allow: ["execute:echo *", "execute:ls *"] });
const DENY_TOUCH = new Rules({ deny: ["execute:touch *"] });
const seededAll = Array.from({ length: 15 }, (_, s) => seeded(s + 1, 300)).flat();

describe.skipIf(!HAS_SH)("fuzz against /bin/sh", () => {
  test("allow never approves a line that runs touch", async () => {
    const lines = [...corpus(3), ...seededAll].filter(
      (c) => ALLOW_ECHO.match("execute", { command: c }) === "allow",
    );
    expect(lines.length).toBeGreaterThan(0);
    expect(await runsTouch(lines)).toEqual({ hits: [], failures: [] });
  }, 600_000);

  test("harness canaries: sh really runs touch, and the corpus contains such lines", async () => {
    expect(await runsTouch(["touch PWNED"])).toEqual({ hits: ["touch PWNED"], failures: [] });
    const all = await runsTouch([...corpus(2), ...seededAll]);
    expect(all.failures).toEqual([]);
    expect(all.hits.length).toBeGreaterThan(0);
  }, 600_000);

  test("deny catches every line that runs touch", async () => {
    const lines = [...corpus(2), ...seededAll].filter(
      (c) => DENY_TOUCH.match("execute", { command: c }) !== "deny",
    );
    expect(await runsTouch(lines)).toEqual({ hits: [], failures: [] });
  }, 600_000);

  test("the parser alone sees every command sh runs (or gives up)", async () => {
    const sees = (c: string) =>
      [splitCommand(c), splitCommand(c, { ansiC: false })].some(
        (p) => p === null || p.commands.includes("touch PWNED"),
      );
    const lines = [...corpus(2), ...seededAll].filter((c) => !sees(c));
    expect(await runsTouch(lines)).toEqual({ hits: [], failures: [] });
  }, 600_000);
});
