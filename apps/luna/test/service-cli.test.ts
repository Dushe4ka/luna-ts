import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type runArgv, userStateDir } from "@luna/core";
import { runServerCommand } from "../src/cli/server.ts";
import { readTokenFile, tokenPath, writeTokenFile } from "../src/server/auth.ts";
import { resolveEnvironment } from "../src/server/automation/environment.ts";
import { ensureRunning, stopServer } from "../src/server/run.ts";
import { serviceCommand, serviceStatus } from "../src/service/index.ts";
import { launchAgent, ServiceManager, systemdUnit, windowsTask } from "../src/service/manager.ts";
import { managed, type Platform, readService, writeService } from "../src/service/state.ts";
import { dbPath } from "../src/store.ts";
import { cleanup, type Env, makeEnv } from "./support/server.ts";

let tmp: string;
let env: Env;
beforeEach(() => {
  ({ tmp, env } = makeEnv("luna service & тест-"));
  env.LUNA_PLUGIN_MODE = "local";
  env.SAMPLE_API_KEY = "fixture-sensitive";
  env.LUNA_SERVER_TOKEN = "fixture-sensitive";
  env.HTTPS_PROXY = "https://owner:fixture-sensitive@invalid";
});
afterEach(() => cleanup(tmp));

/** Подменяет все обращения к ОС, /health и проверку занятости. Только файлы во временном HOME. */
function host(platform: Platform = "linux") {
  function identity() {
    const { profileFingerprint, policyFingerprint } = resolveEnvironment({ env });
    return {
      profileFingerprint,
      policyFingerprint,
      dbPath: dbPath(env),
      stateDir: userStateDir(env),
    };
  }
  const calls: string[][] = [];
  const results: string[] = [];
  const killed: number[] = [];
  const os = {
    pid: 0,
    enabled: false,
    registered: false,
    linger: "no",
    busy: false,
    fail: "",
    timeout: false,
    task: "",
    xml: "",
    fingerprint: 7,
    starts: 0,
    publishOn: "",
    ignoresEnd: false,
  };
  const run: typeof runArgv = async (argv, opts) => {
    calls.push([...argv]);
    const ok = (output = "", exitCode = 0) => ({
      output,
      exitCode,
      aborted: false,
      timedOut: false,
      truncated: false,
    });
    if (JSON.stringify([argv, opts]).includes("fixture-sensitive"))
      throw new Error("secret in argv or env");
    if (argv.includes(os.fail)) return ok("fixture-sensitive", 1);
    if (os.publishOn && argv.includes(os.publishOn)) {
      os.pid = 701;
      writeTokenFile(
        {
          pid: os.pid,
          token: "fixture-sensitive",
          port: 4411,
          ...identity(),
          fingerprint: os.fingerprint,
        },
        env,
      );
    }
    if (argv.includes("show-user")) return ok(os.linger);
    if (argv.includes("enable-linger")) os.linger = "yes";
    if (argv.includes("show"))
      return ok(
        [
          `LoadState=${os.registered ? "loaded" : "not-found"}`,
          `ActiveState=${os.enabled && os.pid ? "active" : "inactive"}`,
          `UnitFileState=${os.enabled ? "enabled" : "disabled"}`,
        ].join("\n"),
      );
    if (argv.includes("print") && argv[2] !== "gui/501")
      return os.enabled ? ok("state = running") : ok("", 1);
    if (argv.includes("/Query"))
      return os.registered
        ? ok(os.task + (os.enabled ? "" : "<Enabled>false</Enabled>"))
        : ok("", 1);
    if (argv.includes("/user")) return ok('"pc\\user","S-1-5-21-500"');
    if (argv.includes("/Create")) {
      os.xml = argv[argv.indexOf("/XML") + 1] ?? "";
      os.task = readFileSync(os.xml, "utf16le");
      os.registered = true;
    }
    if (
      argv.includes("disable") ||
      argv.includes("bootout") ||
      (argv.includes("/End") && !os.ignoresEnd)
    ) {
      os.pid = 0;
      os.enabled = false;
    }
    if (argv.includes("/Disable")) os.enabled = false;
    if (argv.includes("/Delete")) os.registered = false;
    if (
      (argv.includes("--now") && argv.includes("enable")) ||
      argv.includes("bootstrap") ||
      argv.includes("/Run") ||
      argv.includes("kickstart")
    ) {
      os.registered = true;
      os.enabled = true;
      os.starts++;
      if (!os.timeout) {
        os.pid = 500 + os.starts;
        writeTokenFile(
          {
            pid: os.pid,
            token: "fixture-sensitive",
            port: 4411,
            ...identity(),
            fingerprint: os.fingerprint,
          },
          env,
        );
      }
    }
    return ok();
  };
  const opts = {
    env,
    platform,
    uid: 501,
    run,
    timeoutMs: 0,
    isAlive: (pid: number) => os.pid === pid,
    isOurs: () => true,
    busyCheck: async () => ({ busy: os.busy, version: "0.1.16" }),
    fingerprint: () => os.fingerprint,
    kill: (pid: number) => {
      killed.push(pid);
      os.pid = 0;
    },
    out: (text: string) => results.push(text),
    err: (text: string) => results.push(text),
  };
  const command = async (...args: string[]) => {
    results.length = 0;
    const exit = await serviceCommand([...args, "--json"], opts);
    const output = results.join("");
    expect(output).not.toContain("fixture-sensitive");
    expect(output).not.toContain(tmp);
    return { exit, ...JSON.parse(output) };
  };
  return { opts, os, calls, command, killed, manager: new ServiceManager(opts) };
}

