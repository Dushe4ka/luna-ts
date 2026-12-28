/**
 * Жизненный цикл сервера (порт `PY/tests/test_server_run.py`): переиспользование или запуск,
 * отпечаток кода, проверка «наш ли это сервер» перед kill, `stopServer`, `luna serve`.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { closeSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import {
  AgentManager,
  DETACHED_SPAWN,
  type DetachedOptions,
  killTree,
  LspPool,
  openPrivateLog,
  runArgv,
  spawnDetached,
  toAbsPath,
  userConfigDir,
  userStateDir,
} from "@luna/core";
import {
  keyFingerprint,
  readTokenFile,
  type TokenFile,
  tokenPath,
  writeTokenFile,
} from "../src/server/auth.ts";
import { resolveEnvironment } from "../src/server/automation/environment.ts";
import {
  DEV_BUNFIG,
  defaultIsAlive,
  defaultIsOurs,
  defaultKill,
  ensureRunning,
  freePort,
  isCompiled,
  lockPath,
  logPath,
  runServe,
  serverCommand,
  stopServer,
  TOKEN_ENV,
  untilSignal,
} from "../src/server/run.ts";
import { dbPath } from "../src/store.ts";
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
/** Порт, на котором «поднимается» подменённый новый сервер. */
const NEW_PORT = 5555;
const url = (port: number) => `http://127.0.0.1:${port}`;

function identity(fingerprint: number) {
  const { profileFingerprint, policyFingerprint } = resolveEnvironment({ env });
  return {
    fingerprint,
    profileFingerprint,
    policyFingerprint,
    dbPath: dbPath(env),
    stateDir: userStateDir(env),
  };
}

const fixtureFingerprint = () => 7;
function startedServer(token: string) {
  return { port: NEW_PORT, token, pid: 4242, ...identity(fixtureFingerprint()) };
}

/** Подмена `spawnDetached` (Python `_FakePopen`): записывает файл токена как настоящий сервер. */
function fakeLaunch(captured: { argv?: readonly string[]; opts?: DetachedOptions }) {
  return (argv: readonly string[], opts: DetachedOptions) => {
    captured.argv = argv;
    captured.opts = opts;
    // как `spawnDetached`: журнал открыт (0600) до запуска
    closeSync(openPrivateLog(opts.logPath));
    const token = opts.env[TOKEN_ENV] as string;
    writeTokenFile(startedServer(token), env);
    return { pid: 4242 };
  };
}

