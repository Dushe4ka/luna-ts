import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AbsPath,
  DockerSandbox,
  LocalSandbox,
  LunaError,
  SECRET_ENV_PATTERNS,
  ShellNotFound,
  scrubEnv,
  toAbsPath,
} from "@luna/core";

const POSIX = process.platform !== "win32";

let dir: AbsPath;
beforeEach(() => {
  dir = toAbsPath(mkdtempSync(join(tmpdir(), "песочница-")));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const SECRETS: Record<string, string> = {
  OPENAI_API_KEY: "sk-leak-openai",
  GITHUB_TOKEN: "ghp-leak-token",
  MY_SECRET: "leak-secret",
  GIGACHAT_CREDENTIALS: "leak-giga",
  LUNA_SERVER_TOKEN: "leak-server",
};

/** Переменные окружения на время теста (Python `monkeypatch.setenv`). */
function setEnv(vars: Record<string, string>): () => void {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  return () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("LocalSandbox", () => {
  test("runs and merges output", async () => {
    const r = await new LocalSandbox().run("echo out; echo err 1>&2; exit 3", {
      cwd: dir,
      timeoutMs: 10_000,
    });
    expect(r.exitCode).toBe(3);
    expect(r.output).toContain("out");
    expect(r.output).toContain("err");
    expect(r.timedOut).toBe(false);
  });

  test("timeout kills the process group", async () => {
    const marker = join(dir, "late").replaceAll("\\", "/");
    const started = performance.now();
    const r = await new LocalSandbox().run(`(sleep 3; touch '${marker}') & sleep 30`, {
      cwd: dir,
      timeoutMs: 500,
    });
    expect(r.timedOut).toBe(true);
    expect(performance.now() - started).toBeLessThan(5_000);
    await sleep(3_500);
    expect(existsSync(join(dir, "late"))).toBe(false); // фоновый потомок умер вместе с группой
  }, 15_000);

  test("without a shell reports how to fix it", async () => {
    const box = new LocalSandbox({
      shell: () => {
        throw new ShellNotFound("нужен Git Bash: https://git-scm.com/download/win");
      },
    });
    const r = await box.run("echo hi", { cwd: dir, timeoutMs: 10_000 });
    expect(r.exitCode).toBe(127);
    expect(r.output).toContain("git-scm.com");
  });

  test("cwd with spaces and cyrillic", async () => {
    const cwd = join(dir, "Мой проект");
    mkdirSync(cwd);
    const r = await new LocalSandbox().run("echo привет && pwd", {
      cwd: toAbsPath(cwd),
      timeoutMs: 30_000,
    });
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain("привет");
    expect(r.output).toContain("проект");
  });

  test("abort signal stops the command", async () => {
    const ac = new AbortController();
    const running = new LocalSandbox().run("sleep 30", {
      cwd: dir,
      timeoutMs: 60_000,
      signal: ac.signal,
    });
    await sleep(200);
    ac.abort();
    const r = await running;
    expect(r.aborted).toBe(true);
  });

  test("output is capped", async () => {
    const bun = process.execPath.replaceAll("\\", "/");
    const r = await new LocalSandbox({ maxOutput: 1000 }).run(
      `'${bun}' -e "console.log('x'.repeat(50000))"`,
      { cwd: dir, timeoutMs: 10_000 },
    );
    expect(r.output.length).toBeLessThan(1200);
    expect(r.output).toContain("truncated");
  });

  test("scrubs secret env by default", async () => {
    const restore = setEnv({ ...SECRETS, LUNA_PLAIN_VAR: "visible-value" });
    try {
      const r = await new LocalSandbox().run("env", { cwd: dir, timeoutMs: 10_000 });
      expect(r.exitCode).toBe(0);
      expect(r.output).toContain("visible-value");
      for (const [name, value] of Object.entries(SECRETS)) {
        expect(r.output).not.toContain(value);
        expect(r.output).not.toContain(`${name}=`);
      }
    } finally {
      restore();
    }
  });

  test("env passthrough lets named vars through", async () => {
    const restore = setEnv(SECRETS);
    try {
      const box = new LocalSandbox({ envPassthrough: ["GITHUB_TOKEN"] });
      const r = await box.run("env", { cwd: dir, timeoutMs: 10_000 });
      expect(r.output).toContain("ghp-leak-token");
      expect(r.output).not.toContain("sk-leak-openai");
    } finally {
      restore();
    }
  });
});

test("scrubEnv default patterns", () => {
  for (const p of ["*_API_KEY", "*_TOKEN", "*_SECRET", "GIGACHAT_*", "LUNA_SERVER_TOKEN"]) {
    expect(SECRET_ENV_PATTERNS).toContain(p);
  }
  const more = { AWS_SECRET_ACCESS_KEY: "a", DB_PASSWORD: "b", GOOGLE_CREDENTIALS: "c" };
  expect(scrubEnv({ ...more, PATH: "/bin" })).toEqual({ PATH: "/bin" });
  const env = { ...SECRETS, PATH: "/bin", HOME: "/h" };
  expect(scrubEnv(env)).toEqual({ PATH: "/bin", HOME: "/h" });
  expect(scrubEnv(env, { passthrough: ["MY_SECRET"] })).toEqual({
    PATH: "/bin",
    HOME: "/h",
    MY_SECRET: "leak-secret",
  });
});

/**
 * Поддельный `docker`: пишет argv в журнал, на `run` печатает id контейнера,
 * `exec … cid123 sh -lc <command>` выполняет хостовым sh.
 */
function fakeDocker(): { script: string; log: string } {
  const script = join(dir, "docker");
  const log = `${script}.log`;
  writeFileSync(
    script,
    `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$1" in
  run) echo cid123 ;;
  exec)
    while [ "$#" -gt 0 ] && [ "$1" != cid123 ]; do shift; done
    shift
    [ "$1" = sh ] && [ "$2" = -lc ] || { echo "bad exec: $*" >&2; exit 99; }
    exec /bin/sh -c "$3" ;;
esac
`,
  );
  chmodSync(script, 0o755);
  return { script, log };
}

const logLines = (log: string) => readFileSync(log, "utf8").split("\n").filter(Boolean);

describe("DockerSandbox", () => {
  test.skipIf(!POSIX)("lifecycle", async () => {
    const { script, log } = fakeDocker();
    const box = new DockerSandbox(dir, { image: "img:1", network: "none", docker: script });
    await box.start();
    expect(box.containerId).toBe("cid123");
    const r = await box.run("echo inside", { cwd: toAbsPath(join(dir, "sub")), timeoutMs: 10_000 });
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain("inside");
    await box.close();
    const lines = logLines(log);
    expect(lines[0]).toStartWith("run -d --rm --network none");
    expect(lines[0]).toContain(`-v ${dir}:/workspace`);
    expect(lines[0]).toContain("img:1 sleep infinity");
    expect(lines[1]).toStartWith("exec -w /workspace/sub cid123 sh -lc");
    expect(lines[2]).toBe("rm -f cid123");
  });

  test.skipIf(!POSIX)("start is idempotent under concurrent calls", async () => {
    const { script, log } = fakeDocker();
    const box = new DockerSandbox(dir, { docker: script });
    await Promise.all([box.start(), box.start(), box.start()]);
    expect(logLines(log).filter((l) => l.startsWith("run "))).toHaveLength(1);
  });

  test.skipIf(!POSIX)("a failing docker run is a LunaError", async () => {
    const script = join(dir, "docker");
    writeFileSync(script, "#!/bin/sh\necho 'no daemon' >&2\nexit 1\n");
    chmodSync(script, 0o755);
    const box = new DockerSandbox(dir, { docker: script });
    await expect(box.start()).rejects.toThrow("docker run failed: no daemon");
  });

  test.skipIf(!POSIX)("docker run without a container id is a LunaError", async () => {
    const script = join(dir, "docker");
    writeFileSync(script, "#!/bin/sh\nexit 0\n");
    chmodSync(script, 0o755);
    const box = new DockerSandbox(dir, { docker: script });
    await expect(box.start()).rejects.toThrow("docker run printed no container id");
    expect(box.containerId).toBeNull();
  });

  test.skipIf(!POSIX)("a passthrough name in the explicit env is forwarded by name", async () => {
    const restore = setEnv({ GITHUB_TOKEN: "ghp-host-token" });
    try {
      const { script, log } = fakeDocker();
      const box = new DockerSandbox(dir, { docker: script, envPassthrough: ["GITHUB_TOKEN"] });
      await box.run("true", {
        cwd: dir,
        timeoutMs: 10_000,
        env: { GITHUB_TOKEN: "ghp-explicit-token", A: "1" },
      });
      const execLine = logLines(log)[1] ?? "";
      expect(execLine).toContain("-e GITHUB_TOKEN ");
      expect(execLine).not.toContain("ghp-explicit-token");
      expect(execLine).not.toContain("ghp-host-token");
      expect(execLine).toContain("-e A=1");
    } finally {
      restore();
    }
  });

  test("invalid network is a LunaError", () => {
    expect(() => new DockerSandbox(dir, { network: "host" as "none" })).toThrow(LunaError);
  });

  test.skipIf(!POSIX)("passthrough forwards names without values", async () => {
    const restore = setEnv({ GITHUB_TOKEN: "ghp-leak-token" });
    try {
      const { script, log } = fakeDocker();
      const box = new DockerSandbox(dir, { docker: script, envPassthrough: ["GITHUB_TOKEN"] });
      await box.run("true", { cwd: dir, timeoutMs: 10_000 });
      const execLine = logLines(log)[1] ?? "";
      expect(execLine).toContain("-e GITHUB_TOKEN ");
      expect(execLine).not.toContain("ghp-leak-token");
    } finally {
      restore();
    }
  });

  test.skipIf(!POSIX)("scrubs secrets from explicit env", async () => {
    const { script, log } = fakeDocker();
    const box = new DockerSandbox(dir, { docker: script });
    await box.run("true", { cwd: dir, timeoutMs: 10_000, env: { OPENAI_API_KEY: "x", A: "1" } });
    const execLine = logLines(log)[1] ?? "";
    expect(execLine).not.toContain("OPENAI_API_KEY");
    expect(execLine).toContain("-e A=1");
  });

  test.skipIf(!Bun.which("docker") || process.env.LUNA_TEST_DOCKER !== "1")(
    "real docker",
    async () => {
      writeFileSync(join(dir, "f.txt"), "hi");
      const box = new DockerSandbox(dir, { image: "alpine:3.20" });
      await box.start();
      try {
        const r = await box.run("cat f.txt && ls /", { cwd: dir, timeoutMs: 60_000 });
        expect(r.output).toContain("hi");
        expect(r.output).toContain("workspace");
      } finally {
        await box.close();
      }
    },
    180_000,
  );
});
