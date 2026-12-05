import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CappedText,
  capOutput,
  findShell,
  gitBashCandidates,
  runArgv,
  runCommand,
  ShellNotFound,
  toAbsPath,
} from "@luna/core";

const cwd = toAbsPath(mkdtempSync(join(tmpdir(), "проц-")));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));
const run = (command: string, timeoutMs = 10_000, signal?: AbortSignal) =>
  runCommand(command, { cwd, timeoutMs, env: process.env, signal });

describe("runCommand", () => {
  test("stdout and exit code", async () => {
    const r = await run("echo hello");
    expect(r).toEqual({
      exitCode: 0,
      output: "hello\n",
      timedOut: false,
      aborted: false,
      truncated: false,
    });
  });

  test("stderr is merged in order", async () => {
    const r = await run("echo out; echo err 1>&2; echo out2");
    expect(r.output).toBe("out\nerr\nout2\n");
  });

  test("non-zero exit", async () => {
    expect((await run("exit 3")).exitCode).toBe(3);
  });

  test("cyrillic output and cwd", async () => {
    const r = await run("echo привет && pwd");
    expect(r.output).toContain("привет");
    expect(r.output).toContain("проц-");
  });

  test("stdin is closed: cat does not hang", async () => {
    const started = Date.now();
    const r = await run("cat", 5_000);
    expect(r.exitCode).toBe(0);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  test("timeout kills the command", async () => {
    const started = Date.now();
    const r = await run("sleep 20", 300);
    expect(r.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("abort signal kills the command", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    const r = await run("sleep 20", 30_000, ac.signal);
    expect(r.aborted).toBe(true);
  });

  test("a background grandchild holding the pipe does not hang the call", async () => {
    const started = Date.now();
    const r = await run("sleep 30 & echo hi");
    expect(r.output).toContain("hi");
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("runArgv stderr", () => {
  const argv = ["/bin/sh", "-c", "echo out; echo err 1>&2"];
  test.skipIf(process.platform === "win32")("merged by default", async () => {
    expect((await runArgv(argv, { cwd, timeoutMs: 10_000, env: process.env })).output).toBe(
      "out\nerr\n",
    );
    const merged = await runArgv(argv, {
      cwd,
      timeoutMs: 10_000,
      env: process.env,
      stderr: "merge",
    });
    expect(merged.output).toBe("out\nerr\n");
  });

  test.skipIf(process.platform === "win32")("discarded on request", async () => {
    const r = await runArgv(argv, { cwd, timeoutMs: 10_000, env: process.env, stderr: "discard" });
    expect(r).toEqual({
      exitCode: 0,
      output: "out\n",
      timedOut: false,
      aborted: false,
      truncated: false,
    });
  });
});

describe("stderr separate", () => {
  test("runCommand keeps stdout and stderr apart", async () => {
    const r = await runCommand("echo out; echo err 1>&2", {
      cwd,
      timeoutMs: 10_000,
      env: process.env,
      stderr: "separate",
    });
    expect(r).toEqual({
      exitCode: 0,
      output: "out\n",
      stderrText: "err\n",
      timedOut: false,
      aborted: false,
      truncated: false,
    });
  });

  test("a spawn failure lands in stderrText", async () => {
    const r = await runArgv(["/нет/такой/программы"], {
      cwd,
      timeoutMs: 10_000,
      env: process.env,
      stderr: "separate",
    });
    expect(r.exitCode).toBe(127);
    expect(r.output).toBe("");
    expect(r.stderrText).toContain("failed to start /нет/такой/программы");
  });
});

describe("runArgv truncation", () => {
  test.skipIf(process.platform === "win32")("a capped output is flagged", async () => {
    const argv = ["/bin/sh", "-c", "printf '%0100d' 0"];
    const capped = await runArgv(argv, { cwd, timeoutMs: 10_000, env: process.env, maxOutput: 10 });
    expect(capped.truncated).toBe(true);
    expect(capped.output).toContain("characters truncated");
    const whole = await runArgv(argv, { cwd, timeoutMs: 10_000, env: process.env, maxOutput: 100 });
    expect(whole.truncated).toBe(false);
  });
});

describe("runArgv input", () => {
  test("input reaches stdin and closes it", async () => {
    const r = await runCommand("cat", {
      cwd,
      timeoutMs: 10_000,
      env: process.env,
      input: "через stdin\n",
    });
    expect(r.exitCode).toBe(0);
    expect(r.output).toBe("через stdin\n");
  });
});

describe("runCommand stderr modes", () => {
  test("discard drops the shell's stderr instead of merging it", async () => {
    const r = await runCommand("echo out; echo err >&2", {
      cwd,
      timeoutMs: 10_000,
      env: process.env,
      stderr: "discard",
    });
    expect(r.output).toBe("out\n");
  });

  test("a process that cannot start is marked", async () => {
    const r = await runArgv([join(cwd, "no-such-binary")], {
      cwd,
      timeoutMs: 10_000,
      env: process.env,
    });
    expect(r.startFailed).toBe(true);
    expect(r.exitCode).toBe(127);
  });
});

describe("capOutput", () => {
  test("keeps head and tail", () => {
    const out = capOutput("a".repeat(50) + "b".repeat(50), 20);
    expect(out.startsWith("a".repeat(10))).toBe(true);
    expect(out.endsWith("b".repeat(10))).toBe(true);
    expect(out).toContain("80 characters truncated");
  });

  test("short text untouched", () => {
    expect(capOutput("abc", 20)).toBe("abc");
  });

  test("a limit below 2 keeps no tail (slice(-0) is not the whole text)", () => {
    expect(capOutput("abcdef", 1)).toBe("\n… [5 characters truncated] …\n");
  });
});

describe("CappedText (bounded collection, same text as capOutput)", () => {
  /** Детерминированный «случайный» генератор. */
  const rng = (seed: number) => () => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed / 2 ** 31;
  };
  const ALPHABET = ["a", "ж", "€", "😀", "\n", "\uFEFF"];

  for (const limit of [1, 7, 20, 101]) {
    test(`chunked UTF-8 decodes to capOutput(full) — limit ${limit}`, () => {
      const rand = rng(limit);
      for (let round = 0; round < 60; round++) {
        let text = "";
        const n = Math.floor(rand() * 300);
        for (let k = 0; k < n; k++) text += ALPHABET[Math.floor(rand() * ALPHABET.length)];
        const bytes = Buffer.from(text, "utf8");
        // битый байт посреди потока: U+FFFD, как у декодирования целиком
        const raw = round % 5 === 0 ? Buffer.concat([bytes, Buffer.from([0xff, 0xe2])]) : bytes;
        const capped = new CappedText(limit);
        let at = 0;
        while (at < raw.length) {
          const step = 1 + Math.floor(rand() * 9);
          capped.push(raw.subarray(at, at + step));
          at += step;
        }
        const whole = new TextDecoder().decode(raw);
        expect(capped.text()).toBe(capOutput(whole, limit));
        expect(capped.truncated).toBe(whole.length > limit);
      }
    });
  }

  test("keeps a bounded amount however much is pushed", () => {
    const capped = new CappedText(1000);
    const chunk = Buffer.alloc(64 * 1024, "a");
    for (let k = 0; k < 2000; k++) capped.push(chunk);
    expect(capped.buffered).toBeLessThan(1000 + 2 * chunk.length);
    expect(capped.text()).toContain(`${2000 * chunk.length - 1000} characters truncated`);
  });
});

describe("runArgv output is bounded while the process runs", () => {
  test("300 MB of output does not grow memory; exit code and truncation kept", async () => {
    const script = join(cwd, "flood.js");
    await Bun.write(
      script,
      "const b = Buffer.alloc(1 << 20, 97); let n = 300;" +
        "const w = () => { while (n > 0) { n--; if (!process.stdout.write(b)) return process.stdout.once('drain', w); } process.exitCode = 3; }; w();",
    );
    Bun.gc(true);
    const before = process.memoryUsage().rss;
    const r = await runArgv([process.execPath, script], {
      cwd,
      timeoutMs: 120_000,
      env: process.env,
      maxOutput: 1000,
    });
    const grown = process.memoryUsage().rss - before;
    expect(r.exitCode).toBe(3);
    expect(r.truncated).toBe(true);
    expect(r.output).toBe(
      capOutput("a".repeat(2000), 1000).replace(
        "1000 characters",
        `${300 * 2 ** 20 - 1000} characters`,
      ),
    );
    // накопление всего вывода держало бы ≥ 300 МБ; запас — на шум GC остальных тестов процесса
    expect(grown).toBeLessThan(150 * 2 ** 20);
  }, 120_000);
});

describe("findShell", () => {
  test("POSIX uses /bin/sh", () => {
    expect(findShell({ platform: "linux" })).toEqual(["/bin/sh", "-c"]);
  });

  test("Windows candidate order", () => {
    const env = {
      LUNA_GIT_BASH_PATH: "D:\\tools\\bash.exe",
      LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local",
      ProgramFiles: "C:\\Program Files",
    };
    expect(gitBashCandidates(env, () => "C:\\Git\\cmd\\git.exe")).toEqual([
      "D:\\tools\\bash.exe",
      "C:\\Users\\u\\AppData\\Local\\luna\\git\\bin\\bash.exe",
      "C:\\Program Files\\Git\\bin\\bash.exe",
      "C:\\Git\\bin\\bash.exe",
    ]);
  });

  test("Windows skips the WSL launcher and picks the first existing", () => {
    const env = { LUNA_GIT_BASH_PATH: "C:\\Windows\\System32\\bash.exe", ProgramFiles: "C:\\PF" };
    const shell = findShell({
      platform: "win32",
      env,
      which: () => null,
      exists: (p) => p.endsWith("bash.exe"),
    });
    expect(shell).toEqual(["C:\\PF\\Git\\bin\\bash.exe", "-c"]);
  });

  test("Windows without Git Bash throws ShellNotFound", () => {
    expect(() =>
      findShell({ platform: "win32", env: {}, which: () => null, exists: () => false }),
    ).toThrow(ShellNotFound);
  });
});
