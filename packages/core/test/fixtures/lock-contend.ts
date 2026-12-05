/**
 * Участник гонки для filelock.test.ts: ждёт общего старта, один раз пробует `tryFileLock`,
 * пишет результат и, если lock достался, держит его до сигнала `done`.
 */
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tryFileLock } from "../../src/platform/filelock.ts";

const [lock = "", dir = "", id = ""] = process.argv.slice(2);
const waitFile = async (name: string) => {
  const deadline = Date.now() + 120_000;
  while (!existsSync(join(dir, name))) {
    if (Date.now() > deadline) process.exit(3);
    await Bun.sleep(2);
  }
};

writeFileSync(join(dir, `ready-${id}`), "");
await waitFile("go");
const release = tryFileLock(lock, { staleMs: 600_000 });
// Атомарно: родитель видит `result-<id>` только с готовым содержимым, не пустым.
writeFileSync(join(dir, `result-${id}.tmp`), release ? "got" : "busy");
renameSync(join(dir, `result-${id}.tmp`), join(dir, `result-${id}`));
await waitFile("done");
release?.();
