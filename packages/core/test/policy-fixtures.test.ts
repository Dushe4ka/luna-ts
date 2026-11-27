import { expect, test } from "bun:test";
import { loadFixture } from "./fixtures/policy/load.ts";

for (const name of ["shlex", "fnmatch", "rules"] as const) {
  test(`fixture ${name} loads and is non-empty`, async () => {
    const rows = await loadFixture<unknown[]>(name);
    expect(rows.length).toBeGreaterThan(0);
  });
}

test("fixture split loads and is non-empty", async () => {
  const data = await loadFixture<{ rows: unknown[]; words: unknown[] }>("split");
  expect(data.rows.length).toBeGreaterThan(0);
  expect(data.words.length).toBeGreaterThan(0);
});
