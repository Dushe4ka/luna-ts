/**
 * Жизненный цикл сервера (порт `PY/tests/test_server_run.py`): переиспользование или запуск,
 * отпечаток кода, проверка «наш ли это сервер» перед kill, `stopServer`, `luna serve`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  DETACHED_SPAWN,
  type DetachedOptions,
  killTree,
  spawnDetached,
  toAbsPath,
  userConfigDir,
} from "@luna/core";
import { readTokenFile, tokenPath, writeTokenFile } from "../src/server/auth.ts";
import {
  defaultIsAlive,
  defaultIsOurs,
  defaultKill,
  ensureRunning,
  freePort,
  isCompiled,
  logPath,
  runServe,
  serverCommand,
  stopServer,
  TOKEN_ENV,
} from "../src/server/run.ts";
import { cleanup, type Env, makeEnv } from "./support/server.ts";

const POSIX = process.platform !== "win32";

let tmp: string;
let env: Env;
/** pid'ы всех запущенных в тесте процессов: убиваются в `afterEach`. */
const spawned: number[] = [];

beforeEach(() => {
  ({ tmp, env } = makeEnv("сервер-run-"));
});
afterEach(() => {
  for (const pid of spawned.splice(0)) killTree(pid);
  cleanup(tmp);
});

const quiet = () => {};
const url = (port: number) => `http://127.0.0.1:${port}`;

/** Подмена `spawnDetached` (Python `_FakePopen`): записывает файл токена как настоящий сервер. */
function fakeLaunch(captured: { argv?: readonly string[]; opts?: DetachedOptions }) {
  return (argv: readonly string[], opts: DetachedOptions) => {
    captured.argv = argv;
    captured.opts = opts;
    const port = Number(argv[argv.indexOf("--port") + 1]);
    const token = opts.env[TOKEN_ENV] as string;
    writeTokenFile({ port, token, pid: 4242 }, env);
    return { pid: 4242 };
  };
}

