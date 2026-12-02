import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killTree, processAlive, runArgv, spawnDetached, toAbsPath } from "@luna/core";

const POSIX = process.platform !== "win32";
let dir = "";
const spawned: number[] = [];

afterEach(() => {
  for (const pid of spawned.splice(0)) killTree(pid);
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const fresh = () => {
  dir = mkdtempSync(join(tmpdir(), "отсоед-"));
  return dir;
};

async function until(cond: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(25);
  }
}

test("spawnDetached: stdout and stderr go to one private log, env is exactly what was passed", async () => {
  const cwd = fresh();
  const log = join(cwd, "logs", "server.log");
  const script =
    'console.log("out:" + process.cwd()); console.error("err:" + JSON.stringify(Object.keys(process.env).filter(k => k.startsWith("LUNA_T"))));';
  const { pid } = spawnDetached([process.execPath, "-e", script], {
    cwd: toAbsPath(cwd),
    env: { PATH: process.env.PATH, LUNA_T1: "x" },
    logPath: log,
  });
  spawned.push(pid);
  expect(pid).toBeGreaterThan(0);
  await until(() => !processAlive(pid));
  await until(() => readFileSync(log, "utf8").includes("err:"));
  const text = readFileSync(log, "utf8");
  expect(text).toContain("out:");
  expect(text).toContain('err:["LUNA_T1"]');
  if (POSIX) expect(statSync(log).mode & 0o777).toBe(0o600);
});

test.if(POSIX)("spawnDetached tightens an existing log to 0600 and appends", async () => {
  const cwd = fresh();
  const log = join(cwd, "server.log");
  writeFileSync(log, "before\n", { mode: 0o644 });
  const { pid } = spawnDetached([process.execPath, "-e", 'console.log("after")'], {
    cwd: toAbsPath(cwd),
    env: { PATH: process.env.PATH },
    logPath: log,
  });
  spawned.push(pid);
  expect(statSync(log).mode & 0o777).toBe(0o600);
  await until(() => readFileSync(log, "utf8").includes("after"));
  expect(readFileSync(log, "utf8")).toBe("before\nafter\n");
});

test("spawnDetached rejects an empty argv", () => {
  const cwd = fresh();
  expect(() =>
    spawnDetached([], { cwd: toAbsPath(cwd), env: {}, logPath: join(cwd, "l.log") }),
  ).toThrow("empty argv");
});

// На Windows родитель в тесте сидит в Job Object `runArgv` (KILL_ON_JOB_CLOSE), а отсоединённый
// внук его наследует: проверка выживания — только на POSIX, где `runArgv` убивает группу.
test.if(POSIX)("the detached child survives its parent's exit and group kill", async () => {
  const cwd = fresh();
  const pidFile = join(cwd, "child.pid");
  const core = join(import.meta.dir, "..", "src", "index.ts");
  const parent = join(cwd, "parent.ts");
  writeFileSync(
    parent,
    `import { spawnDetached } from ${JSON.stringify(core)};
import { writeFileSync } from "node:fs";
const { pid } = spawnDetached([process.execPath, "-e", "setTimeout(() => {}, 30000)"], {
  cwd: ${JSON.stringify(cwd)}, env: { PATH: process.env.PATH }, logPath: ${JSON.stringify(join(cwd, "c.log"))},
});
writeFileSync(${JSON.stringify(pidFile)}, String(pid));
`,
  );
  const result = await runArgv([process.execPath, parent], {
    cwd: toAbsPath(cwd),
    timeoutMs: 20_000,
    env: { PATH: process.env.PATH },
  });
  expect(result.exitCode).toBe(0);
  const pid = Number(readFileSync(pidFile, "utf8"));
  spawned.push(pid);
  // `runArgv` после выхода родителя убил его группу (SIGKILL по -pid): внук в своей сессии
  await Bun.sleep(400);
  expect(processAlive(pid)).toBe(true);
});

test("processAlive: self yes, impossible pids no", () => {
  expect(processAlive(process.pid)).toBe(true);
  for (const pid of [0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(processAlive(pid)).toBe(false);
  }
});

test("a spawn failure is written to the log and reported, not swallowed", async () => {
  const cwd = fresh();
  const log = join(cwd, "server.log");
  const errors: string[] = [];
  expect(() =>
    spawnDetached([join(cwd, "no-such-binary")], {
      cwd: toAbsPath(cwd),
      env: {},
      logPath: log,
      onError: (err) => errors.push(err.message),
    }),
  ).toThrow("failed to start");
  await until(() => errors.length > 0);
  expect(errors[0]).toContain("ENOENT");
  expect(readFileSync(log, "utf8")).toContain("luna: failed to start");
});
