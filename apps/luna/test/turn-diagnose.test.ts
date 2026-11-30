import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detect, run } from "../src/turn/diagnose.ts";
import { bunScript } from "./support/shellcmd.ts";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "luna-diag-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

// test_detect_returns_empty_with_no_markers
test("detect returns empty with no markers", () => {
  expect(detect(tmp)).toBe("");
});

// test_run_reports_command_output
test("run reports the command's output", async () => {
  const cmd = bunScript(tmp, "out", `console.log("a.py:3: undefined name x")`);
  expect(await run(cmd, tmp, ["a.py"])).toContain("a.py:3");
});

// test_run_clean_output_is_empty
test("clean output is empty", async () => {
  expect(await run(bunScript(tmp, "clean", ""), tmp, ["a.py"])).toBe("");
});

// test_run_caps_output_length
test("output is capped at 40 lines", async () => {
  const cmd = bunScript(tmp, "many", "for (let i = 0; i < 200; i++) console.log(i)");
  const text = await run(cmd, tmp, []);
  expect(text.split("\n")).toHaveLength(40);
  expect(text.split("\n")[0]).toBe("0");
});

// test_run_never_raises_on_a_bad_command
test("run never raises on a bad command", async () => {
  expect(await run("this-command-does-not-exist-xyz", tmp, [])).toBe("");
  expect(await run("'unclosed", tmp, [])).toBe("");
});

// test_run_disabled_when_command_empty
test("disabled when the command is empty", async () => {
  expect(await run("", tmp, ["a.py"])).toBe("");
});

test("stdout comes before stderr; blank lines are dropped", async () => {
  const cmd = bunScript(
    tmp,
    "mixed",
    `console.error("err line"); console.log("out line"); console.log("   "); process.exit(1)`,
  );
  expect(await run(cmd, tmp, [])).toBe("out line\nerr line");
});

test("paths are passed quoted with a ./ prefix", async () => {
  const cmd = bunScript(tmp, "argv", "console.log(process.argv.slice(2).join('|'))");
  expect(await run(cmd, tmp, ["a b.py", "$(x).py"])).toBe("./a b.py|./$(x).py");
});
