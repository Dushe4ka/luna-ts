import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runVerify, VERIFY_TAIL_LINES } from "../src/turn/verify.ts";
import { bunScript } from "./support/shellcmd.ts";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "luna-verify-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

// test_disabled_command_is_ok
test("a disabled command is ok", async () => {
  expect(await runVerify("", tmp)).toEqual({ ok: true, tail: "" });
  expect(await runVerify("  ", tmp)).toEqual({ ok: true, tail: "" });
});

// test_passing_command
test("a passing command", async () => {
  const { ok, tail } = await runVerify(bunScript(tmp, "hi", `console.log("hi")`), tmp);
  expect(ok).toBe(true);
  expect(tail).toBe("hi");
});

// test_failing_command_tail
test("a failing command reports its tail", async () => {
  const r = await runVerify(bunScript(tmp, "boom", `console.log("boom"); process.exit(1)`), tmp);
  expect(r.ok).toBe(false);
  expect(r.tail).toContain("boom");
});

test("the tail is the last 40 lines, stdout then stderr", async () => {
  const cmd = bunScript(
    tmp,
    "long",
    `for (let i = 0; i < 100; i++) console.log("o" + i); console.error("e"); process.exit(2)`,
  );
  const { ok, tail } = await runVerify(cmd, tmp);
  const lines = tail.split("\n");
  expect(ok).toBe(false);
  expect(lines).toHaveLength(VERIFY_TAIL_LINES);
  expect(lines.at(-1)).toBe("e");
  expect(lines[0]).toBe("o61");
});

test("a missing command fails without throwing", async () => {
  const { ok } = await runVerify("this-command-does-not-exist-xyz", tmp);
  expect(ok).toBe(false);
});

test("a cancelled run kills the command instead of waiting for it", async () => {
  const ctrl = new AbortController();
  const started = Date.now();
  setTimeout(() => ctrl.abort(), 200);
  const r = await runVerify(bunScript(tmp, "slow", "setTimeout(() => {}, 60_000)"), tmp, {
    signal: ctrl.signal,
  });
  expect(r).toEqual({ ok: false, tail: "", aborted: true });
  expect(Date.now() - started).toBeLessThan(10_000);
});

test("secrets stay out of the verify command's environment unless passed through", async () => {
  process.env.LUNA_VERIFY_TEST_TOKEN = "tok";
  try {
    const cmd = bunScript(tmp, "env", "process.exit(process.env.LUNA_VERIFY_TEST_TOKEN ? 1 : 0)");
    expect((await runVerify(cmd, tmp)).ok).toBe(true);
    const opts = { passEnv: ["LUNA_VERIFY_TEST_TOKEN"] };
    expect((await runVerify(cmd, tmp, opts)).ok).toBe(false);
  } finally {
    delete process.env.LUNA_VERIFY_TEST_TOKEN;
  }
});