describe("ensureRunning", () => {
  test("reuses a live server without spawning", async () => {
    writeTokenFile({ port: 12345, token: "existing", pid: 999, fingerprint: 1.0 }, env);
    const spawnCalls: [number, string][] = [];

    const result = await ensureRunning({
      env,
      onWarn: quiet,
      isAlive: () => true,
      spawn: (port, token) => {
        spawnCalls.push([port, token]);
      },
      fingerprint: () => 1.0,
    });

    expect(result).toEqual({
      port: 12345,
      token: "existing",
      pid: 999,
      fingerprint: 1.0,
      url: url(12345),
    });
    expect(spawnCalls).toEqual([]);
  });

  test("restarts a live server whose code is stale", async () => {
    // Живой сервер может работать на устаревшем коде: его нужно заменить, иначе правка
    // молча не действует, пока старый процесс жив.
    writeTokenFile({ port: 12345, token: "old", pid: 999, fingerprint: 1.0 }, env);
    const spawnCalls: [number, string][] = [];
    const killCalls: number[] = [];
    const warnings: string[] = [];

    const result = await ensureRunning({
      env,
      onWarn: (m) => warnings.push(m),
      isAlive: () => true,
      spawn: (port, token) => {
        spawnCalls.push([port, token]);
        writeTokenFile({ port, token, pid: 4242, fingerprint: 2.0 }, env);
      },
      fingerprint: () => 2.0, // код на диске отличается от записанного 1.0
      kill: (pid) => {
        killCalls.push(pid);
      },
      isOurs: () => true,
    });

    expect(killCalls).toEqual([999]);
    expect(spawnCalls).toHaveLength(1);
    expect(result.pid).toBe(4242);
    expect(warnings).toEqual([
      "Luna server code changed since it started — restarting the background server",
    ]);
  });

  test("never treats a missing fingerprint as a match", async () => {
    writeTokenFile({ port: 12345, token: "old", pid: 999 }, env); // без отпечатка
    const spawnCalls: [number, string][] = [];

    const result = await ensureRunning({
      env,
      onWarn: quiet,
      isAlive: () => true,
      spawn: (port, token) => {
        spawnCalls.push([port, token]);
        writeTokenFile({ port, token, pid: 4242, fingerprint: 2.0 }, env);
      },
      fingerprint: () => 2.0,
      kill: () => {},
      isOurs: () => true,
    });

    expect(spawnCalls).toHaveLength(1);
    expect(result.pid).toBe(4242);
  });

  test("spawns when the token file is stale", async () => {
    writeTokenFile({ port: 12345, token: "stale", pid: 999 }, env);
    const spawnCalls: [number, string][] = [];

    const result = await ensureRunning({
      env,
      onWarn: quiet,
      isAlive: () => false,
      spawn: (port, token) => {
        spawnCalls.push([port, token]);
        // как настоящий фоновый процесс при старте
        writeTokenFile({ port, token, pid: 4242 }, env);
      },
    });

    expect(spawnCalls).toHaveLength(1);
    const [newPort, newToken] = spawnCalls[0] as [number, string];
    expect(result).toEqual({ port: newPort, token: newToken, pid: 4242, url: url(newPort) });
    expect(result.token).not.toBe("stale");
    expect(readTokenFile(env)).toEqual({ port: newPort, token: newToken, pid: 4242 });
  });

  test("deletes the stale token file before spawning", async () => {
    // Иначе чтение до того, как новый процесс записал свой файл, отдаст мёртвый порт.
    writeTokenFile({ port: 12345, token: "stale", pid: 999 }, env);
    const seenAtSpawnTime: unknown[] = [];

    const result = await ensureRunning({
      env,
      onWarn: quiet,
      isAlive: () => false,
      spawn: (port, token) => {
        seenAtSpawnTime.push(readTokenFile(env));
        writeTokenFile({ port, token, pid: 4242 }, env);
      },
    });

    expect(seenAtSpawnTime).toEqual([null]);
    expect(result.token).not.toBe("stale");
    expect(result.pid).toBe(4242);
  });

  test("waits for the new server's token file", async () => {
    // Настоящий запуск асинхронный: файл появляется чуть позже.
    writeTokenFile({ port: 12345, token: "stale", pid: 999 }, env);
    const spawnCalls: [number, string][] = [];
    const pending: Promise<void>[] = [];

    const result = await ensureRunning({
      env,
      onWarn: quiet,
      isAlive: () => false,
      spawn: (port, token) => {
        spawnCalls.push([port, token]);
        pending.push(Bun.sleep(150).then(() => writeTokenFile({ port, token, pid: 4242 }, env)));
      },
    });
    await Promise.all(pending);

    const [newPort, newToken] = spawnCalls[0] as [number, string];
    expect(result).toEqual({ port: newPort, token: newToken, pid: 4242, url: url(newPort) });
    expect(result.port).not.toBe(12345);
  });

  test("redirects the real spawn's output to a log file", async () => {
    const captured: { argv?: readonly string[]; opts?: DetachedOptions } = {};

    const result = await ensureRunning({
      env,
      onWarn: quiet,
      isAlive: () => false,
      launch: fakeLaunch(captured),
    });

    expect(result.pid).toBe(4242);
    // stdout и stderr — в один журнал (`spawnDetached` пишет оба в `logPath`)
    expect(captured.opts?.logPath).toBe(logPath(env));
    expect(existsSync(logPath(env))).toBe(true);
  });

  test("never returns a dead server's credentials", async () => {
    // Новый сервер так и не поднялся: вернуть *новые* порт и токен, не мёртвые.
    writeTokenFile({ port: 12345, token: "stale", pid: 999 }, env);
    const spawnCalls: [number, string][] = [];

    const result = await ensureRunning({
      env,
      onWarn: quiet,
      isAlive: () => false,
      spawn: (port, token) => {
        spawnCalls.push([port, token]);
      },
      timeoutMs: 0,
    });

    const [newPort, newToken] = spawnCalls[0] as [number, string];
    expect(result).toEqual({ port: newPort, token: newToken, pid: 0, url: url(newPort) });
    expect(existsSync(tokenPath(env))).toBe(false);
  });

  test("spawns the shared server outside any project", async () => {
    // Сервер общий для всех проектов: его cwd — каталог настроек Luna, не папка проекта
    // (её могут удалить; в dev-режиме bun прочёл бы её `.env` и `bunfig.toml`).
    const captured: { argv?: readonly string[]; opts?: DetachedOptions } = {};
    await ensureRunning({ env, onWarn: quiet, isAlive: () => false, launch: fakeLaunch(captured) });
    expect(captured.opts?.cwd).toBe(userConfigDir(env));
    expect(captured.opts?.cwd).not.toBe(process.cwd());
  });

  test.if(POSIX)("token and log files are created private", async () => {
    writeTokenFile({ port: 1, token: "secret", pid: 1 }, env);
    expect(statSync(tokenPath(env)).mode & 0o777).toBe(0o600);
    const captured: { argv?: readonly string[]; opts?: DetachedOptions } = {};
    await ensureRunning({ env, onWarn: quiet, isAlive: () => false, launch: fakeLaunch(captured) });
    expect(statSync(logPath(env)).mode & 0o777).toBe(0o600);
  });

  test("the spawned server's command line carries no token", async () => {
    // Токен в argv читает любой через `ps`; он идёт только через окружение.
    const captured: { argv?: readonly string[]; opts?: DetachedOptions } = {};
    const result = await ensureRunning({
      env,
      onWarn: quiet,
      isAlive: () => false,
      launch: fakeLaunch(captured),
    });
    const argv = captured.argv ?? [];
    expect(argv).not.toContain("--token");
    expect(argv.some((arg) => arg.includes(result.token))).toBe(false);
    expect(captured.opts?.env[TOKEN_ENV]).toBe(result.token);
    expect(argv.slice(-3)).toEqual(["serve", "--port", String(result.port)]);
  });

  test("never kills a pid that is not our server", async () => {
    // После перезагрузки `server.json` остаётся, а его pid может быть редактором пользователя.
    writeTokenFile({ port: 12345, token: "old", pid: 999, fingerprint: 1.0 }, env);
    const killCalls: number[] = [];

    const result = await ensureRunning({
      env,
      onWarn: quiet,
      isAlive: () => true, // pid существует — но это чужой процесс
      spawn: (port, token) => {
        writeTokenFile({ port, token, pid: 4242, fingerprint: 2.0 }, env);
      },
      fingerprint: () => 2.0,
      kill: (pid) => {
        killCalls.push(pid);
      },
      isOurs: () => false,
    });

    expect(killCalls).toEqual([]);
    expect(result.pid).toBe(4242);
  });
});

