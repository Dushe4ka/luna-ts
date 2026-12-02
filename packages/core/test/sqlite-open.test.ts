import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUSY_TIMEOUT_MS, isBusy, openSqlite, runArgv, toAbsPath } from "@luna/core";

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

test("openSqlite retries a busy open and rethrows other errors", () => {
  dir = mkdtempSync(join(tmpdir(), "sqlite-open-"));
  const path = join(dir, "luna.db");
  let calls = 0;
  const db = openSqlite(path, {
    wal: true,
    schema: (d) => {
      calls++;
      if (calls < 3) throw Object.assign(new Error("database is locked"), { errno: 5 });
      d.run("CREATE TABLE t(x)");
    },
  });
  expect(calls).toBe(3);
  db.close();
  expect(() =>
    openSqlite(path, {
      schema: () => {
        throw new Error("boom");
      },
    }),
  ).toThrow("boom");
  expect(isBusy(Object.assign(new Error("x"), { code: "SQLITE_BUSY_SNAPSHOT" }))).toBe(true);
  expect(isBusy(new Error("no such table"))).toBe(false);
});

test("the total open deadline is bounded even while another connection holds the lock", () => {
  dir = mkdtempSync(join(tmpdir(), "sqlite-open-"));
  const path = join(dir, "luna.db");
  const holder = openSqlite(path, { wal: true });
  holder.run("BEGIN IMMEDIATE");
  try {
    const started = Date.now();
    expect(() =>
      openSqlite(path, { timeoutMs: 300, schema: (d) => d.run("CREATE TABLE t(x)") }),
    ).toThrow();
    // прежде последняя попытка ждала полный busy_timeout (30 с)
    expect(Date.now() - started).toBeLessThan(2000);
  } finally {
    holder.run("ROLLBACK");
    holder.close();
  }
});

test("an opened database keeps the full busy_timeout", () => {
  dir = mkdtempSync(join(tmpdir(), "sqlite-open-"));
  const db = openSqlite(join(dir, "luna.db"), { timeoutMs: 300 });
  try {
    const row = db.query("PRAGMA busy_timeout").get() as Record<string, number>;
    expect(Object.values(row)[0]).toBe(BUSY_TIMEOUT_MS);
  } finally {
    db.close();
  }
});
