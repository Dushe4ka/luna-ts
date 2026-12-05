import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type FetchLike,
  loadPricingCache,
  OPENROUTER_MODELS_URL,
  PRICING_CACHE_FILE,
} from "@luna/core";
import { type CliDeps, main } from "../src/cli.ts";

let tmp: string;
let configDir: string;
let stdout: string[];
let stderr: string[];
let deps: CliDeps;
let calls: string[];

const out = () => stdout.join("");
const err = () => stderr.join("");
const cacheFile = () => join(configDir, PRICING_CACHE_FILE);

function fakeFetch(body: string, status = 200): FetchLike {
  return async (url) => {
    calls.push(url);
    return new Response(body, { status });
  };
}

const GOOD = JSON.stringify({
  data: [
    {
      id: "anthropic/claude-sonnet-4",
      pricing: { prompt: "0.000003", completion: "0.000015", input_cache_read: "0.0000003" },
    },
    { id: "openai/gpt-5", pricing: { prompt: "0.00000125", completion: "0.00001" } },
    { id: "openrouter/auto", pricing: { prompt: "-1", completion: "-1" } },
  ],
});

beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "кли-models-")));
  configDir = join(tmp, ".config", "luna");
  stdout = [];
  stderr = [];
  calls = [];
  deps = {
    env: {
      HOME: join(tmp, "home"),
      XDG_CONFIG_HOME: join(tmp, ".config"),
      XDG_STATE_HOME: join(tmp, "state"),
      LUNA_DB: join(tmp, "luna.db"),
    },
    out: (t) => stdout.push(t),
    err: (t) => stderr.push(t),
    cwd: tmp,
    fetch: fakeFetch(GOOD),
  };
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe("luna models update", () => {
  test("one GET to the OpenRouter catalog, prices saved to the config dir", async () => {
    expect(await main(["models", "update"], deps)).toBe(0);
    expect(calls).toEqual([OPENROUTER_MODELS_URL]);
    expect(out()).toBe(`saved prices for 2 models to ${cacheFile()}\n`);
    const cache = loadPricingCache(configDir);
    expect(cache?.models).toEqual({
      "anthropic/claude-sonnet-4": { input: 3, output: 15, cache_read: 0.3 },
      "openai/gpt-5": { input: 1.25, output: 10 },
    });
    const raw = JSON.parse(readFileSync(cacheFile(), "utf8"));
    expect(raw.source).toBe(OPENROUTER_MODELS_URL);
    expect(Date.parse(raw.fetched_at)).not.toBeNaN();
    // временных файлов атомарной записи не остаётся
    expect(readdirSync(configDir)).toEqual([PRICING_CACHE_FILE]);
  });

  test("a broken answer reports an error and keeps the old cache", async () => {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(cacheFile(), "OLD");
    for (const [body, status, needle] of [
      ["{not json", 200, "unexpected answer from OpenRouter"],
      [
        JSON.stringify({ data: [{ id: "a/b", pricing: { prompt: "x" } }] }),
        200,
        "no usable prices",
      ],
      ["", 500, "OpenRouter answered HTTP 500"],
    ] as const) {
      stderr = [];
      deps.fetch = fakeFetch(body, status);
      expect(await main(["models", "update"], deps)).toBe(1);
      expect(err()).toStartWith("error: ");
      expect(err()).toContain(needle);
      expect(readFileSync(cacheFile(), "utf8")).toBe("OLD");
    }
  });

  test("a cache too large to read back is not written, the old one stays", async () => {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(cacheFile(), "OLD");
    const data = Array.from({ length: 20_000 }, (_, i) => ({
      id: `vendor/model-${i}`,
      pricing: { prompt: "0.000001", completion: "0.000002" },
    }));
    deps.fetch = fakeFetch(JSON.stringify({ data }));
    expect(await main(["models", "update"], deps)).toBe(1);
    expect(err()).toStartWith("error: the price cache would be too large (");
    expect(readFileSync(cacheFile(), "utf8")).toBe("OLD");
  });

  test("a network failure is reported, no cache is created", async () => {
    deps.fetch = async () => {
      throw new TypeError("getaddrinfo ENOTFOUND openrouter.ai");
    };
    expect(await main(["models", "update"], deps)).toBe(1);
    expect(err()).toBe("error: could not reach OpenRouter: getaddrinfo ENOTFOUND openrouter.ai\n");
    expect(existsSync(cacheFile())).toBe(false);
  });

  test("`luna models` without a subcommand prints usage like other groups", async () => {
    expect(await main(["models"], deps)).toBe(2);
    expect(err()).toBe(
      "usage: luna models [-h] {update} ...\n" +
        "luna models: error: the following arguments are required: cmd\n",
    );
    expect(calls).toEqual([]);
  });

  test("help and unknown subcommands", async () => {
    expect(await main(["models", "update", "--help"], deps)).toBe(0);
    expect(out()).toBe("usage: luna models update [-h]\n");
    expect(await main(["models", "refresh"], deps)).toBe(2);
    expect(err()).toContain("argument cmd: invalid choice: 'refresh' (choose from 'update')");
    expect(await main(["models", "update", "extra"], deps)).toBe(2);
    expect(err()).toContain("unrecognized arguments: extra");
    expect(calls).toEqual([]);
  });
});