describe("luna serve", () => {
  const fakeListen = (seen: { port?: number; hostname?: string }) => ({
    listen: (_fetch: unknown, opts: { port: number; hostname: string }) => {
      seen.port = opts.port;
      seen.hostname = opts.hostname;
      return { port: opts.port || 4999, stop: async () => {} };
    },
    wait: async () => {},
  });

  test("takes the token from the environment", async () => {
    env[TOKEN_ENV] = "from-env";
    const seen: { port?: number; hostname?: string } = {};
    expect(await runServe(["--port", "4321"], { env, err: quiet, ...fakeListen(seen) })).toBe(0);
    expect(readTokenFile(env)?.token).toBe("from-env");
    expect(seen.port).toBe(4321);
    expect(seen.hostname).toBe("127.0.0.1");
    // поглощён: дочерние процессы сервера (execute, хуки) его не унаследуют
    expect(TOKEN_ENV in env).toBe(false);
  });

  test("the --token flag still wins for manual runs", async () => {
    const seen: { port?: number } = {};
    await runServe(["--port", "4321", "--token", "manual"], {
      env,
      err: quiet,
      ...fakeListen(seen),
    });
    expect(readTokenFile(env)?.token).toBe("manual");
  });

  test("records its pid and the code fingerprint", async () => {
    await runServe(["--port", "4321"], { env, err: quiet, ...fakeListen({}) });
    const data = readTokenFile(env);
    expect(data?.pid).toBe(process.pid);
    expect(typeof data?.fingerprint).toBe("number");
    expect(data?.port).toBe(4321);
  });
});

describe("luna serve usage", () => {
  test("a bad --port is a usage error and writes no token file", async () => {
    const errors: string[] = [];
    expect(await runServe(["--port", "abc"], { env, err: (t) => errors.push(t) })).toBe(2);
    expect(errors.join("")).toContain("usage: luna serve");
    expect(existsSync(tokenPath(env))).toBe(false);
  });
});

describe("process helpers", () => {
  test("isAlive: true for self and false for a finished process", async () => {
    expect(defaultIsAlive(process.pid)).toBe(true);
    const { pid } = spawnSleeper(0);
    for (let i = 0; i < 200 && defaultIsAlive(pid); i++) await Bun.sleep(25);
    expect(defaultIsAlive(pid)).toBe(false);
  });

  test("isAlive never kills the process", async () => {
    const { pid } = spawnSleeper(30_000);
    expect(defaultIsAlive(pid)).toBe(true);
    await Bun.sleep(50);
    expect(defaultIsAlive(pid)).toBe(true); // на Windows `os.kill(pid, 0)` Python убил бы его
  });

  test("isAlive refuses pids that would address a process group", () => {
    // `kill(0, …)` и `kill(-1, …)` адресуют группу и все процессы, а не «pid 0».
    for (const pid of [0, -1, 1.5, Number.NaN]) expect(defaultIsAlive(pid)).toBe(false);
  });

  test("detach from the console: own session on POSIX, hidden window on Windows", () => {
    expect(DETACHED_SPAWN).toEqual({ detached: true, windowsHide: true });
  });

  test("is our server only with our token", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) =>
        new URL(req.url).pathname === "/health" &&
        req.headers.get("authorization") === "Bearer right"
          ? Response.json({ ok: true, protocol: 1 })
          : Response.json({ error: "unauthorized" }, { status: 401 }),
    });
    try {
      const port = server.port as number;
      expect(await defaultIsOurs({ port, token: "right" })).toBe(true);
      expect(await defaultIsOurs({ port, token: "wrong" })).toBe(false);
    } finally {
      await server.stop(true);
    }
  });

  test("is our server false when nothing listens", async () => {
    const port = freePort();
    expect(await defaultIsOurs({ port, token: "t" })).toBe(false);
    expect(await defaultIsOurs({ token: "t" })).toBe(false); // испорченный файл: нет порта
  });

  test("default kill on POSIX is a plain SIGTERM to the pid", () => {
    const sent: [number, string | number][] = [];
    defaultKill(999, {
      platform: "linux",
      signal: (pid, sig) => {
        sent.push([pid, sig]);
      },
      killTree: () => {
        throw new Error("no tree kill on POSIX");
      },
    });
    expect(sent).toEqual([[999, "SIGTERM"]]);
  });

  test("default kill on Windows stops the whole tree", () => {
    const trees: number[] = [];
    defaultKill(999, {
      platform: "win32",
      signal: () => {
        throw new Error("no signal on Windows");
      },
      killTree: (pid) => {
        trees.push(pid);
      },
    });
    expect(trees).toEqual([999]);
  });
});

