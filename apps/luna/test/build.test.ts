import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

// Бинарник по умолчанию подхватывает `.env` и `bunfig.toml` из cwd — до проверки доверия:
// preload из bunfig выполнил бы код, а `.env` подменил бы LUNA_DB / LUNA_YOLO.
const NO_AUTOLOAD = [
  "--no-compile-autoload-dotenv",
  "--no-compile-autoload-bunfig",
  "--no-compile-autoload-tsconfig",
  "--no-compile-autoload-package-json",
];

describe("build of the luna binary", () => {
  test("the build script disables every cwd autoload", () => {
    const scripts = JSON.parse(read("package.json")).scripts as Record<string, string>;
    const compiles = Object.values(scripts).filter((s) => s.includes("--compile"));
    expect(compiles.length).toBeGreaterThan(0);
    for (const script of compiles) for (const flag of NO_AUTOLOAD) expect(script).toContain(flag);
  });

  test("CI builds only through the script and runs the untrusted-folder smoke", () => {
    const ci = read(".github/workflows/ci.yml");
    const builds = ci.split("\n").filter((line) => /\bbun build\b|--compile/.test(line));
    expect(builds).toEqual([]);
    expect(ci).toContain("run: bun run build");
    expect(ci).toContain("run: bun run smoke");
  });
});
