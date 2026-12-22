import { expect, test } from "bun:test";
import { ProfileRecord } from "@luna/protocol";
import { builtins } from "../src/profiles/presets.ts";

test("четыре встроенных профиля, права специалистов ограничены", () => {
  const all = builtins();
  expect(all.map((p) => p.ref.id)).toEqual(["main", "analyst", "developer", "reviewer"]);
  for (const p of all) expect(ProfileRecord.parse(p)).toEqual(p);
  expect(all[3]?.spec.capabilities).toEqual(["read"]);
  expect(all[2]?.spec.capabilities).toContain("write");
  expect(all[1]?.spec.components).toEqual([]);
});
