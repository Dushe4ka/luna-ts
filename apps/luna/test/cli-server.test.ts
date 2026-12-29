import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  FakeProvider,
  type ModelRequest,
  type Provider,
  toAbsPath,
  userStateDir,
} from "@luna/core";
import { runServerCommand } from "../src/cli/server.ts";
import { main, VERSION } from "../src/cli.ts";
import { writeTokenFile } from "../src/server/auth.ts";
import { resolveEnvironment } from "../src/server/automation/environment.ts";
import { defaultBusyCheck, logPath } from "../src/server/run.ts";
import { dbPath } from "../src/store.ts";
import { cleanup, type Env, makeApp, makeEnv, type Served, serve } from "./support/server.ts";

function identity() {
  const { profileFingerprint, policyFingerprint } = resolveEnvironment({ env });
  return {
    profileFingerprint,
    policyFingerprint,
    dbPath: dbPath(env),
    stateDir: userStateDir(env),
  };
}
let tmp: string;
let env: Env;
let wd: string;
const served: Served[] = [];

beforeEach(() => {
  ({ tmp, env } = makeEnv("кли-server-"));
  mkdirSync(join(tmp, "work"));
  wd = toAbsPath(join(tmp, "work"));
});
afterEach(async () => {
  for (const s of served.splice(0)) await s.close();
  cleanup(tmp);
});

/** Запустить «старый» сервер (токен `t`) и записать его в `server.json` с отпечатком 1. */
function startOld(opts: Parameters<typeof makeApp>[1] = {}) {
  const app = makeApp(env, { ...opts, trustCheck: () => true });
  const s = serve(app);
  served.push(s);
  writeTokenFile(
    {
      port: Number(new URL(s.base).port),
      token: "t",
      pid: process.pid,
      fingerprint: 1,
      ...identity(),
    },
    env,
  );
  return s;
}

/** Запуск CLI в процессе; `extras` подменяют отпечаток и запуск сервера. */
async function run(extras: Parameters<typeof runServerCommand>[2], flags: string[] = []) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runServerCommand(
    ["ensure", "--json", ...flags],
    { env, out: (t) => out.push(t), err: (t) => err.push(t) },
    extras,
  );
  return { code, out: out.join(""), err: err.join("") };
}

/** «Запуск» нового сервера: тот же процесс-приложение, но с токеном от `ensureRunning`. */
function fakeSpawn(started: Served[]) {
  return (token: string) => {
    const s = serve(makeApp(env, { trustCheck: () => true }));
    served.push(s);
    started.push(s);
    writeTokenFile(
      {
        port: Number(new URL(s.base).port),
        token,
        pid: process.pid,
        fingerprint: 2,
        ...identity(),
      },
      env,
    );
  };
}