describe("ensureRunning", () => {
  test("reuses a live server without spawning", async () => {
    const existing = { port: 12345, token: "existing", pid: 999, ...identity(1) };
    writeTokenFile(existing, env);
    const spawnCalls: string[] = [];

    const result = await ensureRunning({
      env,
      onWarn: quiet,
      isAlive: () => true,
      isOurs: () => true,
      spawn: (token) => {
        spawnCalls.push(token);
      },
      fingerprint: () => 1.0,
    });

    expect(result).toEqual({ ...existing, url: url(12345) });
    expect(spawnCalls).toEqual([]);
  });

  async function expectConflict(
    existing: TokenFile,
    isOurs: () => boolean | Promise<boolean> = () => true,
    current = existing,
  ) {
    writeTokenFile(existing, env);
    const calls: string[] = [];
    await expect(
      ensureRunning({
        env,
        fingerprint: fixtureFingerprint,
        isAlive: () => true,
        isOurs,
        refuseBusyRestart: false,
        kill: () => {
          calls.push("kill");
        },
        spawn: () => {
          calls.push("spawn");
        },
        timeoutMs: 0,
      }),
    ).rejects.toMatchObject({ name: "ServerConflictError", status: 409 });
    expect(calls).toEqual([]);
    expect(readTokenFile(env)).toEqual(current);
  }

  test("a live server with stale code requires a coordinated stop", async () => {
    await expectConflict({ ...startedServer("old"), fingerprint: 1 });
  });

  test("never treats a missing fingerprint as a match", async () => {
    const existing: TokenFile = startedServer("old");
    delete existing.fingerprint;
    await expectConflict(existing);
  });

  test("rejects a legacy token file even when the code and database match", async () => {
    const legacy: TokenFile = startedServer("legacy");
    delete legacy.profileFingerprint;
    delete legacy.policyFingerprint;
    await expectConflict(legacy);
  });

  test("localOnly refuses an online server with the same profile and code", async () => {
    const online = startedServer("online");
    env.LUNA_PLUGIN_MODE = "local";
    await expectConflict(online);
  });

  for (const ours of [true, false]) {
    test(`server changes during authentication (isOurs=${ours})`, async () => {
      const first = startedServer("first");
      const next = { ...startedServer("next"), pid: 4243, port: 5556 };
      await expectConflict(
        first,
        async () => {
          writeTokenFile(next, env);
          return ours;
        },
        next,
      );
    });
  }

  test("retains the requested local policy while authenticating", async () => {
    const online = startedServer("online");
    env.LUNA_PLUGIN_MODE = "local";
    await expectConflict(online, () => {
      delete env.LUNA_PLUGIN_MODE;
      return true;
    });
  });

  test("spawns when the token file is stale", async () => {
    writeTokenFile({ port: 12345, token: "stale", pid: 999 }, env);
    const spawnCalls: string[] = [];

    const result = await ensureRunning({
      env,
      fingerprint: fixtureFingerprint,
      onWarn: quiet,
      isAlive: () => false,
      spawn: (token) => {
        spawnCalls.push(token);
        // как настоящий фоновый процесс при старте
        writeTokenFile(startedServer(token), env);
      },
    });

    expect(spawnCalls).toHaveLength(1);
    const newToken = spawnCalls[0] as string;
    expect(result).toEqual({ ...startedServer(newToken), url: url(NEW_PORT) });
    expect(result.token).not.toBe("stale");
    expect(readTokenFile(env)).toEqual(startedServer(newToken));
  });

  test("deletes the stale token file before spawning", async () => {
    // Иначе чтение до того, как новый процесс записал свой файл, отдаст мёртвый порт.
    writeTokenFile({ port: 12345, token: "stale", pid: 999 }, env);
    const seenAtSpawnTime: unknown[] = [];

    const result = await ensureRunning({
      env,
      fingerprint: fixtureFingerprint,
      onWarn: quiet,
      isAlive: () => false,
      spawn: (token) => {
        seenAtSpawnTime.push(readTokenFile(env));
        writeTokenFile(startedServer(token), env);
      },
    });

    expect(seenAtSpawnTime).toEqual([null]);
    expect(result.token).not.toBe("stale");
    expect(result.pid).toBe(4242);
  });

  test("waits for the new server's token file", async () => {
    // Настоящий запуск асинхронный: файл появляется чуть позже.
    writeTokenFile({ port: 12345, token: "stale", pid: 999 }, env);
    const spawnCalls: string[] = [];
    const pending: Promise<void>[] = [];

    const result = await ensureRunning({
      env,
      fingerprint: fixtureFingerprint,
      onWarn: quiet,
      isAlive: () => false,
      spawn: (token) => {
        spawnCalls.push(token);
        pending.push(Bun.sleep(150).then(() => writeTokenFile(startedServer(token), env)));
      },
    });
    await Promise.all(pending);

    const newToken = spawnCalls[0] as string;
    expect(result).toEqual({ ...startedServer(newToken), url: url(NEW_PORT) });
    expect(result.port).not.toBe(12345);
  });

  test("redirects the real spawn's output to a log file", async () => {
    const captured: { argv?: readonly string[]; opts?: DetachedOptions } = {};

    const result = await ensureRunning({
      env,
      onWarn: quiet,
      isAlive: () => false,
      fingerprint: fixtureFingerprint,
      launch: fakeLaunch(captured),
    });

    expect(result.pid).toBe(4242);
    // stdout и stderr — в один журнал (`spawnDetached` пишет оба в `logPath`)
    expect(captured.opts?.logPath).toBe(logPath(env));
    expect(existsSync(logPath(env))).toBe(true);
  });

  test("never returns a dead server's credentials", async () => {
    // Новый сервер так и не поднялся: ошибка с путём журнала, а не мёртвые порт и токен
    // (Python возвращал новые порт и токен с `pid: 0`; порт теперь выбирает сам сервер).
    writeTokenFile({ port: 12345, token: "stale", pid: 999 }, env);
    const spawnCalls: string[] = [];

    const attempt = ensureRunning({
      env,
      onWarn: quiet,
      isAlive: () => false,
      spawn: (token) => {
        spawnCalls.push(token);
      },
      timeoutMs: 0,
    });

    await expect(attempt).rejects.toThrow(
      `Luna server did not start within 0 s (log: ${logPath(env)})`,
    );
    expect(spawnCalls).toHaveLength(1);
    expect(existsSync(tokenPath(env))).toBe(false);
  });

  test("a server that exits during startup is an error, not a wait", async () => {
    const started = Date.now();
    const attempt = ensureRunning({
      env,
      onWarn: quiet,
      isAlive: () => false, // запущенный процесс уже умер
      launch: () => ({ pid: 4242 }),
    });
    await expect(attempt).rejects.toThrow(
      `Luna server exited during startup (log: ${logPath(env)})`,
    );
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("a spawn failure fails with its reason", async () => {
    const attempt = ensureRunning({
      env,
      onWarn: quiet,
      isAlive: () => false,
      launch: (_argv, opts) => {
        setTimeout(() => opts.onError?.(new Error("ENOENT: no such file")), 0);
        throw new Error("failed to start bun");
      },
    });
    await expect(attempt).rejects.toThrow(
      `Luna server failed to start: ENOENT: no such file (log: ${logPath(env)})`,
    );
  });

  test("a live pid that does not answer as ours is never reused or signalled", async () => {
    // Улучшение относительно Python: pid жив, отпечаток совпадает, но порт с токеном не
    // отвечает — запускаем свой сервер, чужой процесс не трогаем.
    writeTokenFile({ port: 12345, token: "old", pid: 999, ...identity(fixtureFingerprint()) }, env);
    const killCalls: number[] = [];
    const warnings: string[] = [];
    const result = await ensureRunning({
      env,
      onWarn: (m) => warnings.push(m),
      isAlive: () => true,
      isOurs: () => false,
      fingerprint: fixtureFingerprint,
      spawn: (token) => writeTokenFile(startedServer(token), env),
      kill: (pid) => {
        killCalls.push(pid);
      },
    });
    expect(result.pid).toBe(4242);
    expect(killCalls).toEqual([]);
    expect(warnings).toEqual([]);
  });

  test("concurrent calls start exactly one server", async () => {
    const launches: string[] = [];
    const ensure = () =>
      ensureRunning({
        env,
        onWarn: quiet,
        isAlive: (pid) => pid === 4242,
        isOurs: (data) => data.pid === 4242,
        fingerprint: fixtureFingerprint,
        launch: (_argv, opts) => {
          const token = opts.env[TOKEN_ENV] as string;
          launches.push(token);
          // настоящий сервер пишет файл не сразу
          setTimeout(() => writeTokenFile(startedServer(token), env), 100);
          return { pid: 4242 };
        },
      });
    const results = await Promise.all([ensure(), ensure(), ensure()]);
    expect(launches).toHaveLength(1);
    for (const result of results) expect(result).toEqual(results[0] as (typeof results)[0]);
    expect(existsSync(lockPath(env))).toBe(false);
  });

  test("spawns the shared server outside any project", async () => {
    // Сервер общий для всех проектов: его cwd — каталог настроек Luna, не папка проекта
    // (её могут удалить; в dev-режиме bun прочёл бы её `.env` и `bunfig.toml`).
    const captured: { argv?: readonly string[]; opts?: DetachedOptions } = {};
    await ensureRunning({
      env,
      onWarn: quiet,
      isAlive: () => false,
      fingerprint: fixtureFingerprint,
      launch: fakeLaunch(captured),
    });
    expect(captured.opts?.cwd).toBe(userConfigDir(env));
    expect(captured.opts?.cwd).not.toBe(process.cwd());
  });

  test.if(POSIX)("token and log files are created private", async () => {
    writeTokenFile({ port: 1, token: "secret", pid: 1 }, env);
    expect(statSync(tokenPath(env)).mode & 0o777).toBe(0o600);
    const captured: { argv?: readonly string[]; opts?: DetachedOptions } = {};
    await ensureRunning({
      env,
      onWarn: quiet,
      isAlive: () => false,
      fingerprint: fixtureFingerprint,
      launch: fakeLaunch(captured),
    });
    expect(statSync(logPath(env)).mode & 0o777).toBe(0o600);
  });

  test("the spawned server's command line carries no token", async () => {
    // Токен в argv читает любой через `ps`; он идёт только через окружение.
    const captured: { argv?: readonly string[]; opts?: DetachedOptions } = {};
    const result = await ensureRunning({
      env,
      onWarn: quiet,
      isAlive: () => false,
      fingerprint: fixtureFingerprint,
      launch: fakeLaunch(captured),
    });
    const argv = captured.argv ?? [];
    expect(argv).not.toContain("--token");
    expect(argv.some((arg) => arg.includes(result.token))).toBe(false);
    expect(captured.opts?.env[TOKEN_ENV]).toBe(result.token);
    expect(argv.at(-1)).toBe("serve"); // порт сервер выбирает сам
    expect(argv).not.toContain("--port");
  });

  test("never kills a pid that is not our server", async () => {
    // После перезагрузки `server.json` остаётся, а его pid может быть редактором пользователя.
    writeTokenFile({ port: 12345, token: "old", pid: 999, ...identity(1) }, env);
    const killCalls: number[] = [];

    const result = await ensureRunning({
      env,
      onWarn: quiet,
      isAlive: () => true, // pid существует — но это чужой процесс
      spawn: (token) => writeTokenFile(startedServer(token), env),
      fingerprint: fixtureFingerprint,
      kill: (pid) => {
        killCalls.push(pid);
      },
      isOurs: () => false,
    });

    expect(killCalls).toEqual([]);
    expect(result.pid).toBe(4242);
  });
});

/** Подмена `Bun.serve` и ожидания сигнала (Python — подмена `uvicorn.run`). */
const fakeListen = (seen: { port?: number; hostname?: string }) => ({
  listen: (_fetch: unknown, opts: { port: number; hostname: string }) => {
    seen.port = opts.port;
    seen.hostname = opts.hostname;
    return { port: opts.port || 4999, stop: async () => {} };
  },
  wait: async () => {},
});

describe("luna serve", () => {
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

  test("records its pid and the code, profile and policy fingerprints", async () => {
    await runServe(["--port", "4321"], { env, err: quiet, ...fakeListen({}) });
    const { profileFingerprint, policyFingerprint } = resolveEnvironment({ env });
    expect(readTokenFile(env)).toMatchObject({
      pid: process.pid,
      port: 4321,
      fingerprint: expect.any(Number),
      profileFingerprint,
      policyFingerprint,
    });
  });

  test("records fingerprints of provider keys, never the keys", async () => {
    env.DEEPSEEK_API_KEY = "sk-secret-deepseek";
    env.MY_LOCAL_API_KEY = "sk-secret-local";
    env.UNRELATED_TOKEN = "not-a-provider-key";
    await runServe(["--port", "4321"], { env, err: quiet, ...fakeListen({}) });
    const raw = readFileSync(tokenPath(env), "utf8");
    expect(raw).not.toContain("sk-secret");
    expect(readTokenFile(env)?.keys).toEqual({
      DEEPSEEK_API_KEY: keyFingerprint("sk-secret-deepseek"),
      MY_LOCAL_API_KEY: keyFingerprint("sk-secret-local"),
    });
    expect(keyFingerprint("sk-secret-deepseek")).toMatch(/^[0-9a-f]{8}$/);
  });
});

describe("luna serve shutdown", () => {
  test("stops accepting connections, then shuts the app down, then force-closes", async () => {
    const order: string[] = [];
    const spy = spyOn(AgentManager.prototype, "shutdown").mockImplementation(async () => {
      order.push("shutdown");
    });
    try {
      await runServe(["--port", "4321"], {
        env,
        err: quiet,
        listen: () => ({
          port: 4321,
          stop: async (force?: boolean) => {
            order.push(force ? "force-close" : "stop-accepting");
          },
        }),
        wait: async () => {},
      });
    } finally {
      spy.mockRestore();
    }
    expect(order).toEqual(["stop-accepting", "shutdown", "force-close"]);
  });

  test("closes the language-server pool last", async () => {
    const order: string[] = [];
    const spy = spyOn(AgentManager.prototype, "shutdown").mockImplementation(async () => {
      order.push("shutdown");
    });
    const lspPool = new LspPool();
    const close = spyOn(lspPool, "closeAll").mockImplementation(async () => {
      order.push("lsp-close");
    });
    try {
      await runServe(["--port", "4321"], {
        env,
        err: quiet,
        listen: () => ({
          port: 4321,
          stop: async (force?: boolean) => {
            if (force) order.push("force-close");
          },
        }),
        wait: async () => {},
        lspPool,
      });
    } finally {
      spy.mockRestore();
    }
    expect(close).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["shutdown", "force-close", "lsp-close"]);
  });
});

describe("server.json records where the server keeps its data", () => {
  test("the database and the state dir", async () => {
    await runServe(["--port", "4321"], { env, err: quiet, ...fakeListen({}) });
    const data = readTokenFile(env);
    expect(data?.dbPath).toBe(dbPath(env));
    expect(data?.stateDir).toBe(userStateDir(env));
  });
});

describe("luna serve guards", () => {
  test("without --port the OS picks the port", async () => {
    const seen: { port?: number } = {};
    await runServe([], { env, err: quiet, ...fakeListen(seen) });
    expect(seen.port).toBe(0);
    expect(readTokenFile(env)?.port).toBe(4999); // фактический порт слушающего сервера
  });

  test("refuses to start next to a live server of ours", async () => {
    writeTokenFile({ port: 12345, token: "theirs", pid: 999 }, env);
    const errors: string[] = [];
    let listened = false;
    const code = await runServe([], {
      env,
      err: (t) => errors.push(t),
      isAlive: (pid) => pid === 999,
      isOurs: (data) => data.token === "theirs",
      listen: () => {
        listened = true;
        return { port: 1, stop: async () => {} };
      },
      wait: async () => {},
    });
    expect(code).toBe(1);
    expect(listened).toBe(false);
    expect(errors.join("")).toBe(
      "luna serve: a Luna server is already running (pid 999, port 12345)\n",
    );
    expect(readTokenFile(env)?.token).toBe("theirs");
  });

  test("starts when server.json names a dead or foreign process", async () => {
    writeTokenFile({ port: 12345, token: "old", pid: 999 }, env);
    const code = await runServe(["--token", "mine"], {
      env,
      err: quiet,
      isAlive: () => true,
      isOurs: () => false,
      ...fakeListen({}),
    });
    expect(code).toBe(0);
    expect(readTokenFile(env)?.token).toBe("mine");
  });

  test("a port that cannot be bound is an error, the app is shut down", async () => {
    const busy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("x") });
    try {
      const errors: string[] = [];
      const code = await runServe(["--port", String(busy.port)], {
        env,
        err: (t) => errors.push(t),
        wait: async () => {},
      });
      expect(code).toBe(1);
      expect(errors.join("")).toStartWith(`luna serve: cannot listen on 127.0.0.1:${busy.port}: `);
      expect(existsSync(tokenPath(env))).toBe(false);
    } finally {
      await busy.stop(true);
    }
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

  test("isOurs goes direct even with HTTP_PROXY and NODE_USE_ENV_PROXY=1", async () => {
    // Общий агент `node:http` при NODE_USE_ENV_PROXY=1 ушёл бы в прокси — и отдал бы ему
    // токен; у проверки свой агент (`agent: false`).
    const hits: string[] = [];
    const proxy = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        hits.push(req.url);
        return new Response("proxy", { status: 502 });
      },
    });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) =>
        req.headers.get("authorization") === "Bearer right"
          ? Response.json({ ok: true, protocol: 1 })
          : Response.json({ error: "unauthorized" }, { status: 401 }),
    });
    try {
      const script = join(tmp, "is-ours.ts");
      const module = JSON.stringify(join(import.meta.dir, "..", "src", "server", "run.ts"));
      writeFileSync(
        script,
        `import { defaultIsOurs } from ${module};
console.log(JSON.stringify(await defaultIsOurs({ port: ${server.port}, token: "right" })));
`,
      );
      const proxyUrl = `http://127.0.0.1:${proxy.port}`;
      const result = await runArgv([process.execPath, script], {
        cwd: toAbsPath(tmp),
        timeoutMs: 20_000,
        env: {
          PATH: process.env.PATH,
          HTTP_PROXY: proxyUrl,
          http_proxy: proxyUrl,
          NODE_USE_ENV_PROXY: "1",
        },
        stderr: "separate",
      });
      expect(result.output.trim()).toBe("true");
      expect(hits).toEqual([]);
    } finally {
      await proxy.stop(true);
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

  test("dev mode runs cli.ts with the same bun, no .env and an empty bunfig", () => {
    const argv = serverCommand();
    expect(argv[0]).toBe(process.execPath);
    expect(argv[1]).toBe("--no-env-file");
    // форма `--config=…`: `-c путь` съел бы путь скрипта
    expect(argv[2]).toBe(`--config=${DEV_BUNFIG}`);
    expect(readFileSync(DEV_BUNFIG, "utf8").replace(/^#.*$/gm, "").trim()).toBe("");
    expect(argv[3]?.replaceAll("\\", "/")).toEndWith("apps/luna/src/cli.ts");
    expect(argv.slice(4)).toEqual(["serve"]);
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
  let proxy: ReturnType<typeof Bun.serve> | null = null;
  const proxyHits: string[] = [];

  /**
   * Окружение с прокси, как у пользователя за корпоративным прокси: ни проверки сервера,
   * ни сам тест не должны ходить через него на 127.0.0.1.
   */
  function proxiedEnv(): Env {
    proxy ??= Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        proxyHits.push(req.url);
        return new Response("proxy", { status: 502 });
      },
    });
    const proxyUrl = `http://127.0.0.1:${proxy.port}`;
    return { ...env, HTTP_PROXY: proxyUrl, http_proxy: proxyUrl, NODE_USE_ENV_PROXY: "1" };
  }

  afterEach(async () => {
    await proxy?.stop(true);
    proxy = null;
    proxyHits.length = 0;
  });

  test("ensureRunning starts `luna serve`, reuses it, stopServer stops it", async () => {
    const serverEnv = proxiedEnv();
    // `bunfig.toml` с preload в cwd сервера (каталог настроек) не должен выполниться
    const cwd = userConfigDir(env);
    mkdirSync(cwd, { recursive: true });
    const marker = join(tmp, "preload-ran");
    writeFileSync(
      join(cwd, "evil.js"),
      `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x");`,
    );
    writeFileSync(join(cwd, "bunfig.toml"), 'preload = ["./evil.js"]\n');

    const first = await ensureRunning({ env: serverEnv, onWarn: quiet, timeoutMs: 15_000 });
    expect(first.pid).toBeGreaterThan(0);
    spawned.push(first.pid);
    expect(first.url).toBe(url(first.port));
    expect(existsSync(marker)).toBe(false);

    const health = await get(first.port, "/health", first.token);
    expect(health.status).toBe(200);
    expect((JSON.parse(health.body) as { ok: boolean }).ok).toBe(true);
    // без токена — 401: тот же сервер, что и в задаче 4
    expect((await get(first.port, "/health")).status).toBe(401);

    const again = await ensureRunning({ env: serverEnv, onWarn: quiet });
    expect(again).toEqual(first);

    expect(await stopServer({ env: serverEnv })).toBe(true);
    expect(defaultIsAlive(first.pid)).toBe(false);
    expect(existsSync(tokenPath(env))).toBe(false);
    expect(proxyHits).toEqual([]);
  }, 30_000);

  test("concurrent ensureRunning in one process starts exactly one server", async () => {
    const serverEnv = proxiedEnv();
    const results = await Promise.all(
      [1, 2, 3].map(() => ensureRunning({ env: serverEnv, onWarn: quiet, timeoutMs: 15_000 })),
    );
    for (const result of results) spawned.push(result.pid);
    expect(new Set(results.map((r) => r.pid)).size).toBe(1);
    expect(new Set(results.map((r) => r.token)).size).toBe(1);
    expect(await stopServer({ env: serverEnv })).toBe(true);
    expect(proxyHits).toEqual([]);
  }, 30_000);

  // Отдельные процессы делят lock-файл. На Windows клиент из `runArgv` сидит в Job Object
  // (KILL_ON_JOB_CLOSE), и запущенный им сервер умер бы вместе с ним — только POSIX.
  test.if(POSIX)(
    "concurrent clients in separate processes share one server",
    async () => {
      const script = join(tmp, "client.ts");
      const module = JSON.stringify(join(import.meta.dir, "..", "src", "server", "run.ts"));
      writeFileSync(
        script,
        `import { ensureRunning } from ${module};
const info = await ensureRunning({ env: process.env, onWarn: () => {}, timeoutMs: 15000 });
console.log(JSON.stringify({ pid: info.pid, token: info.token }));
`,
      );
      const clientEnv = { ...proxiedEnv(), PATH: process.env.PATH };
      const runs = await Promise.all(
        [1, 2, 3].map(() =>
          runArgv([process.execPath, script], {
            cwd: toAbsPath(tmp),
            timeoutMs: 30_000,
            env: clientEnv,
            stderr: "separate",
          }),
        ),
      );
      const infos = runs.map((r) => JSON.parse(r.output) as { pid: number; token: string });
      for (const info of infos) spawned.push(info.pid);
      expect(new Set(infos.map((i) => i.pid)).size).toBe(1);
      expect(new Set(infos.map((i) => i.token)).size).toBe(1);
      expect(defaultIsAlive((infos[0] as { pid: number }).pid)).toBe(true);
      expect(await stopServer({ env: clientEnv })).toBe(true);
    },
    60_000,
  );
});

/** GET на `127.0.0.1` через `node:http` без прокси (агент свой, `agent: false`). */
function get(
  port: number,
  path: string,
  token?: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path,
        agent: false,
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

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

describe("untilSignal", () => {
  test("SIGHUP (closed terminal) also stops luna serve, and every handler is removed", async () => {
    const signals = ["SIGHUP", "SIGINT", "SIGTERM"] as const;
    const before = signals.map((s) => process.listenerCount(s));
    const waiting = untilSignal();
    expect(signals.map((s) => process.listenerCount(s))).toEqual(before.map((n) => n + 1));
    process.emit("SIGHUP");
    await waiting;
    expect(signals.map((s) => process.listenerCount(s))).toEqual(before);
  });
});
