/** Журнал сборок: запуски, версии профилей, уведомления, meta (порт `test_assemblies.py`). */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AssemblyLog,
  EventLog,
  type RecordInput,
  type RunRecord,
  runArgv,
  runSuccess,
  TASK_HEAD,
  toAbsPath,
} from "@luna/core";

let dir = "";
let journal: AssemblyLog;

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "assemblies-")));
  journal = new AssemblyLog(join(dir, "db", "s.db"));
});

afterEach(() => {
  journal.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function rec(overrides: Partial<RecordInput> = {}, log: AssemblyLog = journal): RunRecord {
  return log.record({
    workdir: "/w",
    parentSession: "p1",
    childSession: "c1",
    baseProfile: "general-purpose",
    dynamic: true,
    spec: { name: "general-purpose", prompt: "Write migrations", tools: ["read_file"] },
    task: "add a column",
    ok: true,
    cancelled: false,
    hitMaxSteps: false,
    steps: 3,
    cost: 0.01,
    ...overrides,
  });
}

test("record roundtrip and task head", () => {
  const r = rec({ task: "x".repeat(500), mutating: ["mcp__db__write"] });
  const got = journal.get(r.id);
  expect(got).toEqual(r);
  expect(got?.taskHead.length).toBe(TASK_HEAD);
  expect(got?.mutating).toEqual(["mcp__db__write"]);
  expect(got?.spec.prompt).toBe("Write migrations");
  expect(got?.profileName).toBeNull();
  expect(journal.get(999)).toBeNull();
});

test("task head counts code points, not UTF-16 units", () => {
  const r = rec({ task: "😀".repeat(300) });
  expect(Array.from(r.taskHead)).toHaveLength(TASK_HEAD);
  expect(journal.get(r.id)?.taskHead).toBe(r.taskHead);
});

test.each([
  [true, false, false, true],
  [false, false, false, false],
  [true, true, false, false],
  [true, false, true, false],
])("success rule ok=%p cancelled=%p hit=%p → %p", (ok, cancelled, hitMaxSteps, success) => {
  expect(runSuccess(rec({ ok, cancelled, hitMaxSteps }))).toBe(success);
});

test("pending: newest limit in id order, and mark", () => {
  const ids = Array.from({ length: 5 }, () => rec().id);
  expect(journal.pending(3).map((r) => r.id)).toEqual(ids.slice(2));
  journal.mark(ids.slice(3), "migration-writer");
  expect(journal.pending().map((r) => r.id)).toEqual(ids.slice(0, 3));
  expect(journal.get(ids[4] as number)?.profileName).toBe("migration-writer");
  expect(journal.lastId()).toBe(ids.at(-1) as number);
  expect(journal.countAfter(ids[1] as number)).toBe(3);
});

test("lastId of an empty journal is 0", () => {
  expect(journal.lastId()).toBe(0);
  expect(journal.countAfter(0)).toBe(0);
});

test("recentFor a profile, newest first", () => {
  const a = rec({ baseProfile: "x" }).id;
  rec({ baseProfile: "y" });
  const b = rec({ baseProfile: "x" }).id;
  expect(journal.recentFor("x").map((r) => r.id)).toEqual([b, a]);
});

test("recentFor filters by afterTs, dynamic and workdir", () => {
  const old = rec({ baseProfile: "x", now: 10 }).id;
  const stat = rec({ baseProfile: "x", dynamic: false, now: 20 }).id;
  const other = rec({ baseProfile: "x", workdir: "/o", now: 30 }).id;
  expect(journal.recentFor("x", 10, { afterTs: 10 }).map((r) => r.id)).toEqual([other, stat]);
  expect(journal.recentFor("x", 10, { afterTs: null }).map((r) => r.id)).toEqual([
    other,
    stat,
    old,
  ]);
  expect(journal.recentFor("x", 10, { dynamic: false }).map((r) => r.id)).toEqual([stat]);
  expect(journal.recentFor("x", 10, { dynamic: true }).map((r) => r.id)).toEqual([other, old]);
  expect(journal.recentFor("x", 10, { workdir: "/w" }).map((r) => r.id)).toEqual([stat, old]);
  expect(journal.recentFor("x", 1).map((r) => r.id)).toEqual([other]);
});

test("versions and undone", () => {
  const v1 = journal.addVersion({
    name: "m",
    path: "/u.toml",
    action: "save",
    version: 1,
    spec: { prompt: "a" },
    prev: null,
  });
  const v2 = journal.addVersion({
    name: "m",
    path: "/u.toml",
    action: "update",
    version: 2,
    spec: { prompt: "b" },
    prev: { prompt: "a" },
  });
  journal.addVersion({
    name: "other",
    path: "/u.toml",
    action: "save",
    version: 1,
    spec: {},
    prev: null,
  });
  expect(journal.versions("m").map((v) => v.id)).toEqual([v2.id, v1.id]);
  expect(journal.versions("m")[1]).toEqual(v1);
  journal.setUndone(v2.id);
  expect(journal.versions("m")[0]?.undone).toBe(true);
  expect(journal.versions()).toHaveLength(3);
  expect(journal.versions(null, 1)).toHaveLength(1);
});

test("notices drain once", () => {
  journal.pushNotice("info", "one");
  journal.pushNotice("warn", "two");
  expect(journal.drainNotices()).toEqual([
    ["info", "one"],
    ["warn", "two"],
  ]);
  expect(journal.drainNotices()).toEqual([]);
});

test("meta and claim", () => {
  expect(journal.getMeta("k")).toBeNull();
  expect(journal.claimMeta("k", { expect: null, value: "1" })).toBe(true);
  expect(journal.claimMeta("k", { expect: null, value: "2" })).toBe(false);
  expect(journal.claimMeta("k", { expect: "1", value: "2" })).toBe(true);
  expect(journal.getMeta("k")).toBe("2");
  journal.setMeta("k", "3");
  expect(journal.getMeta("k")).toBe("3");
});

test("claim is atomic across connections", async () => {
  const path = join(dir, "luna.db");
  const logs = Array.from({ length: 4 }, () => new AssemblyLog(path));
  try {
    const results = await Promise.all(
      logs.map((log, i) =>
        Promise.resolve().then(() =>
          log.claimMeta("distill_last_ts", { expect: null, value: String(i) }),
        ),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
  } finally {
    for (const log of logs) log.close();
  }
});

// без SYSTEMROOT/TEMP/TMP/USERPROFILE bun на Windows может не запуститься; остальное — не передаём
function childEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["PATH", "SYSTEMROOT", "TEMP", "TMP", "USERPROFILE"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

// настоящая гонка: четыре процесса одновременно делают `claimMeta` с одним `expect`
test("claim is atomic across processes", async () => {
  const core = join(import.meta.dir, "..", "src", "index.ts");
  const script = join(dir, "claim.ts");
  writeFileSync(
    script,
    `import { AssemblyLog } from ${JSON.stringify(core)};
const log = new AssemblyLog(process.argv[2]);
const start = Number(process.argv[3]);
while (Date.now() < start) {}
console.log(log.claimMeta("lock", { expect: null, value: process.argv[4] }) ? "won" : "lost");
log.close();
`,
  );
  const path = join(dir, "race.db");
  new AssemblyLog(path).close(); // схема создана заранее: гонка — только за claim
  const start = String(Date.now() + 1500);
  const runs = Array.from({ length: 4 }, (_, i) =>
    runArgv([process.execPath, script, path, start, String(i)], {
      cwd: toAbsPath(dir),
      timeoutMs: 60_000,
      env: childEnv(),
    }),
  );
  const outputs = (await Promise.all(runs)).map((r) => {
    expect(r.exitCode).toBe(0);
    return r.output.trim();
  });
  expect(outputs.filter((o) => o === "won")).toHaveLength(1);
  expect(outputs.filter((o) => o === "lost")).toHaveLength(3);
}, 120_000);

test("shares the file with the event log", () => {
  const path = join(dir, "luna.db");
  const log = new EventLog(path);
  const j = new AssemblyLog(path);
  try {
    const sid = log.create(toAbsPath(dir));
    rec({}, j);
    expect(log.info(sid)).not.toBeNull();
    expect(j.lastId()).toBe(1);
  } finally {
    j.close();
    log.close();
  }
});

test("close is idempotent", () => {
  const j = new AssemblyLog(join(dir, "x.db"));
  j.close();
  expect(() => j.close()).not.toThrow();
});