describe("luna server ensure --json", () => {
  test("запускает сервер и печатает url/token одной строкой JSON", async () => {
    const started: Served[] = [];
    const r = await run({ fingerprint: () => 2, spawn: fakeSpawn(started) });
    expect(r.code).toBe(0);
    expect(r.out.trim().split("\n")).toHaveLength(1);
    const json = JSON.parse(r.out);
    expect(json).toMatchObject({ ok: true, protocol: 1, version: VERSION, started: true });
    // журнал фонового сервера — для экрана ошибки десктопа
    expect(json.log).toBe(logPath(env));
    expect(json.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(typeof json.token).toBe("string");
  });

  test("тот же код уже работает — started: false, повторного запуска нет", async () => {
    startOld();
    const started: Served[] = [];
    const r = await run({ fingerprint: () => 1, spawn: fakeSpawn(started) });
    expect(JSON.parse(r.out)).toMatchObject({ ok: true, token: "t", started: false });
    expect(started).toHaveLength(0);
  });

  test("другая версия с идущей задачей — busy_other_version, старый сервер жив", async () => {
    const gate = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    const old = startOld({
      default: [FakeProvider.text("done")],
      wrap: (inner): Provider => ({
        name: "fake",
        async *stream(request: ModelRequest) {
          reached.resolve();
          await gate.promise;
          yield* inner.stream(request);
        },
      }),
    });
    expect(
      (
        await old.fetch("/sessions/t1/background", {
          method: "POST",
          json: { workdir: wd, content: "ждать" },
        })
      ).status,
    ).toBe(200);
    await reached.promise;
    const killed: number[] = [];
    const started: Served[] = [];
    try {
      const r = await run({
        fingerprint: () => 2,
        spawn: fakeSpawn(started),
        kill: (pid) => killed.push(pid),
      });
      expect(r.code).toBe(1);
      expect(JSON.parse(r.out)).toEqual({
        ok: false,
        error: "busy_other_version",
        version: VERSION,
        work: "running",
        log: logPath(env),
      });
      expect(killed).toEqual([]);
      expect(started).toHaveLength(0);
      // старый процесс жив и отвечает
      expect((await old.fetch("/health")).status).toBe(200);
    } finally {
      gate.resolve();
    }
  });

  test("--replace перезапускает занятый сервер другой версии (только по явному флагу)", async () => {
    startOld();
    const killed: number[] = [];
    const started: Served[] = [];
    const busy = async () => ({ busy: true, version: "0.9.0" });
    const plain = await run({
      fingerprint: () => 2,
      spawn: fakeSpawn(started),
      kill: (pid) => killed.push(pid),
      busyCheck: busy,
    });
    expect(JSON.parse(plain.out)).toMatchObject({ ok: false, error: "busy_other_version" });
    expect(killed).toEqual([]);
    const r = await run(
      {
        fingerprint: () => 2,
        spawn: fakeSpawn(started),
        kill: (pid) => killed.push(pid),
        isAlive: (pid) => pid === process.pid && killed.length === 0,
        busyCheck: busy,
      },
      ["--replace"],
    );
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ ok: true, started: true });
    expect(killed).toEqual([process.pid]);
    expect(started).toHaveLength(1);
  });

  test("старый сервер без маршрутов — busy_other_version с work: unknown", async () => {
    startOld();
    const r = await run({
      fingerprint: () => 2,
      spawn: fakeSpawn([]),
      kill: () => {},
      busyCheck: async () => ({ busy: true, version: "unknown", unknownWork: true }),
    });
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out)).toMatchObject({
      ok: false,
      error: "busy_other_version",
      version: "unknown",
      work: "unknown",
    });
  });

  test("другая версия без задач — перезапуск (started: true)", async () => {
    const old = startOld();
    const killed: number[] = [];
    const started: Served[] = [];
    const r = await run({
      fingerprint: () => 2,
      spawn: fakeSpawn(started),
      kill: (pid) => killed.push(pid),
      isAlive: (pid) => pid === process.pid && killed.length === 0,
    });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ ok: true, started: true });
    expect(killed).toEqual([process.pid]);
    expect(started).toHaveLength(1);
    expect(old.base).not.toBe(started[0]?.base);
  });

  test("refuseBusyRestart со старым мёртвым сервером — свежий запуск, не busy", async () => {
    writeTokenFile({ port: 1, token: "old", pid: 999999, fingerprint: 1, ...identity() }, env);
    const started: Served[] = [];
    const r = await run({
      fingerprint: () => 2,
      spawn: fakeSpawn(started),
      isAlive: () => false,
    });
    expect(JSON.parse(r.out)).toMatchObject({ ok: true, started: true });
    expect(started).toHaveLength(1);
  });

  test("явный refuseBusyRestart=false позволяет заменить занятую версию", async () => {
    startOld();
    const killed: number[] = [];
    const started: Served[] = [];
    const { ensureRunning } = await import("../src/server/run.ts");
    const info = await ensureRunning({
      env,
      coordinateUpdate: true,
      refuseBusyRestart: false,
      fingerprint: () => 2,
      spawn: fakeSpawn(started),
      kill: (pid) => killed.push(pid),
      isAlive: () => killed.length === 0,
      onWarn: () => {},
      busyCheck: async () => ({ busy: true, version: "x" }),
    });
    expect(killed).toEqual([process.pid]);
    expect(info.token).not.toBe("t");
  });

  test("ошибка запуска — ok:false с текстом и код 1", async () => {
    const r = await run({
      fingerprint: () => 2,
      timeoutMs: 100,
      spawn: () => {}, // файл токена не появится
    });
    expect(r.code).toBe(1);
    const json = JSON.parse(r.out);
    expect(json.ok).toBe(false);
    expect(json.error).toContain("did not start");
    expect(json.log).toBe(logPath(env));
  });

  test("stop останавливает только проверенный наш сервер", async () => {
    startOld();
    const out: string[] = [];
    const killed: number[] = [];
    const code = await runServerCommand(
      ["stop"],
      { env, out: (t) => out.push(t), err: () => {} },
      { kill: (pid) => killed.push(pid), isAlive: () => killed.length === 0 },
    );
    expect(code).toBe(0);
    expect(JSON.parse(out.join(""))).toEqual({ ok: true, stopped: true });
    expect(killed).toEqual([process.pid]);
  });

  test("неизвестный флаг ensure — usage и код 2", async () => {
    const err: string[] = [];
    const code = await runServerCommand(
      ["ensure", "--json", "--force"],
      { env, out: () => {}, err: (t) => err.push(t) },
      {},
    );
    expect(code).toBe(2);
    expect(err.join("")).toContain("--replace");
  });

  test("подкоманда подключена в main; без ensure — usage и код 2", async () => {
    const err: string[] = [];
    const code = await main(["server"], {
      env,
      out: () => {},
      err: (t) => err.push(t),
      cwd: wd,
      isTty: false,
    });
    expect(code).toBe(2);
    expect(err.join("")).toContain("usage: luna server");
  });
});