test("Desktop не получает владение, когда служба публикует токен внутри ensure", async () => {
  const { opts, command, os } = host();
  await command("install");
  rmSync(tokenPath(env));
  os.publishOn = "show";
  const out: string[] = [];
  const code = await runServerCommand(
    ["ensure", "--json"],
    { env, out: (text) => out.push(text), err: opts.err },
    opts,
  );
  expect(code).toBe(0);
  expect(JSON.parse(out.join(""))).toMatchObject({ ok: true, started: false });
  expect(os.starts).toBe(1);
});

for (const action of ["stop", "uninstall"]) {
  test(`Windows ${action} завершает задачу даже до публикации токена`, async () => {
    const { command, os, calls } = host("win32");
    await command("install");
    rmSync(tokenPath(env));
    os.publishOn = "/Disable";
    expect(await command(action)).toMatchObject({ exit: 0, running: false });
    expect(calls.some((argv) => argv.includes("/End"))).toBe(true);
    expect(os.pid).toBe(0);
  });
}

test("server stop из CLI уважает занятость службы и завершает задачу через ОС", async () => {
  const { opts, command, os, killed } = host("win32");
  await command("install");
  const out: string[] = [];
  const stop = () =>
    runServerCommand(["stop"], { env, out: (text) => out.push(text), err: opts.err }, opts);
  os.busy = true;
  expect(await stop()).toBe(1);
  expect(JSON.parse(out.pop() ?? "")).toMatchObject({ ok: false, stopped: false });
  expect(readService(env)?.mode).toBe("enabled");
  os.busy = false;
  expect(await stop()).toBe(0);
  expect(JSON.parse(out.pop() ?? "")).toEqual({ ok: true, stopped: true });
  expect(os.pid).toBe(0);
  expect(killed).toEqual([]);
});

test("Windows не сообщает об успешной остановке, пока поздний сервер отвечает", async () => {
  const { command, os } = host("win32");
  await command("install");
  rmSync(tokenPath(env));
  os.publishOn = "/Disable";
  os.ignoresEnd = true;
  expect(await command("stop")).toMatchObject({ exit: 1, ok: false });
  expect(readTokenFile(env)?.pid).toBe(701);
});

