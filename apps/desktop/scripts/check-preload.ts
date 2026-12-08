// Проверка после сборки: sandbox-preload должен быть CommonJS (без top-level import/export).
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = join(import.meta.dirname, "../out/preload");
const files = readdirSync(dir).filter((f) => f.endsWith(".cjs"));
if (files.length === 0) {
  console.error(`check-preload: в ${dir} нет *.cjs`);
  process.exit(1);
}
let bad = false;
for (const f of files) {
  const src = readFileSync(join(dir, f), "utf8");
  if (/^\s*(import|export)\s/m.test(src)) {
    console.error(`check-preload: ${f} содержит ESM import/export`);
    bad = true;
  }
}
process.exit(bad ? 1 : 0);
