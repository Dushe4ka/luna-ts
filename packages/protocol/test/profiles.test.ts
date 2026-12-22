import { expect, test } from "bun:test";
import { LeadProfile, PortableProfile, ProfileChoice, ProfileSpec } from "../src/index.ts";

const base: ProfileSpec = {
  name: "Разбор",
  instructions: "",
  target: "inherit",
  capabilities: ["read"],
  components: [],
  plugins: [],
  delegates: [],
};
test("профиль строгий на всех уровнях и не принимает настройки подключения", () => {
  expect(ProfileSpec.parse(base)).toEqual(base);
  for (const invalid of [
    { name: "  " },
    { name: "x".repeat(81) },
    { instructions: "x".repeat(8001) },
    { apiKey: "CANARY" },
    { capabilities: ["all"] },
    { target: { provider: "fake", model: "test", env: {} } },
    { delegates: ["x", "x"] },
    { components: [{ scope: "user", name: "x", kind: "mcp", command: "bad" }] },
  ]) {
    expect(ProfileSpec.safeParse({ ...base, ...invalid }).success).toBe(false);
  }
  expect(
    PortableProfile.safeParse({ version: 2, format: "luna-profile", spec: base }).success,
  ).toBe(false);
  expect(
    ProfileChoice.safeParse({ ref: { scope: "builtin", id: "main" }, revision: "1", reviewId: "" })
      .success,
  ).toBe(false);
});
test("источники различаются, повтор ссылки запрещён", () => {
  const item = { scope: "project", kind: "skill", name: "tables" };
  expect(ProfileSpec.safeParse({ ...base, components: [item, item] }).success).toBe(false);
  expect(
    ProfileSpec.safeParse({ ...base, components: [item, { ...item, scope: "user" }] }).success,
  ).toBe(true);
});

test("разрешения на поручения различают область, старые записи остаются без них", () => {
  const ref = { id: "same", scope: "user" };
  expect(ProfileSpec.safeParse({ ...base, assignments: [ref, ref] }).success).toBe(false);
  expect(
    ProfileSpec.parse({ ...base, assignments: [ref, { ...ref, scope: "project" }] }).assignments,
  ).toHaveLength(2);
  expect(ProfileSpec.parse(base).assignments).toBeUndefined();
});

test("переносимый профиль и ведущий принимают только индексы семи портретов", () => {
  const lead: LeadProfile = {
    ref: { scope: "user", id: "local" },
    revision: "1",
    reviewId: "preview",
    name: base.name,
    status: "ready",
  };
  const file: PortableProfile = { format: "luna-profile", version: 1, spec: base };
  expect(PortableProfile.parse(file)).toEqual(file);
  expect(LeadProfile.parse(lead)).toEqual(lead);
  for (const avatar of [0, 1, 2, 3, 4, 5, 6]) {
    const spec = { ...base, avatar };
    expect(PortableProfile.parse({ ...file, spec }).spec).toEqual(spec);
    expect(LeadProfile.parse({ ...lead, avatar }).avatar).toBe(avatar);
  }
  for (const avatar of [-1, 7, 0.5, "1", null, NaN]) {
    expect(ProfileSpec.safeParse({ ...base, avatar }).success).toBe(false);
    expect(LeadProfile.safeParse({ ...lead, avatar }).success).toBe(false);
  }
});