for (const platform of ["linux", "darwin"] as const) {
  test(`${platform} откатывает частичную регистрацию и допускает повтор --auto`, async () => {
    const { os, command, manager } = host(platform);
    os.fail = platform === "linux" ? "enable" : "bootstrap";
    expect(await command("install", "--auto")).toMatchObject({ exit: 1 });
    expect(readService(env)).toBeNull();
    expect(existsSync(manager.file)).toBe(false);
    os.fail = "";
    expect(await command("install", "--auto")).toMatchObject({ exit: 0, running: true });
    expect(os.starts).toBe(1);
  });

  test(`${platform} uninstall удаляет оставшийся файл службы даже с прежним disabled`, async () => {
    const { os, command, manager } = host(platform);
    await command("install");
    os.pid = 0;
    os.enabled = false;
    writeService(env, { mode: "disabled" });
    expect(await command("uninstall")).toMatchObject({ exit: 0, installed: false });
    expect(existsSync(manager.file)).toBe(false);
  });
}

for (const platform of ["linux", "darwin", "win32"] as const) {
  describe(platform, () => {
    test("режим D9.4 переживает автозапуск, меняется через явную установку", async () => {
      const { command, os } = host(platform);
      const policy = join(tmp, "policy.json");
      writeFileSync(policy, JSON.stringify({ mode: "local" }));
      env.LUNA_PLUGIN_POLICY_FILE = policy;
      expect(await command("install")).toMatchObject({ exit: 0, running: true });
      delete env.LUNA_PLUGIN_MODE;
      delete env.LUNA_PLUGIN_POLICY_FILE;
      env.LUNA_AUTOMATIONS_V1 = "0";
      expect(await command("install")).toMatchObject({ exit: 0, running: true });
      expect(os.starts).toBe(2);
      expect(readService(env)).toMatchObject({
        env: {
          LUNA_AUTOMATIONS_V1: "0",
          LUNA_PLUGIN_MODE: "local",
          LUNA_PLUGIN_POLICY_FILE: policy,
        },
      });
      delete env.LUNA_AUTOMATIONS_V1;
      expect(await command("install", "--auto")).toMatchObject({ exit: 0, running: true });
      expect(readService(env)).toMatchObject({
        env: {
          LUNA_AUTOMATIONS_V1: "0",
          LUNA_PLUGIN_MODE: "local",
          LUNA_PLUGIN_POLICY_FILE: policy,
        },
      });
      expect(os.starts).toBe(2);
      expect(await command("install")).toMatchObject({ exit: 0, running: true });
      expect(os.starts).toBe(3);
      const current = readService(env);
      if (!managed(current)) throw Error("Нет службы");
      expect(current.env.LUNA_AUTOMATIONS_V1).toBeUndefined();
      expect(current.env.LUNA_PLUGIN_MODE).toBe("local");
      expect(current.env.LUNA_PLUGIN_POLICY_FILE).toBe(policy);
      expect(resolveEnvironment({ env: current.env })).toMatchObject({
        localOnly: true,
        publicNetwork: false,
      });
    });

    test("установка, повтор, клиент, остановка, запуск и удаление", async () => {
      const { os, calls, command, opts, manager, killed } = host(platform);
      expect(await command("install", "--auto")).toMatchObject({
        exit: 0,
        installed: true,
        autostart: true,
        running: true,
        mode: "enabled",
      });
      expect(await command("install")).toMatchObject({ exit: 0, running: true });
      expect(os.starts).toBe(1);
      const spec = platform === "win32" ? os.task : readFileSync(manager.file, "utf8");
      expect(spec).toContain("--service");
      expect(spec).not.toContain("fixture-sensitive");
      expect(JSON.stringify(readService(env))).not.toContain("fixture-sensitive");
      expect(readService(env)).toMatchObject({
        env: { LUNA_PLUGIN_MODE: "local", LUNA_DB: env.LUNA_DB },
      });
      if (platform === "win32") {
        expect(existsSync(os.xml)).toBe(false);
        expect(spec).toStartWith("\uFEFF");
        expect(spec).toContain("InteractiveToken");
        expect(spec).toContain("LeastPrivilege");
        expect(spec).toContain("<ExecutionTimeLimit>PT0S");
        expect(spec.match(/S-1-5-21-500/g)).toHaveLength(2);
        expect(JSON.stringify(calls)).not.toMatch(/powershell|cmd\.exe/i);
      } else if (platform === "darwin") {
        expect(manager.file).toContain("LaunchAgents");
        expect(spec).toContain("&amp;");
        expect(calls).toContainEqual(["/bin/launchctl", "bootstrap", "gui/501", manager.file]);
      } else {
        expect(spec).toContain("WantedBy=default.target");
        expect(spec).toContain("Restart=on-failure");
        expect(spec).toContain("HOME=");
        expect(spec).toContain("PATH=");
        expect(
          calls.filter((c) => c[0]?.endsWith("systemctl")).every((c) => c.includes("--user")),
        ).toBe(true);
      }
      const previous = calls.length;
      const client = {
        ...opts,
        fingerprint: () => 88,
        spawn: () => {
          throw Error("spawn");
        },
      };
      await expect(ensureRunning(client)).rejects.toMatchObject({ status: 409 });
      expect((await ensureRunning({ ...client, fingerprint: opts.fingerprint })).pid).toBe(os.pid);
      expect(calls).toHaveLength(previous);
      expect(await command("stop")).toMatchObject({ exit: 0, running: false, mode: "stopped" });
      await expect(ensureRunning(client)).rejects.toThrow("service start");
      expect(await command("install", "--auto")).toMatchObject({ exit: 0, skipped: true });
      expect(await command("start")).toMatchObject({ exit: 0, running: true });
      expect(os.starts).toBe(2);
      expect(await command("uninstall")).toMatchObject({
        exit: 0,
        installed: false,
        mode: "disabled",
      });
      const after = calls.length;
      expect(await command("install", "--auto")).toMatchObject({ exit: 0, skipped: true });
      expect(calls).toHaveLength(after);
      expect(killed).toEqual([]);
    });
  });
}

