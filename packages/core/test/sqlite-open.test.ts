import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runArgv, toAbsPath } from "@luna/core";

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

// `PRAGMA busy_timeout` до `journal_mode=WAL`: иначе переход свежей базы в WAL в соседнем
// процессе (сервер и клиент открывают `luna.db` одновременно) даёт SQLITE_BUSY сразу.
test("concurrent opens of a fresh database all succeed", async () => {
  dir = mkdtempSync(join(tmpdir(), "sqlite-open-"));
  const core = join(import.meta.dir, "..", "src", "index.ts");
  const script = join(dir, "open.ts");
  writeFileSync(
    script,
    `import { EventLog, ProjectIndex, toAbsPath } from ${JSON.stringify(core)};
const path = process.argv[2];
const order = process.argv[3];
const openIndex = () => {
  const index = new ProjectIndex(path);
  index.trust(toAbsPath(path + "-proj")); // база не открылась — LunaError
  index.close();
};
const openLog = () => new EventLog(path).close();
if (order === "index") { openIndex(); openLog(); } else { openLog(); openIndex(); }
console.log("ok");
`,
  );
  for (let round = 0; round < 3; round++) {
    const db = join(dir, `luna-${round}.db`);
    const runs = Array.from({ length: 8 }, (_, i) =>
      runArgv([process.execPath, script, db, i % 2 ? "index" : "log"], {
        cwd: toAbsPath(dir),
        timeoutMs: 60_000,
        env: { PATH: process.env.PATH },
      }),
    );
    for (const result of await Promise.all(runs)) {
      expect(result.output.trim()).toBe("ok");
      expect(result.exitCode).toBe(0);
    }
  }
}, 120_000);
