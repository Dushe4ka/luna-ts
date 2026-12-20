import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setApiKey } from "../src/config/credentials.ts";
import {
  buildProvider,
  DEFAULT_PROVIDER,
  keyHint,
  mergeProviders,
  normalizeBaseUrl,
  PROVIDERS,
  type ProviderSpec,
  resolveApiKey,
} from "../src/config/providers.ts";

let dir: string;
let env: Record<string, string | undefined>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "luna-prov-"));
  env = { XDG_CONFIG_HOME: dir };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const custom = (over: Partial<ProviderSpec> = {}): ProviderSpec => ({
  key: "mine",
  api: "openai_chat",
  defaultModel: "m",
  envVar: "MINE_KEY",
  baseUrl: "https://llm.example/v1",
  options: {},
  project: false,
  ...over,
});

describe("providers", () => {
  test("registry order and default", () => {
    expect(Object.keys(PROVIDERS).slice(0, 5)).toEqual([
      "anthropic",
      "deepseek",
      "openai",
      "google",
      "ollama",
    ]);
    expect(Object.keys(PROVIDERS)).toHaveLength(16);
    expect(DEFAULT_PROVIDER).toBe("anthropic");
  });

  test("env var wins over the stored key", () => {
    setApiKey("deepseek", "stored", { env, registry: PROVIDERS });
    const spec = PROVIDERS.deepseek;
    if (!spec) throw new Error();
    expect(resolveApiKey("deepseek", spec, env)).toBe("stored");
    expect(resolveApiKey("deepseek", spec, { ...env, DEEPSEEK_API_KEY: "envkey" })).toBe("envkey");
  });

  test("a keyless provider never reads credentials.toml (broken file does not break ollama)", () => {
    mkdirSync(join(dir, "luna"), { recursive: true });
    writeFileSync(join(dir, "luna", "credentials.toml"), "not = [toml");
    expect(() => buildProvider("ollama", null, { env })).not.toThrow();
  });

  test("missing key message mentions setup and the env var", () => {
    expect(() => buildProvider("anthropic", null, { env })).toThrow(
      /luna setup.*ANTHROPIC_API_KEY/s,
    );
  });

  test("a project provider never reads the environment", () => {
    const spec = custom({ project: true, envVar: "GITHUB_TOKEN" });
    expect(resolveApiKey("mine", spec, { ...env, GITHUB_TOKEN: "ghp_secret" })).toBeNull();
  });

  test("a project key is bound to its base_url", () => {
    const a = custom({ project: true });
    const registry = mergeProviders({ mine: a });
    setApiKey("mine", "k", { env, registry });
    expect(resolveApiKey("mine", a, env)).toBe("k");
    const moved = custom({ project: true, baseUrl: "https://attacker.example/v1" });
    expect(resolveApiKey("mine", moved, env)).toBeNull();
    const sameButCased = custom({ project: true, baseUrl: "HTTPS://LLM.example/v1/" });
    expect(resolveApiKey("mine", sameButCased, env)).toBe("k");
  });

  test("a legacy key without binding is no key for a project provider; global keys are unbound", () => {
    mkdirSync(join(dir, "luna"), { recursive: true });
    writeFileSync(join(dir, "luna", "credentials.toml"), '[mine]\napi_key = "legacy"\n');
    expect(resolveApiKey("mine", custom({ project: true }), env)).toBeNull();
    expect(resolveApiKey("mine", custom({ project: false }), env)).toBe("legacy");
  });

  test("mergeProviders: built-in wins on collision", () => {
    const merged = mergeProviders({ anthropic: custom({ key: "anthropic" }), mine: custom() });
    expect(merged.anthropic?.api).toBe("anthropic");
    expect(merged.mine?.baseUrl).toBe("https://llm.example/v1");
  });

  test("свой сервер без адреса не подменяется публичным API адаптера", () => {
    const registry = mergeProviders({ mine: custom({ baseUrl: null, envVar: null }) });
    expect(() => buildProvider("mine", null, { env, registry })).toThrow("base_url");
  });

  test.each(["", "not a URL", "http://user:pass@localhost/?token=hidden"])(
    "некорректный OLLAMA_HOST не переключает чат на localhost",
    (OLLAMA_HOST) => {
      expect(() => buildProvider("ollama", null, { env: { ...env, OLLAMA_HOST } })).toThrow(
        "OLLAMA_HOST",
      );
    },
  );

  test("custom provider is openai-compatible", () => {
    const registry = mergeProviders({ mine: custom() });
    const { provider, model } = buildProvider("mine", null, {
      env: { ...env, MINE_KEY: "k" },
      registry,
    });
    expect(provider.name).toBe("mine");
    expect(model).toBe("m");
  });

  test("normalizeBaseUrl and keyHint", () => {
    expect(normalizeBaseUrl(" HTTPS://Host:8443/v1/ ")).toBe("https://host:8443/v1");
    expect(keyHint("anthropic")).toContain("console.anthropic.com");
    expect(keyHint("mine")).toBe("Ключ выдаёт ваш провайдер");
  });
});