test("linger меняется только явно. Удаление Luna не отключает linger других служб", async () => {
  const { opts, command, os, calls } = host();
  expect(await command("install", "--auto")).toMatchObject({ linger: false });
  expect(await serviceStatus(opts)).toContain("последнего выхода из SSH");
  expect(calls.some((a) => a.includes("enable-linger"))).toBe(false);
  os.linger = "unknown";
  expect(await command("status")).toMatchObject({ linger: null });
  expect(await command("install", "--linger")).toMatchObject({ exit: 0, linger: true });
  expect(calls).toContainEqual(["/usr/bin/loginctl", "--no-ask-password", "enable-linger", "501"]);
  expect(await serviceStatus(opts)).toContain("без входа");
  expect(os.starts).toBe(1);
  await command("uninstall");
  expect(calls.some((a) => a.includes("disable-linger"))).toBe(false);
});

test("нет systemd — диагностика и ручной путь, без установки даже в SSH", async () => {
  const { os, command, opts, manager } = host();
  os.fail = "show";
  expect(await command("status")).toMatchObject({ available: false, installed: false });
  expect(await serviceStatus(opts)).toContain("luna serve");
  expect(await command("install")).toMatchObject({ exit: 1 });
  expect(readService(env)).toBeNull();
  expect(existsSync(manager.file)).toBe(false);
});