describe("defaultBusyCheck: занятость чужого сервера", () => {
  /** Поддельный сервер: ответ на каждый путь задаёт `routes` (нет пути — 404). */
  function fake(routes: Record<string, () => Response>) {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        const route = routes[url.pathname + url.search] ?? routes[url.pathname];
        return route ? route() : new Response("not found", { status: 404 });
      },
    });
    return {
      data: { port: server.port as number, token: "t", pid: 1 },
      stop: () => server.stop(true),
    };
  }

  const health = () => Response.json({ ok: true, protocol: 1, version: "0.9.0" });
  const idle = {
    "/health": health,
    "/sessions": () => Response.json({ sessions: [{ id: "a", status: "done" }] }),
    "/agents": () => Response.json({ runs: [{ finished: 1 }], tasks: [] }),
  };

  test("работы нет — не занят, версия из /health", async () => {
    const s = fake(idle);
    try {
      expect(await defaultBusyCheck(s.data)).toEqual({ busy: false, version: "0.9.0" });
    } finally {
      s.stop();
    }
  });

  test("идёт задача — занят", async () => {
    const s = fake({
      ...idle,
      "/sessions": () => Response.json({ sessions: [{ id: "a", status: "running" }] }),
    });
    try {
      expect(await defaultBusyCheck(s.data)).toEqual({ busy: true, version: "0.9.0" });
    } finally {
      s.stop();
    }
  });

  test("старая версия без /agents (404) — занят, работа неизвестна", async () => {
    const { "/agents": _, ...old } = idle;
    const s = fake(old);
    try {
      expect(await defaultBusyCheck(s.data)).toEqual({
        busy: true,
        version: "0.9.0",
        unknownWork: true,
      });
    } finally {
      s.stop();
    }
  });

  test("5xx — занят (осторожно), но не «неизвестно навсегда»", async () => {
    const s = fake({ ...idle, "/agents": () => new Response("boom", { status: 500 }) });
    try {
      expect(await defaultBusyCheck(s.data)).toEqual({ busy: true, version: "0.9.0" });
    } finally {
      s.stop();
    }
  });

  test("нет ответа (порт закрыт) — занят, версия unknown", async () => {
    const s = fake(idle);
    const { data } = s;
    s.stop();
    expect(await defaultBusyCheck(data)).toEqual({ busy: true, version: "unknown" });
  });
});
