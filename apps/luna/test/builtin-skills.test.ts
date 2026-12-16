import { expect, test } from "bun:test";
import { builtinSkills } from "../src/extensions/builtin-skills.ts";
import { builtinMcp } from "../src/extensions/builtins.ts";

test("в разработке без PI встроенный каталог пуст", () => {
  expect(builtinSkills).toEqual([]);
  expect(builtinMcp).toEqual([]);
});
