import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

// bun test из корня монорепозитория берёт корневой tsconfig (JSX — @opentui/react для TUI);
// поэтому каждый .tsx десктопа явно называет React первой строкой.
test("каждый .tsx десктопа начинается с @jsxImportSource react", () => {
  const files = [...new Bun.Glob("{src,test}/**/*.tsx").scanSync({ cwd: root })];
  expect(files.length).toBeGreaterThan(0);
  const missing = files.filter(
    (f) => !readFileSync(join(root, f), "utf8").startsWith("/** @jsxImportSource react */"),
  );
  expect(missing).toEqual([]);
});
