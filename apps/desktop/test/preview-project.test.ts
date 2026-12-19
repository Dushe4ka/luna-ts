import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

test("worker упакован отдельно от app.asar", async () => {
  const desktop = resolve(import.meta.dir, "..");
  const config = Bun.YAML.parse(await readFile(join(desktop, "electron-builder.yml"), "utf8")) as {
    files: string[];
    asarUnpack: string[];
  };
  const script = "resources/preview-project.cjs";
  expect(config.files).toContain(script);
  expect(config.asarUnpack).toContain(script);
});