describe("server command", () => {
  test("a compiled binary is recognised by its embedded module path", () => {
    expect(isCompiled("/$bunfs/root/luna")).toBe(true);
    expect(isCompiled("B:\\~BUN\\root\\luna.exe")).toBe(true);
    expect(isCompiled("B:/~BUN/root/luna.exe")).toBe(true);
    expect(isCompiled("/home/u/luna-ts/apps/luna/src/server/run.ts")).toBe(false);
    expect(isCompiled("C:\\src\\luna\\run.ts")).toBe(false);
  });

  test("dev mode runs cli.ts with the same bun and never loads a .env", () => {
    const argv = serverCommand(4321);
    expect(argv[0]).toBe(process.execPath);
    expect(argv[1]).toBe("--no-env-file");
    expect(argv[2]?.replaceAll("\\", "/")).toEndWith("apps/luna/src/cli.ts");
    expect(argv.slice(3)).toEqual(["serve", "--port", "4321"]);
  });
});

describe("stopServer", () => {
  test("stops our running server and waits for it", async () => {
    writeTokenFile({ port: 12345, token: "t", pid: 999, fingerprint: 1.0 }, env);
    const killed: number[] = [];

    const stopped = await stopServer({
      env,
      isAlive: (pid) => !killed.includes(pid),
      isOurs: (data) => data.token === "t",
      kill: (pid) => {
        killed.push(pid);
      },
    });

    expect(stopped).toBe(true);
    expect(killed).toEqual([999]);
    expect(existsSync(tokenPath(env))).toBe(false);
  });

  test("leaves a foreign pid alone", async () => {
    writeTokenFile({ port: 12345, token: "t", pid: 999 }, env);
    const killed: number[] = [];

    const stopped = await stopServer({
      env,
      isAlive: () => true,
      isOurs: () => false,
      kill: (pid) => {
        killed.push(pid);
      },
    });

    expect(stopped).toBe(false);
    expect(killed).toEqual([]);
  });

  test("without a token file", async () => {
    const stopped = await stopServer({
      env,
      kill: () => {
        throw new Error("nothing to kill");
      },
    });
    expect(stopped).toBe(false);
  });
});

describe("real background server", () => {
  test("ensureRunning starts `luna serve`, reuses it, stopServer stops it", async () => {
    const first = await ensureRunning({ env, onWarn: quiet, timeoutMs: 15_000 });
    expect(first.pid).toBeGreaterThan(0);
    spawned.push(first.pid);
    expect(first.url).toBe(url(first.port));

    const health = await fetch(`${first.url}/health`, {
      headers: { authorization: `Bearer ${first.token}` },
    });
    expect(health.status).toBe(200);
    expect(((await health.json()) as { ok: boolean }).ok).toBe(true);
    // без токена — 401: тот же сервер, что и в задаче 4
    expect((await fetch(`${first.url}/health`)).status).toBe(401);

    const again = await ensureRunning({ env, onWarn: quiet });
    expect(again).toEqual(first);

    expect(await stopServer({ env })).toBe(true);
    expect(defaultIsAlive(first.pid)).toBe(false);
    expect(existsSync(tokenPath(env))).toBe(false);
  }, 30_000);
});

/** Отсоединённый процесс `bun`, который спит `ms` миллисекунд. */
function spawnSleeper(ms: number): { pid: number } {
  const { pid } = spawnDetached([process.execPath, "-e", `setTimeout(() => {}, ${ms})`], {
    cwd: toAbsPath(tmp),
    env: { PATH: process.env.PATH },
    logPath: join(tmp, "sleeper.log"),
  });
  spawned.push(pid);
  return { pid };
}
