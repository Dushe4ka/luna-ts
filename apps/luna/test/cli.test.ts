import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeProvider, type ModelEvent, type ModelRequest, type Provider } from "@luna/core";
import { emptyUsage } from "@luna/protocol";
import { type CliDeps, main, VERSION } from "../src/cli.ts";
import { PROVIDERS } from "../src/config/providers.ts";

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
    env: {
      LUNA_DB: ":memory:",
      XDG_CONFIG_HOME: join(dir, "cfg"),
      DEEPSEEK_API_KEY: "test-key",
      ANTHROPIC_API_KEY: "test-key",
    },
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

  test("unknown or malformed flags give exit 2, not a crash", async () => {
    expect(await main(["run", "--bogus", "x"], deps)).toBe(2);
    expect(await main(["run", "x", "--model"], deps)).toBe(2);
    expect(await main(["run", "--json=x", "x"], deps)).toBe(2);
    expect(stderr.join("")).toContain("usage:");
  });

  test("inherited Object property is not a provider", async () => {
    expect(await main(["run", "--provider", "constructor", "x"], deps)).toBe(2);
  });

  test("malformed credentials.toml reports file and line, never the secret", async () => {
    const cfg = join(dir, "cfg", "luna");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(join(cfg, "credentials.toml"), '[deepseek]\napi_key = "sk-SECRET123\n');
    const { makeProvider: _unused, ...real } = deps;
    real.env = { LUNA_DB: ":memory:", XDG_CONFIG_HOME: join(dir, "cfg") };
    expect(await main(["run", "--provider", "deepseek", "x"], real)).toBe(1);
    const all = stderr.join("") + stdout.join("");
    expect(all).not.toContain("SECRET123");
    expect(all).toContain("credentials.toml");
    expect(all).toMatch(/line \d+/);
  });

  test("provider and model come from config.toml", async () => {
    const cfg = join(dir, "cfg", "luna");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(join(cfg, "config.toml"), '[model]\nprovider = "deepseek"\nname = "m1"\n');
    const fake = new FakeProvider([FakeProvider.text("ok")]);
    let name = "";
    deps.makeProvider = (n) => {
      name = n;
      return fake;
    };
    expect(await main(["run", "x"], deps)).toBe(0);
    expect(name).toBe("deepseek");
    expect(fake.requests[0]?.model).toBe("m1");
  });

  test("--provider other than the configured one drops the configured model", async () => {
    const cfg = join(dir, "cfg", "luna");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(
      join(cfg, "config.toml"),
      '[model]\nprovider = "anthropic"\nname = "claude-sonnet-5"\n',
    );
    const fake = new FakeProvider([FakeProvider.text("ok")]);
    deps.makeProvider = () => fake;
    expect(await main(["run", "--provider", "deepseek", "x"], deps)).toBe(0);
    expect(fake.requests[0]?.model).not.toBe("claude-sonnet-5");
    expect(fake.requests[0]?.model).toBe(PROVIDERS.deepseek?.defaultModel);
  });

  test("--provider equal to the configured one keeps the configured model", async () => {
    const cfg = join(dir, "cfg", "luna");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(
      join(cfg, "config.toml"),
      '[model]\nprovider = "anthropic"\nname = "claude-sonnet-5"\n',
    );
    const fake = new FakeProvider([FakeProvider.text("ok")]);
    deps.makeProvider = () => fake;
    expect(await main(["run", "--provider", "anthropic", "x"], deps)).toBe(0);
    expect(fake.requests[0]?.model).toBe("claude-sonnet-5");
  });

  test("--provider with --model uses the given model", async () => {
    const cfg = join(dir, "cfg", "luna");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(
      join(cfg, "config.toml"),
      '[model]\nprovider = "anthropic"\nname = "claude-sonnet-5"\n',
    );
    const fake = new FakeProvider([FakeProvider.text("ok")]);
    deps.makeProvider = () => fake;
    expect(await main(["run", "--provider", "deepseek", "--model", "m9", "x"], deps)).toBe(0);
    expect(fake.requests[0]?.model).toBe("m9");
  });

  test("an unknown provider exits 2 and lists the 16 presets", async () => {
    expect(await main(["run", "--provider", "nope", "hi"], deps)).toBe(2);
    const text = stderr.join("");
    expect(text).toContain("anthropic");
    expect(text).toContain("cerebras");
  });

  test("a missing key prints the key hint and exits 1 without a request", async () => {
    let made = false;
    let fetched = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      fetched++;
      return Promise.reject(new Error("no network in tests"));
    }) as unknown as typeof fetch;
    try {
      deps.env = { LUNA_DB: ":memory:", XDG_CONFIG_HOME: join(dir, "cfg") };
      deps.makeProvider = () => {
        made = true;
        return new FakeProvider([]);
      };
      expect(await main(["run", "--provider", "anthropic", "x"], deps)).toBe(1);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(made).toBe(false);
    expect(fetched).toBe(0);
    const text = stderr.join("");
    expect(text).toContain("luna setup");
    expect(text).toContain("console.anthropic.com");
  });

  test("a custom provider from .luna.toml is accepted", async () => {
    writeFileSync(
      join(dir, ".luna.toml"),
      '[provider.custom.local]\nbase_url = "http://localhost:9/v1"\n',
    );
    let name = "";
    deps.makeProvider = (n) => {
      name = n;
      return new FakeProvider([FakeProvider.text("ok")]);
    };
    expect(await main(["run", "--provider", "local", "x"], deps)).toBe(0);
    expect(name).toBe("local");
  });

  test("the usage line shows tokens and cost", async () => {
    deps.makeProvider = () =>
      new FakeProvider([
        [
          { type: "text_delta", text: "ok" },
          { type: "usage", usage: { ...emptyUsage(), input: 1000, output: 100 } },
          { type: "stop", reason: "end" },
        ],
      ]);
    expect(await main(["run", "--model", "claude-sonnet-4", "x"], deps)).toBe(0);
    const text = stderr.join("");
    expect(text).toContain("claude-sonnet-4");
    expect(text).toContain("1.0k in / 100 out");
    expect(text).toContain("$");
  });

  test("no usage line with --json", async () => {
    expect(await main(["run", "--json", "x"], deps)).toBe(0);
    expect(stderr.join("")).not.toContain(" in / ");
  });

  test("Ctrl+C exits 130", async () => {
    const interrupting: Provider = {
      name: "interrupting",
      stream(request: ModelRequest) {
        process.emit("SIGINT");
        return {
          [Symbol.asyncIterator]: () => ({
            next: () => Promise.reject(request.signal.reason),
          }),
        } as AsyncGenerator<ModelEvent>;
      },
    };
    deps.makeProvider = () => interrupting;
    expect(await main(["run", "x"], deps)).toBe(130);
    expect(stderr.join("")).toContain("cancelled");
  });
});
