import { describe, expect, test } from "bun:test";
import { FakeProvider } from "@luna/core";
import type { LunaConfig } from "../src/config/config.ts";
import { mergeProviders } from "../src/config/providers.ts";
import { rolesFromConfig } from "../src/config/roles.ts";

const cfg = (roles: Record<string, string>, fastModel: string | null = null) =>
  ({ roles, fastModel }) as unknown as LunaConfig;
const env = { DEEPSEEK_API_KEY: "k" };
const base = new FakeProvider([]);

describe("rolesFromConfig", () => {
  test("plain model on the same provider; provider:model builds another adapter", () => {
    const roles = rolesFromConfig(
      cfg({ fast: "small", strong: "deepseek:big" }),
      mergeProviders({}),
      env,
    );
    expect(roles.get("fast", base, "d")).toEqual({ provider: base, model: "small" });
    const strong = roles.get("strong", base, "d");
    expect(strong.provider.name).toBe("deepseek");
    expect(strong.model).toBe("big");
  });

  test("an ollama family:tag id is a model, not a provider", () => {
    const roles = rolesFromConfig(cfg({ fast: "qwen:7b" }), mergeProviders({}), env);
    expect(roles.get("fast", base, "d").model).toBe("qwen:7b");
  });

  test("a near-miss provider prefix is an error with a suggestion", () => {
    expect(() => rolesFromConfig(cfg({ fast: "deepsek:x" }), mergeProviders({}), env)).toThrow(
      "model role 'fast': 'deepsek' is not a known provider; did you mean 'deepseek'? " +
        "(write deepseek:x or drop the prefix)",
    );
  });

  test("a far-off prefix stays part of the model id", () => {
    const roles = rolesFromConfig(cfg({ plan: "org:model" }), mergeProviders({}), env);
    expect(roles.get("plan", base, "d").model).toBe("org:model");
  });

  test("unknown role is an error; fastModel aliases roles.fast", () => {
    expect(() => rolesFromConfig(cfg({ huge: "x" }), mergeProviders({}), env)).toThrow(
      "unknown model role 'huge'",
    );
    expect(
      rolesFromConfig(cfg({}, "tiny"), mergeProviders({}), env).get("fast", base, "d").model,
    ).toBe("tiny");
  });
});
