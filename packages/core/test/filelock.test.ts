import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  runArgv,
  scrubEnv,
  toAbsPath,
  tryFileLock,
  withFileLock,
  withFileLockAsync,
} from "@luna/core";

let dir: string;
let lock: string;
beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "luna-flock-")));
  lock = join(dir, "x.lock");
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

const childEnv = () => scrubEnv(process.env);

async function waitFor(check: () => boolean, what: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

describe("withFileLock (core)", () => {
  test("runs fn and removes its lock file", () => {
    expect(withFileLock(lock, () => existsSync(lock))).toBe(true);
    expect(existsSync(lock)).toBe(false);
  });
});

describe("withFileLockAsync", () => {
  test("two parallel holders in one process run one after another", async () => {
    let inside = 0;
    let overlap = false;
    const order: string[] = [];
    const hold = (name: string) =>
      withFileLockAsync(lock, async () => {
        inside += 1;
        if (inside > 1) overlap = true;
        order.push(`${name}+`);
        await Bun.sleep(30);
        order.push(`${name}-`);
        inside -= 1;
        return name;
      });
    expect(await Promise.all([hold("a"), hold("b"), hold("c")])).toEqual(["a", "b", "c"]);
    expect(overlap).toBe(false);
    expect(order).toEqual(["a+", "a-", "b+", "b-", "c+", "c-"]);
    expect(existsSync(lock)).toBe(false);
  });

  test("the lock is released after fn throws", async () => {
    await expect(
      withFileLockAsync(lock, async () => {
        expect(readFileSync(lock, "utf8")).toContain(String(process.pid));
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(existsSync(lock)).toBe(false);
    expect(await withFileLockAsync(lock, async () => "again")).toBe("again");
  });

  test("a waiter does not block the event loop", async () => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);
    await Promise.all([
      withFileLockAsync(lock, () => Bun.sleep(60)),
      withFileLockAsync(lock, async () => 1),
    ]);
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(3);
  });

  test("a lock left by a dead pid is taken over", async () => {
    writeFileSync(lock, "99999999\nghost");
    expect(await withFileLockAsync(lock, async () => "ok", { staleMs: 60_000 })).toBe("ok");
    expect(existsSync(lock)).toBe(false);
  });

  test("a live foreign lock times out with the supplied error", async () => {
    writeFileSync(lock, `${process.pid}\nlive`);
    await expect(
      withFileLockAsync(lock, async () => 1, {
        timeoutMs: 100,
        onTimeout: () => new RangeError("custom"),
      }),
    ).rejects.toThrow("custom");
    expect(existsSync(lock)).toBe(true);
  });

  test("a waiter survives its lock directory being removed (gc)", async () => {
    const nested = join(dir, "journal", "x.lock");
    mkdirSync(join(dir, "journal"));
    writeFileSync(nested, `${process.pid}\nsomeone-else`);
    const waiting = withFileLockAsync(nested, async () => "got it", { timeoutMs: 5_000 });
    await Bun.sleep(60);
    rmSync(join(dir, "journal"), { recursive: true, force: true });
    expect(await waiting).toBe("got it");
    expect(existsSync(nested)).toBe(false);
  });

  test("two processes never lose an update", async () => {
    const counter = join(dir, "counter");
    writeFileSync(counter, "0");
    const worker = join(import.meta.dir, "fixtures", "lock-counter.ts");
    const runs = [1, 2].map(() =>
      runArgv([process.execPath, worker, lock, counter, "30"], {
        cwd: toAbsPath(dir),
        timeoutMs: 60_000,
        env: childEnv(),
      }),
    );
    for (const r of await Promise.all(runs)) expect(r).toMatchObject({ exitCode: 0, output: "" });
    expect(readFileSync(counter, "utf8")).toBe("60");
    expect(existsSync(lock)).toBe(false);
  });
});

describe("tryFileLock", () => {
  test("takes a free lock and releases it", () => {
    const release = tryFileLock(lock);
    expect(release).not.toBeNull();
    expect(readFileSync(lock, "utf8")).toContain(String(process.pid));
    release?.();
    expect(existsSync(lock)).toBe(false);
  });

  test("returns null while the lock is held, in this process too", async () => {
    await withFileLockAsync(lock, async () => {
      expect(tryFileLock(lock)).toBeNull();
    });
    const release = tryFileLock(lock);
    expect(release).not.toBeNull();
    expect(tryFileLock(lock)).toBeNull();
    release?.();
  });

  test("an abandoned lock is taken over", () => {
    writeFileSync(lock, "99999999\nghost");
    const release = tryFileLock(lock);
    expect(release).not.toBeNull();
    release?.();
    expect(existsSync(lock)).toBe(false);
  });
});

describe("lock age", () => {
  const hourAgo = () => new Date(Date.now() - 3_600_000);

  test("the creation time inside the file wins over an old mtime", () => {
    writeFileSync(lock, `${process.pid}\nlive\n${Date.now()}`);
    utimesSync(lock, hourAgo(), hourAgo());
    expect(tryFileLock(lock, { staleMs: 60_000 })).toBeNull();
    expect(readFileSync(lock, "utf8")).toContain("live");
  });

  test("an old creation time inside the file is stale despite a fresh mtime", () => {
    writeFileSync(lock, `${process.pid}\nlive\n${Date.now() - 3_600_000}`);
    const release = tryFileLock(lock, { staleMs: 60_000 });
    expect(release).not.toBeNull();
    expect(readFileSync(lock, "utf8")).not.toContain("live");
    release?.();
    expect(existsSync(lock)).toBe(false);
  });

  test("a lock without a creation time (older format) falls back to mtime", () => {
    writeFileSync(lock, `${process.pid}\nlive`);
    utimesSync(lock, hourAgo(), hourAgo());
    const release = tryFileLock(lock, { staleMs: 60_000 });
    expect(release).not.toBeNull();
    release?.();
  });

  test("a fresh lock records pid, token and creation time; no temp files remain", () => {
    withFileLock(lock, () => {
      const [pid, token, created] = readFileSync(lock, "utf8").split("\n");
      expect(pid).toBe(String(process.pid));
      expect(token).toBeTruthy();
      expect(Math.abs(Date.now() - Number(created))).toBeLessThan(10_000);
    });
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("stale takeover across processes", () => {
  test("many processes racing for one abandoned lock: exactly one owner", async () => {
    const n = 8;
    writeFileSync(lock, `99999999\nghost\n${Date.now()}`);
    const worker = join(import.meta.dir, "fixtures", "lock-contend.ts");
    const runs = Array.from({ length: n }, (_, i) =>
      runArgv([process.execPath, worker, lock, dir, String(i)], {
        cwd: toAbsPath(dir),
        timeoutMs: 120_000,
        env: childEnv(),
      }),
    );
    try {
      const has = (prefix: string) => () =>
        readdirSync(dir).filter((f) => f.startsWith(prefix) && !f.endsWith(".tmp")).length === n;
      await waitFor(has("ready-"), "workers to start");
      writeFileSync(join(dir, "go"), "");
      await waitFor(has("result-"), "workers to try the lock");
      const results = Array.from({ length: n }, (_, i) =>
        readFileSync(join(dir, `result-${i}`), "utf8"),
      );
      expect(results.filter((r) => r === "got")).toHaveLength(1);
      expect(results.filter((r) => r === "busy")).toHaveLength(n - 1);
    } finally {
      writeFileSync(join(dir, "done"), "");
      for (const r of await Promise.all(runs)) expect(r).toMatchObject({ exitCode: 0, output: "" });
    }
    expect(existsSync(lock)).toBe(false);
    expect(readdirSync(dir).filter((f) => f.includes(".lock"))).toEqual([]);
  }, 180_000);
});

describe("release and failing renames", () => {
  const failing = (code: string) =>
    spyOn(fs, "renameSync").mockImplementation(() => {
      throw Object.assign(new Error(code), { code });
    });

  test("releasing a lock that was taken over never touches the new owner's lock", () => {
    const releaseA = tryFileLock(lock);
    expect(releaseA).not.toBeNull();
    rmSync(lock); // A считали брошенным, его lock сняли
    const releaseB = tryFileLock(lock);
    expect(releaseB).not.toBeNull();
    const owner = readFileSync(lock, "utf8");
    const renames = spyOn(fs, "renameSync");
    try {
      releaseA?.();
      expect(renames).not.toHaveBeenCalled(); // lock B ни на миг не исчезал
    } finally {
      renames.mockRestore();
    }
    expect(readFileSync(lock, "utf8")).toBe(owner);
    expect(tryFileLock(lock)).toBeNull(); // третий процесс — занято
    releaseB?.();
    expect(existsSync(lock)).toBe(false);
  });

  test("a takeover whose rename keeps failing times out instead of spinning", () => {
    writeFileSync(lock, `99999999\nghost\n${Date.now()}`);
    const renames = failing("EPERM");
    const started = Date.now();
    try {
      expect(() => withFileLock(lock, () => 1, { timeoutMs: 300 })).toThrow("timed out");
    } finally {
      renames.mockRestore();
    }
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(readFileSync(lock, "utf8")).toContain("ghost");
  });

  test("the async variant times out too", async () => {
    writeFileSync(lock, `99999999\nghost\n${Date.now()}`);
    const renames = failing("EPERM");
    try {
      await expect(withFileLockAsync(lock, async () => 1, { timeoutMs: 300 })).rejects.toThrow(
        "timed out",
      );
    } finally {
      renames.mockRestore();
    }
  });

  test("release retries a busy rename, then falls back to removing the file", () => {
    const release = tryFileLock(lock);
    expect(release).not.toBeNull();
    const renames = failing("EBUSY");
    try {
      release?.();
      expect(renames.mock.calls.length).toBeGreaterThan(1);
    } finally {
      renames.mockRestore();
    }
    expect(existsSync(lock)).toBe(false);
  });

  const failingRm = () =>
    spyOn(fs, "rmSync").mockImplementation(() => {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    });

  test("a failing cleanup never masks the result of fn", () => {
    const renames = failing("EPERM");
    const rms = failingRm();
    try {
      expect(withFileLock(lock, () => 42)).toBe(42);
      expect(rms).toHaveBeenCalled();
    } finally {
      rms.mockRestore();
      renames.mockRestore();
    }
  });

  test("a failing cleanup never masks the result of the async variant", async () => {
    const renames = failing("EPERM");
    const rms = failingRm();
    try {
      await expect(withFileLockAsync(lock, async () => 42)).resolves.toBe(42);
      expect(rms).toHaveBeenCalled();
    } finally {
      rms.mockRestore();
      renames.mockRestore();
    }
  });

  test("a failing grave cleanup in settle never masks the result", () => {
    const rms = failingRm();
    try {
      expect(withFileLock(lock, () => 42)).toBe(42);
    } finally {
      rms.mockRestore();
    }
  });
});
