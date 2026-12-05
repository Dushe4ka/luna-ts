import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ProjectIndex, runArgv, scrubEnv, toAbsPath } from "@luna/core";
import { makeTrustCheck, type TrustCheck } from "../src/server/trust.ts";
import { dbPath } from "../src/store.ts";
import {
  cleanup,
  type Env,
  makeApp,
  makeEnv,
  readSse,
  type Served,
  serve,
} from "./support/server.ts";

let tmp: string;
let env: Env;
let project: string;
let served: Served | null = null;

beforeEach(() => {
  ({ tmp, env } = makeEnv("доверие-"));
  project = join(tmp, "проект");
  mkdirSync(project);
});
afterEach(async () => {
  await served?.close();
  served = null;
  cleanup(tmp);
});

const start = (trustCheck: TrustCheck | null = makeTrustCheck(env)) => {
  const app = makeApp(env, { trustCheck });
  served = serve(app);
  return { app, s: served };
};

const trust = (path: string) => {
  const index = new ProjectIndex(dbPath(env));
  try {
    index.trust(toAbsPath(path));
  } finally {
    index.close();
  }
};

// Каждый маршрут с `workdir`, включая slash-команды (`/command`, `/commands`).
const ROUTES = [
  ["GET", "/sessions", "params"],
  ["POST", "/sessions", "json"],
  ["GET", "/sessions/t1/messages", "params"],
  ["POST", "/sessions/t1/messages", "json"],
  ["POST", "/sessions/t1/background", "json"],
  ["GET", "/sessions/t1/state", "params"],
  ["POST", "/sessions/t1/command", "json"],
  ["GET", "/commands", "params"],
  ["POST", "/credentials", "json"],
] as const;

describe("server trust", () => {
  for (const [method, path, where] of ROUTES) {
    test(`untrusted workdir is rejected: ${method} ${path}`, async () => {
      const { app, s } = start();
      const body = {
        workdir: project,
        content: "hi",
        line: "/plan",
        provider: "anthropic",
        key: "sk-x",
      };
      const resp =
        where === "params"
          ? await s.fetch(`${path}?workdir=${encodeURIComponent(project)}`, { method })
          : await s.fetch(path, { method, json: body });
      expect(resp.status).toBe(403);
      expect(await resp.json()).toEqual({ error: "workdir_not_trusted", workdir: project });
      // для недоверенной папки агент не собирается
      expect(app.state.runtimes.all()).toEqual([]);
    });
  }

  test("session routes without a workdir need a loaded session", async () => {
    const { app, s } = start();
    const approve = await s.fetch("/sessions/t1/approve", {
      method: "POST",
      json: { call_id: "c1", decision: { type: "approve" } },
    });
    const cancel = await s.fetch("/sessions/t1/cancel", { method: "POST" });
    const events = await readSse(await s.fetch("/sessions/t1/events"));
    expect(approve.status).toBe(404);
    expect(await cancel.json()).toEqual({ cancelled: false });
    expect(events).toEqual([]);
    expect(app.state.runtimes.all()).toEqual([]);
    expect(app.state.log.info("t1")).toBeNull();
  });

  test("an untrusted folder's user command never runs its shell", async () => {
    const commands = join(project, ".luna", "commands");
    mkdirSync(commands, { recursive: true });
    writeFileSync(join(commands, "p.md"), "!`touch pwned`");
    const { app, s } = start();
    const run = await s.fetch("/sessions/t1/command", {
      method: "POST",
      json: { workdir: project, line: "/p" },
    });
    const list = await s.fetch(`/commands?workdir=${encodeURIComponent(project)}`);
    expect([run.status, list.status]).toEqual([403, 403]);
    expect(existsSync(join(project, "pwned"))).toBe(false);
    expect(app.state.runtimes.all()).toEqual([]);
    // после доверия команда видна и выполняется
    trust(project);
    const listed = (await (
      await s.fetch(`/commands?workdir=${encodeURIComponent(project)}`)
    ).json()) as { commands: Array<{ name: string }> };
    expect(listed.commands.some((c) => c.name === "/p")).toBe(true);
  });

  test("a missing workdir is a 400", async () => {
    const resp = await start().s.fetch("/sessions");
    expect(resp.status).toBe(400);
    expect(await resp.json()).toEqual({ error: "workdir_required" });
  });

  test("trust granted after the server started is honoured", async () => {
    const { s } = start();
    const url = `/sessions?workdir=${encodeURIComponent(project)}`;
    expect((await s.fetch(url)).status).toBe(403);
    trust(project); // например, позже `luna` запустили в этой папке
    expect((await s.fetch(url)).status).toBe(200);
  });

  test("no trust check means no enforcement", async () => {
    const { s } = start(null);
    const resp = await s.fetch(`/sessions?workdir=${encodeURIComponent(project)}`);
    expect(resp.status).toBe(200);
  });

  test("the real trust check reads luna_projects on every call", () => {
    const check = makeTrustCheck(env);
    try {
      expect(check(project)).toBe(false);
      trust(project);
      expect(check(project)).toBe(true);
    } finally {
      check.close?.();
    }
  });

  test("trust granted by another process is seen at once by the open check", async () => {
    trust(join(tmp, "другая")); // база и таблица уже есть: проверка держит соединение
    const check = makeTrustCheck(env);
    try {
      expect(check(project)).toBe(false);
      const script = join(import.meta.dir, "fixtures", "trust-folder.ts");
      const run = await runArgv([process.execPath, script, dbPath(env), project], {
        cwd: toAbsPath(tmp),
        timeoutMs: 60_000,
        env: scrubEnv(process.env),
      });
      expect(run).toMatchObject({ exitCode: 0, output: "" });
      expect(check(project)).toBe(true);
    } finally {
      check.close?.();
    }
  });

  test("a check does not wait for a writer: reads take no write lock", () => {
    trust(project);
    const check = makeTrustCheck(env);
    const writer = new Database(dbPath(env));
    try {
      expect(check(project)).toBe(true);
      writer.run("PRAGMA busy_timeout=0");
      writer.run("BEGIN IMMEDIATE"); // другой процесс пишет журнал или доверие
      const started = Date.now();
      expect(check(project)).toBe(true);
      expect(check(join(tmp, "нет"))).toBe(false);
      expect(Date.now() - started).toBeLessThan(2_000);
      writer.run("ROLLBACK");
    } finally {
      writer.close();
      check.close?.();
    }
  }, 60_000);

  test("a relative workdir is rejected, not resolved against the server's cwd", async () => {
    // Сервер общий для всех проектов: "." значило бы *его* cwd — смешение проектов.
    trust(project);
    const resp = await start().s.fetch("/sessions?workdir=.");
    expect(resp.status).toBe(400);
    expect(await resp.json()).toEqual({ error: "workdir_not_absolute", workdir: "." });
  });
});
