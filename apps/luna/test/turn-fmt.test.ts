import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detect, run } from "../src/turn/fmt.ts";
import { bunScript, posix } from "./support/shellcmd.ts";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "luna-fmt-"));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  delete process.env.LUNA_FMT_TEST_API_KEY;
});

// test_detect_returns_empty_with_no_markers
test("detect returns empty with no markers", () => {
  expect(detect(tmp)).toBe("");
});

// test_run_executes_and_reports_paths
test("run executes and reports paths", async () => {
  writeFileSync(join(tmp, "a.txt"), "x");
  const marker = join(tmp, "ran.txt");
  const cmd = bunScript(
    tmp,
    "touch",
    `require("fs").writeFileSync(${JSON.stringify(posix(marker))}, "")`,
  );
  expect(await run(cmd, tmp, ["a.txt"])).toEqual(["a.txt"]);
  expect(existsSync(marker)).toBe(true);
});

// test_run_never_raises_on_a_bad_command
test("run never raises on a bad command", async () => {
  expect(await run("this-command-does-not-exist-xyz", tmp, ["a.txt"])).toEqual([]);
});

// test_run_with_empty_command_is_a_noop
test("run with an empty command is a no-op", async () => {
  expect(await run("", tmp, ["a.txt"])).toEqual([]);
  expect(await run("   ", tmp, ["a.txt"])).toEqual([]);
});

// test_run_does_not_execute_shell_metacharacters_in_a_path
test("run does not execute shell metacharacters in a path", async () => {
  const marker = join(tmp, "PWNED");
  const cmd = bunScript(tmp, "noop", "process.exit(0)");
  await run(cmd, tmp, [`x$(touch ${posix(marker)}).py`, "y`touch PWNED2`.py", "z;touch PWNED3"]);
  expect(existsSync(marker)).toBe(false);
  expect(existsSync(join(tmp, "PWNED2"))).toBe(false);
  expect(existsSync(join(tmp, "PWNED3"))).toBe(false);
});

// test_run_prefixes_paths_so_a_dash_prefixed_filename_is_never_read_as_an_option
test("run prefixes paths so a dash-prefixed filename is never read as an option", async () => {
  const cmd = bunScript(
    tmp,
    "argv",
    `const a = process.argv.slice(2); process.exit(a.length === 1 && a[0] === "./--version" ? 0 : 1)`,
  );
  expect(await run(cmd, tmp, ["--version"])).toEqual(["--version"]);
});

test("a path with spaces and quotes reaches the formatter as one argument", async () => {
  const cmd = bunScript(
    tmp,
    "argv",
    `const a = process.argv.slice(2); process.exit(a.join("|") === "./a b.py|./it's.py" ? 0 : 1)`,
  );
  expect(await run(cmd, tmp, ["a b.py", "it's.py"])).toEqual(["a b.py", "it's.py"]);
});

test("a nonzero exit reports nothing; no paths formats the whole project", async () => {
  expect(await run(bunScript(tmp, "fail", "process.exit(3)"), tmp, ["a.txt"])).toEqual([]);
  const cmd = bunScript(tmp, "argv", "process.exit(process.argv.length === 2 ? 0 : 1)");
  // успех без путей — пустой список, как Python `list(paths)`
  expect(await run(cmd, tmp, [])).toEqual([]);
});

test("secrets stay out of the formatter's environment unless passed through", async () => {
  process.env.LUNA_FMT_TEST_API_KEY = "sk-fmt";
  const cmd = bunScript(tmp, "env", "process.exit(process.env.LUNA_FMT_TEST_API_KEY ? 1 : 0)");
  expect(await run(cmd, tmp, ["a"])).toEqual(["a"]);
  const passed = bunScript(tmp, "env2", "process.exit(process.env.LUNA_FMT_TEST_API_KEY ? 0 : 1)");
  expect(await run(passed, tmp, ["a"], { passEnv: ["LUNA_FMT_TEST_API_KEY"] })).toEqual(["a"]);
});
