import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type runArgv, userConfigDir } from "@luna/core";
import { Gateway } from "../src/channels/gateway.ts";
import { runServerCommand } from "../src/cli/server.ts";
import { piEdition } from "../src/extensions/pi-pack.ts";
import { shutdown } from "../src/server/app.ts";
import { readTokenFile, writeTokenFile } from "../src/server/auth.ts";
import { Planner } from "../src/server/planner.ts";
import { codeFingerprint, ensureRunning, runServe, stopServer } from "../src/server/run.ts";
import { serviceCommand } from "../src/service/index.ts";
import {
  type Platform,
  type Registration,
  serviceEnvironment,
  serviceLaunch,
  writeService,
} from "../src/service/state.ts";
import { VERSION } from "../src/version.ts";
import { cleanup, type Env, makeApp, makeEnv } from "./support/server.ts";

let tmp: string;
let env: Env;
beforeEach(() => {
  ({ tmp, env } = makeEnv("luna-owner-"));
  env.LUNA_PLUGIN_MODE = "local";
});
afterEach(() => cleanup(tmp));

function register(mode: Registration["mode"] = "enabled") {
  const platform = process.platform as Platform;
  writeService(env, {
    mode,
    platform,
    executable: process.execPath,
    edition: piEdition(),
    version: VERSION,
    fingerprint: codeFingerprint(),
    env: serviceEnvironment(env, platform, process.execPath),
  });
  return ["--service", userConfigDir(env)];
}

test.each([undefined, "0", "1", "invalid"])(
  "фоновая служба восстанавливает доступность D9.4 до открытия профиля %#",
  async (flag) => {
    env.LUNA_AUTOMATIONS_V1 = flag;
    register();
    const restored: Env = {};
    expect(serviceLaunch(restored, userConfigDir(env))).toBe(true);
    const app = makeApp(restored);
    try {
      expect(restored.LUNA_PLUGIN_MODE).toBe("local");
      const response = await app.request("/planner/count?features=1", {
        headers: { authorization: "Bearer t" },
      });
      expect(await response.json()).toEqual({
        count: 0,
        automationsV1: flag === undefined || flag === "1",
      });
    } finally {
      await shutdown(app);
    }
  },
);

const quiet = () => {};
const listen = () => ({ port: 5001, stop: async () => {} });

test("install --auto до TUI и server ensure из Desktop подключаются к одному локальному серверу", async () => {
  const closed = Promise.withResolvers<void>();
  const errors: string[] = [];
  const err = (text: string) => errors.push(text);
  const launched: Promise<number>[] = [];
  const bootEnv: Env = {};
  env.LUNA_PERSONAL_DIR = join(tmp, "personal");
  const run: typeof runArgv = async (argv) => {
    if (argv.includes("bootstrap") || argv.includes("--now") || argv.includes("/Run")) {
      launched.push(
        runServe(["--service", userConfigDir(env)], {
          env: bootEnv,
          err,
          wait: () => closed.promise,
        }),
      );
    }
    const output = argv.includes("/user")
      ? "S-1-5-21-501"
      : argv.includes("/Query")
        ? `Luna CLI ${argv[3]}`
        : "LoadState=loaded\nUnitFileState=enabled\nActiveState=active\nstate = running";
    const missing =
      (argv.includes("/Query") || (argv.includes("print") && argv[2]?.includes("com.luna."))) &&
      launched.length === 0;
    return {
      exitCode: missing ? 1 : 0,
      output: argv.includes("show") && !launched.length ? "LoadState=not-found" : output,
      aborted: false,
      timedOut: false,
      truncated: false,
    };
  };
  try {
    const service = serviceCommand(["install", "--auto"], { env, run, err, out: quiet });
    const client = ensureRunning({
      env,
      run,
      spawn: () => {
        throw Error("unexpected spawn");
      },
    });
    expect(await service).toBe(0);
    const tui = await client;
    expect(tui.managed).toBe(true);
    expect(bootEnv.LUNA_PERSONAL_DIR).toBe(env.LUNA_PERSONAL_DIR);
    expect(tui.url).toStartWith("http://127.0.0.1:");
    const responses: string[] = [];
    const desktop = {
      env: { ...env, LUNA_LEGACY_PERSONAL_DIR: join(tmp, "Documents", "Luna") },
      err,
      out: (s: string) => responses.push(s),
    };
    expect(
      await runServerCommand(["ensure", "--json"], desktop, {
        run,
        fingerprint: codeFingerprint,
        kill: () => {
          throw Error("unexpected kill");
        },
        spawn: () => {
          throw Error("unexpected spawn");
        },
      }),
    ).toBe(0);
    expect(JSON.parse(responses.join(""))).toMatchObject({
      started: false,
      url: tui.url,
      token: tui.token,
    });
    expect(launched).toHaveLength(1);
    expect(errors).toEqual([]);
  } finally {
    closed.resolve();
    await Promise.all(launched);
  }
});

