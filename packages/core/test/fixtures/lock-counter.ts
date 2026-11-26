/** Второй процесс для filelock.test.ts: `count` раз увеличивает счётчик под async-lock. */
import { readFileSync, writeFileSync } from "node:fs";
import { withFileLockAsync } from "../../src/platform/filelock.ts";

const [lock = "", counter = "", count = "0"] = process.argv.slice(2);
for (let k = 0; k < Number(count); k++) {
  await withFileLockAsync(lock, async () => {
    const value = Number(readFileSync(counter, "utf8"));
    await Bun.sleep(1);
    writeFileSync(counter, String(value + 1));
  });
}
