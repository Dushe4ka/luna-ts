import { describe, expect, test } from "bun:test";
import { FakeProvider, ModelRoles } from "@luna/core";

const base = new FakeProvider([]);
const other = new FakeProvider([]);

describe("ModelRoles", () => {
  test("a role resolves to its model on the default provider, or a provider pair", () => {
    const roles = new ModelRoles({ fast: "small", summarize: { provider: other, model: "cheap" } });
    expect(roles.get("fast", base, "big")).toEqual({ provider: base, model: "small" });
    expect(roles.get("summarize", base, "big")).toEqual({ provider: other, model: "cheap" });
    expect(roles.get("plan", base, "big")).toEqual({ provider: base, model: "big" });
  });

  test("strong falls back to plan, then to the default", () => {
    expect(new ModelRoles({ plan: "p" }).get("strong", base, "d").model).toBe("p");
    expect(new ModelRoles({}).get("strong", base, "d").model).toBe("d");
    expect(new ModelRoles({ strong: "s", plan: "p" }).get("strong", base, "d").model).toBe("s");
  });

  test("an image turn uses the vision model only when the default cannot see", () => {
    const roles = new ModelRoles({ vision: "claude-sonnet-4" });
    expect(roles.forTurn(base, "deepseek-chat", { images: true, plan: false })).toMatchObject({
      model: "claude-sonnet-4",
      role: "vision",
    });
    expect(roles.forTurn(base, "claude-opus-4", { images: true, plan: false }).role).toBeNull();
  });

  test("plan mode uses the plan model; strong is never used for ordinary turns", () => {
    const roles = new ModelRoles({ plan: "p", strong: "s" });
    expect(roles.forTurn(base, "d", { images: false, plan: true })).toMatchObject({
      model: "p",
      role: "plan",
    });
    expect(roles.forTurn(base, "d", { images: false, plan: false })).toMatchObject({
      model: "d",
      role: null,
    });
  });
});
