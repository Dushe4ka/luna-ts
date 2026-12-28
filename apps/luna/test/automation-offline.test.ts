import { expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { userStateDir } from "@luna/core";
import { configPath } from "../src/config/config.ts";
import { piEdition } from "../src/extensions/pi-pack.ts";
import { openPlannerWithoutModel } from "../src/offline.ts";
import { createApp, shutdown } from "../src/server/app.ts";
import { writeTokenFile } from "../src/server/auth.ts";
import { ensureRunning } from "../src/server/run.ts";
import { type Platform, serviceEnvironment, writeService } from "../src/service/state.ts";
import { dbPath } from "../src/store.ts";
import { runTui } from "../src/tui/run.tsx";
import { VERSION } from "../src/version.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

for (const legacy of [false, true])
  test(`планировщик без агента, localOnly, прежний сервер модели ${legacy}`, async () => {
    const { env, tmp } = makeEnv();
    let outboundRequests = 0,
      externalProcesses = 0;
    if (legacy) {
      mkdirSync(dirname(configPath(env)), { recursive: true });
      writeFileSync(
        configPath(env),
        '[model]\nprovider="office"\n[provider.custom.office]\nbase_url="https://office.test/v1"\n',
      );
      env.OFFICE_API_KEY = "fixture";
      writeFileSync(
        join(dirname(configPath(env)), "mcp.json"),
        JSON.stringify({ mcpServers: { docs: { command: "fixture-disabled" } } }),
      );
    }
    env.LUNA_AUTOMATIONS_V1 = "1";
    const access = openPlannerWithoutModel({ env, localOnly: true });
    expect(access.environment.localOnly).toBe(true);
    expect(env.LUNA_PLUGIN_MODE).toBeUndefined();
    const blocked = async () => {
      outboundRequests++;
      throw Error("network");
    };
    const spawn = spyOn(Bun, "spawn").mockImplementation(() => {
      externalProcesses++;
      throw Error("unexpected process");
    });
    const sync = spyOn(Bun, "spawnSync").mockImplementation(() => {
      externalProcesses++;
      throw Error("unexpected process");
    });
    const app = createApp({
      env: access.env,
      token: "t",
      trustCheck: null,
      providerFetch: blocked,
      channels: { fetch: blocked },
      weekly: async () => {
        externalProcesses++;
      },
      build: async () => {
        externalProcesses++;
        throw Error("agent");
      },
    });
    try {
      const paths: string[] = [];
      const answers = ["automations", "/cancel"];
      const errors: string[] = [];
      const code = await runTui(
        ["--planner", "--local-only"],
        {
          env,
          cwd: tmp,
          isTty: true,
          err: (t) => errors.push(t),
          out: () => {},
          ask: async () => answers.shift() ?? "/cancel",
          connect: async (e) => {
            expect(e.LUNA_PLUGIN_MODE).toBe("local");
            return { url: "http://localhost", token: "t" };
          },
          fetch: async (url, init) => {
            if (new URL(url).origin !== "http://localhost") return blocked();
            paths.push(new URL(url).pathname);
            return app.request(new Request(url, init));
          },
        },
        "usage",
      );
      expect(errors).toEqual([]);
      expect(answers).toEqual([]);
      expect(paths.filter((p) => p.endsWith("/automations"))).toHaveLength(1);
      const localSuccess = code === 0 && paths.some((p) => p.endsWith("/automations"));
      expect([outboundRequests, externalProcesses, localSuccess]).toEqual([0, 0, true]);
      expect(
        paths.every((p) => !/(providers|channels|prices|messages|state|catalog)/.test(p)),
      ).toBe(true);
    } finally {
      spawn.mockRestore();
      sync.mockRestore();
      await shutdown(app);
      cleanup(tmp);
    }
  });

test("offline допускает именованный внутренний сервер, localOnly не наследует это разрешение", () => {
  const { env, tmp } = makeEnv();
  try {
    mkdirSync(dirname(configPath(env)), { recursive: true });
    writeFileSync(configPath(env), "[network]\noffline=true\n");
    const office = {
      id: "office",
      revision: "v1",
      purpose: "model",
      network: "internal",
      url: "https://office.test/v1",
    } as const;
    const normal = openPlannerWithoutModel({ env }).environment;
    const strict = openPlannerWithoutModel({ env, localOnly: true }).environment;
    expect(normal.allows(office)).toBe(true);
    expect(normal.telegram).toBe(false);
    expect(strict.allows(office)).toBe(false);
    expect(strict.telegram).toBe(false);
    expect(strict.policyFingerprint).not.toBe(normal.policyFingerprint);
    expect(strict.allows({ ...office, network: "local", url: "http://localhost:3000" })).toBe(true);
  } finally {
    cleanup(tmp);
  }
});
for (const mode of ["обычный", "занятый", "старая служба"])
  test(`localOnly · ${mode} · нет остановки, второго писателя или передачи задания`, async () => {
    const { env, tmp } = makeEnv();
    try {
      const before = openPlannerWithoutModel({ env });
      const strict = openPlannerWithoutModel({ env, localOnly: true });
      const token = {
        pid: 4444,
        port: 4321,
        token: "fixture",
        dbPath: dbPath(env),
        stateDir: userStateDir(env),
        fingerprint: 7,
        profileFingerprint: before.environment.profileFingerprint,
      };
      if (mode === "старая служба") {
        const platform = process.platform as Platform;
        writeService(strict.env, {
          mode: "enabled",
          platform,
          executable: process.execPath,
          edition: piEdition(),
          version: VERSION,
          fingerprint: 7,
          env: serviceEnvironment(strict.env, platform, process.execPath),
        });
        writeTokenFile(token, env);
      } else
        writeTokenFile({ ...token, policyFingerprint: before.environment.policyFingerprint }, env);
      const calls: string[] = [];
      const connect = () =>
        ensureRunning({
          env: strict.env,
          isAlive: () => true,
          isOurs: () => true,
          fingerprint: () => 7,
          kill: () => {
            calls.push("kill");
            throw Error();
          },
          spawn: () => {
            calls.push("spawn");
            throw Error();
          },
          busyCheck: async () => ({ busy: mode === "занятый", version: VERSION }),
        });
      await expect(connect()).rejects.toThrow("Конфликт");
      const code = await runTui(
        ["--planner", "--local-only"],
        {
          cwd: tmp,
          env,
          isTty: true,
          connect,
          out: () => {},
          err: () => {},
          fetch: async () => {
            calls.push("request");
            throw Error();
          },
        },
        "usage",
      );
      expect(code).toBe(1);
      expect(calls).toEqual([]);
      writeTokenFile({ ...token, policyFingerprint: strict.environment.policyFingerprint }, env);
      expect((await connect()).port).toBe(4321);
      expect(calls).toEqual([]);
    } finally {
      cleanup(tmp);
    }
  });

test("папка Личного не даёт доверие HOME, неожиданные флаги не включают чат", async () => {
  const { tmp, env } = makeEnv();
  try {
    env.LUNA_PERSONAL_DIR = env.HOME;
    const calls: string[] = [];
    for (const args of [
      ["--planner"],
      ["--local-only"],
      ["--planner", "--model", "test"],
      ["--planner", "--access", "full"],
    ]) {
      const code = await runTui(
        args,
        {
          env,
          cwd: tmp,
          isTty: true,
          err: () => {},
          out: () => {},
          ask: async () => "/cancel",
          connect: async () => {
            calls.push("connect");
            throw Error();
          },
        },
        "usage",
      );
      expect(code).toBe(2);
    }
    expect(calls).toEqual([]);
  } finally {
    cleanup(tmp);
  }
});

test("повторный вход по ID не создаёт новую сессию и не запрашивает состояние агента", async () => {
  const { tmp, env } = makeEnv();
  const paths: string[] = [];
  try {
    const code = await runTui(
      ["--planner", "--resume", "prior"],
      {
        env,
        cwd: tmp,
        isTty: true,
        connect: async () => ({ url: "http://localhost", token: "t" }),
        fetch: async (url, init) => {
          paths.push(`${init.method} ${new URL(url).pathname}`);
          return Response.json({
            sessions: [{ id: "prior", title: "Отчёт", workdir: tmp, status: "idle", updated: 1 }],
          });
        },
        detectDark: async () => false,
        tuiLaunch: async (launch) => {
          expect(launch.planner?.sessionId).toBe("prior");
          expect(launch.props.model).toBeNull();
          return 0;
        },
        out: () => {},
        err: () => {},
      },
      "usage",
    );
    expect(code).toBe(0);
    expect(paths).toEqual(["GET /sessions"]);
  } finally {
    cleanup(tmp);
  }
});

test("после перезапуска виден первый черновик без сообщений и без --resume", async () => {
  const { tmp, env } = makeEnv();
  env.LUNA_AUTOMATIONS_V1 = "1";
  const built: string[] = [];
  const sessions: string[] = [];
  const titles: string[] = [];
  const paths: string[] = [];
  try {
    for (const pass of [0, 1]) {
      const app = makeApp({ ...env, LUNA_PLUGIN_MODE: "local" }, { built });
      try {
        const errors: string[] = [];
        const code = await runTui(
          ["--planner", "--local-only"],
          {
            env: { ...env },
            cwd: tmp,
            isTty: true,
            err: (t) => errors.push(t),
            out: () => {},
            connect: async () => ({ url: "http://localhost", token: "t" }),
            detectDark: async () => false,
            fetch: async (url, init) => {
              paths.push(new URL(url).pathname);
              return app.fetch(new Request(url, init));
            },
            tuiLaunch: async ({ props }) => {
              sessions.push(props.sessionId);
              const api = props.client.automations(props.sessionId);
              if (!pass)
                await api.createDraft({
                  requestId: crypto.randomUUID(),
                  title: "Первая сводка",
                  baseVersion: 0,
                  expectedRevision: 0,
                  expectedDraftRevision: 0,
                  content: {
                    schemaVersion: 1,
                    graph: {
                      nodes: [
                        { nodeId: "start", type: "manual", version: 1, inputs: {}, config: {} },
                      ],
                      edges: [],
                    },
                    settings: {},
                    dependencies: [],
                    permissions: [],
                  },
                });
              titles.push(...(await api.snapshot()).items.map((item) => item.title));
              return 0;
            },
          },
          "usage",
        );
        expect(errors).toEqual([]);
        expect(code).toBe(0);
      } finally {
        await shutdown(app);
      }
    }
    expect(titles).toEqual(["Первая сводка", "Первая сводка"]);
    expect(sessions[1]).toBe(sessions[0]);
    expect(paths.filter((p) => p === "/sessions")).toHaveLength(1);
    expect(paths.some((p) => /messages|state|providers/.test(p))).toBe(false);
    expect(built).toEqual([]);
  } finally {
    cleanup(tmp);
  }
});
