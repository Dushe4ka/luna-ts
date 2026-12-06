import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runArgv, toAbsPath } from "@luna/core";
import {
  BadApiKeyError,
  credentialsPath,
  getApiKey,
  LunaConfigError,
  loadCredentials,
  maskKey,
  setApiKey,
  unsetApiKey,
} from "../src/config/credentials.ts";
import { writePrivate } from "../src/config/files.ts";
import { PROVIDERS, type ProviderSpec } from "../src/config/providers.ts";

let dir: string;
let env: Record<string, string | undefined>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "luna-cred-"));
  env = { XDG_CONFIG_HOME: dir };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const reg = PROVIDERS;
const path = () => credentialsPath(env);

describe("credentials", () => {
  test("set/get round trip; missing key is null", () => {
    expect(getApiKey("anthropic", env)).toBeNull();
    setApiKey("anthropic", "  sk-ant-1  ", { env, registry: reg });
    expect(getApiKey("anthropic", env)).toBe("sk-ant-1");
  });

  test("path follows XDG", () => {
    expect(path()).toBe(join(dir, "luna", "credentials.toml"));
  });

  test.skipIf(process.platform === "win32")("file is 0600 and never world-readable", () => {
    setApiKey("anthropic", "k1", { env, registry: reg });
    expect(statSync(path()).mode & 0o777).toBe(0o600);
  });

  test("a second provider does not clobber the first; unset removes", () => {
    setApiKey("anthropic", "a", { env, registry: reg });
    setApiKey("deepseek", "d", { env, registry: reg });
    expect(getApiKey("anthropic", env)).toBe("a");
    expect(unsetApiKey("anthropic", { env })).toBe(true);
    expect(unsetApiKey("anthropic", { env })).toBe(false);
    expect(getApiKey("deepseek", env)).toBe("d");
  });

  test("unknown provider is rejected", () => {
    expect(() => setApiKey("nope", "k", { env, registry: reg })).toThrow(LunaConfigError);
  });

  test("keys with control chars, whitespace or non-ASCII are refused", () => {
    for (const bad of ["a b", "a\nb", "ключ", "a\u0000b", "", "   ", "a\ud800"]) {
      expect(() => setApiKey("anthropic", bad, { env, registry: reg })).toThrow(LunaConfigError);
    }
    expect(() => setApiKey("anthropic", "a b", { env, registry: reg })).toThrow(BadApiKeyError);
    expect(existsSync(path())).toBe(false);
  });

  test("quote and backslash in a key round trip", () => {
    setApiKey("anthropic", 'a"b\\c', { env, registry: reg });
    expect(getApiKey("anthropic", env)).toBe('a"b\\c');
  });

  test("dotted custom provider names round trip; injecting names are refused", () => {
    const custom: Record<string, ProviderSpec> = {
      ...reg,
      "my.llm": {
        key: "my.llm",
        api: "openai_chat",
        defaultModel: "m",
        envVar: "X",
        baseUrl: "http://h",
        options: {},
        project: false,
      },
      "a]\n[b": {
        key: "a]\n[b",
        api: "openai_chat",
        defaultModel: "m",
        envVar: "X",
        baseUrl: "http://h",
        options: {},
        project: false,
      },
    };
    setApiKey("my.llm", "k", { env, registry: custom });
    expect(getApiKey("my.llm", env)).toBe("k");
    expect(() => setApiKey("a]\n[b", "k", { env, registry: custom })).toThrow("may contain only");
  });

  test("legacy nested tables are preserved, not stringified", () => {
    mkdirSync(join(dir, "luna"), { recursive: true });
    writeFileSync(path(), '[my.llm]\napi_key = "old"\n[anthropic]\napi_key = "a"\n');
    setApiKey("deepseek", "d", { env, registry: reg });
    const data = loadCredentials(env);
    expect((data.my as Record<string, Record<string, unknown>>).llm?.api_key).toBe("old");
  });

  test("a broken file names the file and line, never the key", () => {
    mkdirSync(join(dir, "luna"), { recursive: true });
    writeFileSync(path(), '[anthropic]\napi_key = "sk-SECRET-123\n');
    const err = (() => {
      try {
        getApiKey("anthropic", env);
      } catch (e) {
        return e as Error;
      }
      return null;
    })();
    expect(err).toBeInstanceOf(LunaConfigError);
    expect(err?.message).toContain("credentials.toml");
    expect(err?.message).not.toContain("SECRET");
  });

  test.skipIf(process.platform === "win32")(
    "a stow-style symlink is written through to its target",
    () => {
      const real = join(dir, "dotfiles-credentials.toml");
      writeFileSync(real, "");
      mkdirSync(join(dir, "luna"), { recursive: true });
      symlinkSync(real, path());
      setApiKey("anthropic", "k", { env, registry: reg });
      expect(readFileSync(real, "utf8")).toContain('api_key = "k"');
    },
  );

  test("a failed atomic write leaves the old file intact and no temp files", () => {
    setApiKey("anthropic", "old", { env, registry: reg });
    // rename поверх непустого каталога падает уже после записи временного файла
    const blocked = join(dir, "blocked");
    mkdirSync(join(blocked, "inner"), { recursive: true });
    expect(() => writePrivate(blocked, "x")).toThrow();
    expect(readdirSync(dir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    expect(existsSync(join(blocked, "inner"))).toBe(true);
    expect(() => setApiKey("anthropic", "bad key", { env, registry: reg })).toThrow();
    expect(getApiKey("anthropic", env)).toBe("old");
    expect(readdirSync(join(dir, "luna")).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  test("unset without a file creates nothing", () => {
    expect(unsetApiKey("anthropic", { env })).toBe(false);
    expect(existsSync(join(dir, "luna"))).toBe(false);
  });

  test("prototype-polluting provider names are refused", () => {
    const custom: Record<string, ProviderSpec> = {};
    for (const name of ["__proto__", "constructor", "prototype"]) {
      const spec = { ...reg.anthropic, key: name } as ProviderSpec;
      Object.defineProperty(custom, name, { value: spec, enumerable: true });
      expect(() => setApiKey(name, "k", { env, registry: custom })).toThrow(LunaConfigError);
    }
    expect(existsSync(path())).toBe(false);
  });

  test("mask", () => {
    expect(maskKey("sk-abcd1234")).toBe("****1234");
    expect(maskKey("")).toBe("****");
  });

  test("concurrent writers in separate processes never lose a key", async () => {
    const writer = join(import.meta.dir, "fixtures", "lock-writer.ts");
    const runs = ["anthropic", "deepseek", "google", "mistral"].map((p) =>
      runArgv([process.execPath, writer, p], {
        cwd: toAbsPath(dir),
        env: { ...process.env, XDG_CONFIG_HOME: dir },
        timeoutMs: 20_000,
      }),
    );
    for (const r of await Promise.all(runs)) expect(r.exitCode).toBe(0);
    for (const p of ["anthropic", "deepseek", "google", "mistral"])
      expect(getApiKey(p, env)).toBe(`key-${p}`);
  }, 30_000);
});
