import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ProjectIndex, toAbsPath } from "@luna/core";
import { makeTrustCheck, type TrustCheck } from "../src/server/trust.ts";
import { dbPath } from "../src/store.ts";
import { cleanup, type Env, makeApp, makeEnv, type Served, serve } from "./support/server.ts";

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

// Маршруты хода, истории, фона, `/state`, `/command` и `/commands` — задачи 5 и 4b.
const ROUTES = [
  ["GET", "/sessions", "params"],
  ["POST", "/sessions", "json"],
  ["POST", "/credentials", "json"],
] as const;

describe("server trust", () => {
  for (const [method, path, where] of ROUTES) {
    test(`untrusted workdir is rejected: ${method} ${path}`, async () => {
      const { app, s } = start();
      const body = { workdir: project, content: "hi", provider: "anthropic", key: "sk-x" };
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
    expect(check(project)).toBe(false);
    trust(project);
    expect(check(project)).toBe(true);
  });

  test("a relative workdir is rejected, not resolved against the server's cwd", async () => {
    // Сервер общий для всех проектов: "." значило бы *его* cwd — смешение проектов.
    trust(project);
    const resp = await start().s.fetch("/sessions?workdir=.");
    expect(resp.status).toBe(400);
    expect(await resp.json()).toEqual({ error: "workdir_not_absolute", workdir: "." });
  });
});