for (const local of [true, false])
  test(`единственный владелец выбирает каналы перед D9 и держит lock до завершения (local=${local})`, async () => {
    if (!local) delete env.LUNA_PLUGIN_MODE;
    const argv = register();
    const order: string[] = [];
    const channels = spyOn(Gateway.prototype, "start").mockImplementation(() => {
      order.push("channels");
    });
    const planner = spyOn(Planner.prototype, "start").mockImplementation(() => {
      order.push("planner");
    });
    const wait = Promise.withResolvers<void>();
    const closing = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const errors: string[] = [];
    const serviceEnv: Env = { LUNA_SERVER_TOKEN: "fixture-ignored" };
    const serve = () =>
      runServe(argv, {
        env: serviceEnv,
        err: (s) => errors.push(s),
        listen: () => ({
          port: 5001,
          stop: async (force) => {
            if (force) {
              closing.resolve();
              await finish.promise;
            }
          },
        }),
        wait: () => wait.promise,
      });
    const first = serve();
    try {
      expect(order).toEqual(local ? ["planner"] : ["channels", "planner"]);
      expect(await serve()).toBe(1);
      expect(serviceEnv.LUNA_PLUGIN_MODE).toBe(env.LUNA_PLUGIN_MODE);
      expect(serviceEnv.LUNA_DB).toBe(env.LUNA_DB);
      expect(readTokenFile(env)?.token).not.toBe("fixture-ignored");
      expect(readTokenFile(env)?.dbPath).toBe(env.LUNA_DB);
      wait.resolve();
      await closing.promise;
      expect(await serve()).toBe(1);
      expect(errors.join("")).toContain("already running");
      expect(order).toEqual(local ? ["planner"] : ["channels", "planner"]);
    } finally {
      finish.resolve();
      wait.resolve();
      channels.mockRestore();
      planner.mockRestore();
      expect(await first).toBe(0);
    }
    expect(existsSync(join(userConfigDir(env), "server.owner.lock"))).toBe(false);
  });

test("после stop даже запоздалый запуск из ОС не поднимает второй процесс", async () => {
  const args = register("stopped");
  const deps = {
    env,
    err: quiet,
    listen: () => {
      throw new Error("listen");
    },
  };
  expect(await runServe(args, deps)).toBe(0);
  expect(await runServe([], deps)).toBe(1);
  expect(readTokenFile(env)).toBeNull();
});

test("ошибка bind освобождает владельца до повторного запуска", async () => {
  expect(
    await runServe([], {
      env,
      err: quiet,
      listen: () => {
        throw Error("bind");
      },
    }),
  ).toBe(1);
  expect(await runServe([], { env, err: quiet, listen, wait: async () => {} })).toBe(0);
});

test("не затирает token работающего сервера при зависании проверки", async () => {
  const wait = Promise.withResolvers<void>();
  const first = runServe([], { env, err: quiet, listen, wait: () => wait.promise });
  const before = readTokenFile(env);
  try {
    expect(before?.pid).toBe(process.pid);
    await expect(
      ensureRunning({
        env,
        isAlive: () => true,
        isOurs: () => false,
        spawn: () => {
          throw Error("spawn");
        },
      }),
    ).rejects.toThrow("уже запускается");
    expect(readTokenFile(env)).toEqual(before);
  } finally {
    wait.resolve();
    await first;
  }
});

test("остановка по таймауту не удаляет запись живого сервера", async () => {
  const current = { pid: 1000, port: 4411, token: "fixture" };
  writeTokenFile(current, env);
  await expect(
    stopServer({ env, timeoutMs: 0, isOurs: () => true, isAlive: () => true, kill: quiet }),
  ).rejects.toThrow("не остановился");
  expect(readTokenFile(env)).toEqual(current);
});

test("повреждённое состояние не открывает резервный путь запуска", async () => {
  register();
  writeFileSync(join(userConfigDir(env), "service-state.json"), "{");
  await expect(
    ensureRunning({
      env,
      spawn: () => {
        throw Error("spawn");
      },
    }),
  ).rejects.toThrow("Повреждены");
  expect(await runServe([], { env, err: quiet, listen, wait: async () => {} })).toBe(1);
});
