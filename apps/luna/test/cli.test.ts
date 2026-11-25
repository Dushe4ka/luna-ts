import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeProvider } from "@luna/core";
import { type CliDeps, main, VERSION } from "../src/cli.ts";
import { loadApiKey } from "../src/credentials.ts";

let dir: string;
let stdout: string[];
let stderr: string[];
let deps: CliDeps;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "кли-"));
  writeFileSync(join(dir, "README.md"), "# Demo\n");
  stdout = [];
  stderr = [];
  deps = {
    env: { LUNA_DB: ":memory:", XDG_CONFIG_HOME: join(dir, "cfg") },
    out: (t) => stdout.push(t),
    err: (t) => stderr.push(t),
    cwd: dir,
    makeProvider: () =>
      new FakeProvider([
        FakeProvider.call("read_file", { file_path: "README.md" }),
        FakeProvider.text("Это демо."),
      ]),
  };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("luna CLI", () => {
  test("--version", async () => {
    expect(await main(["--version"], deps)).toBe(0);
    expect(stdout.join("")).toBe(`luna ${VERSION}\n`);
  });

  test("run --json prints one wire event per line", async () => {
    expect(await main(["run", "--json", "о чём проект?"], deps)).toBe(0);
    const events = stdout
      .join("")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(events[0].event).toBe("turn_started");
    expect(events.some((e) => e.event === "tool_finished" && e.ok)).toBe(true);
    expect(events.at(-1).event).toBe("turn_done");
  });

  test("run in text mode streams the answer to stdout, tools to stderr", async () => {
    expect(await main(["run", "о чём?"], deps)).toBe(0);
    expect(stdout.join("")).toBe("Это демо.\n");
    expect(stderr.join("")).toContain("read_file README.md");
  });

  test("errors give exit code 1", async () => {
    deps.makeProvider = () => new FakeProvider([[new Error("boom")]]);
    expect(await main(["run", "x"], deps)).toBe(1);
  });

  test("unknown command and missing prompt", async () => {
    expect(await main(["fly"], deps)).toBe(2);
    expect(await main(["run"], deps)).toBe(2);
  });
});

describe("loadApiKey", () => {
  test("env var wins over credentials.toml", () => {
    const cfg = join(dir, "cfg", "luna");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(join(cfg, "credentials.toml"), '[deepseek]\napi_key = "from-file"\n');
    expect(loadApiKey("deepseek", {}, cfg)).toBe("from-file");
    expect(loadApiKey("deepseek", { DEEPSEEK_API_KEY: "from-env" }, cfg)).toBe("from-env");
    expect(loadApiKey("openai", {}, cfg)).toBeNull();
  });
});