test("передача старого 0.1.16 не прерывает задачи и ждёт завершения даже при той же версии", async () => {
  const { opts, os, command, killed } = host();
  os.pid = 123;
  writeTokenFile(
    {
      pid: 123,
      port: 5512,
      token: "fixture-sensitive",
      fingerprint: 1,
      dbPath: env.LUNA_DB as string,
    },
    env,
  );
  os.busy = true;
  expect(await command("install", "--auto")).toMatchObject({ exit: 1 });
  await expect(
    ensureRunning({
      ...opts,
      spawn: () => {
        throw Error("spawn");
      },
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect(readService(env)).toBeNull();
  expect(killed).toEqual([]);
  os.busy = false;
  expect(await command("install", "--auto")).toMatchObject({ exit: 0, running: true });
  expect(killed).toEqual([123]);
  os.busy = true;
  os.fingerprint++;
  expect(await command("install", "--auto")).toMatchObject({ exit: 1 });
  expect(os.starts).toBe(1);
  os.busy = false;
  expect(await command("install", "--auto")).toMatchObject({ exit: 0, running: true });
  expect(os.starts).toBe(2);
  expect(killed).toEqual([123]);
});

test("server stop делегирует службе, клиент не отменяет явную остановку из ОС", async () => {
  const { os, command, opts, killed } = host();
  await command("install");
  expect(await stopServer(opts)).toBe(true);
  expect(readTokenFile(env)).toBeNull();
  expect(readService(env)?.mode).toBe("stopped");
  expect(killed).toEqual([]);
  await command("start");
  os.pid = 0;
  await expect(ensureRunning(opts)).rejects.toThrow("service start");
  expect(os.starts).toBe(2);
});

test("несовместимый сервер и подмена профиля не приводят к замене процесса клиента", async () => {
  const { command, opts, os, killed } = host();
  await command("install");
  writeTokenFile({ pid: os.pid, port: 5555, token: "fixture-sensitive", fingerprint: 1 }, env);
  await expect(ensureRunning({ ...opts, refuseBusyRestart: false })).rejects.toMatchObject({
    status: 409,
  });
  expect(await command("status")).toMatchObject({ outdated: true });
  env.LUNA_DB = join(tmp, "other.db");
  expect(await command("status")).toMatchObject({ profileMismatch: true });
  await expect(ensureRunning(opts)).rejects.toMatchObject({ status: 409 });
  expect(killed).toEqual([]);
});

test("перенесённый бинарник требует явного исправления пути", async () => {
  const { command, opts, os } = host("win32");
  await command("install");
  const state = readService(env);
  if (!managed(state)) throw Error();
  writeService(env, { ...state, executable: join(tmp, "moved.exe") });
  expect(await command("status")).toMatchObject({ pathChanged: true });
  expect(await command("install", "--auto")).toMatchObject({ exit: 1 });
  expect(await serviceStatus(opts)).toContain("Путь");
  expect(await command("install")).toMatchObject({ exit: 0, pathChanged: false });
  expect(os.starts).toBe(2);
});

test("отказ, таймаут и произвольный stderr не раскрывают данные профиля", async () => {
  const { command, os, manager } = host();
  os.fail = "enable";
  expect(await command("install")).toMatchObject({ exit: 1 });
  os.fail = "";
  os.timeout = true;
  expect(await command("install")).toMatchObject({ exit: 1 });
  expect(existsSync(manager.file)).toBe(true);
});

test("не перезаписывает чужой unit, не запрашивает пароль и отсекает неизвестные флаги", async () => {
  const { manager, command, calls, opts } = host();
  expect(await serviceCommand(["install", "--auto", "--linger"], opts)).toBe(2);
  expect(await serviceCommand(["install", "--token", "dummy"], opts)).toBe(2);
  expect(calls).toHaveLength(0);
  mkdirSync(dirname(manager.file), { recursive: true });
  writeFileSync(manager.file, "other unit");
  expect(await command("install")).toMatchObject({ exit: 1 });
  expect(readFileSync(manager.file, "utf8")).toBe("other unit");
});

test("аргументы с пробелами, XML и спецсимволами systemd остаются одним значением", () => {
  expect(systemdUnit("luna", ["/a b/%i/$HOME", "serve"], env)).toContain(
    '"/a b/%%i/$$HOME" "serve"',
  );
  expect(launchAgent("luna", ["/a <b>/&"], env)).toContain("<string>/a &lt;b&gt;/&amp;</string>");
  const cmd = windowsTask(
    "luna",
    ["C:\\one two\\luna.exe", "serve", "--service", "C:\\a & b"],
    "C:\\a & b",
    "S-1-5-21-500",
  );
  expect(cmd).toContain("<Command>C:\\one two\\luna.exe</Command>");
  expect(cmd).toContain('"C:\\a &amp; b"');
});
