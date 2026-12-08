import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeProvider, type ModelRequest, type Provider, toAbsPath } from "@luna/core";
import { loadConfig, setProjectAccess } from "../src/config/config.ts";
import { makeTrustCheck } from "../src/server/trust.ts";
import {
  cleanup,
  type Env,
  type MakeAppOptions,
  makeApp,
  makeEnv,
  type Served,
  seed,
  serve,
  settle,
  turn,
} from "./support/server.ts";

let tmp: string;
let env: Env;
let wd: string;
let served: Served | null = null;

beforeEach(() => {
  ({ tmp, env } = makeEnv("проекты-"));
  // сервер хранит реальный путь (на macOS /var → /private/var)
  mkdirSync(join(tmp, "мой проект"));
  wd = toAbsPath(join(tmp, "мой проект"));
});
afterEach(async () => {
  await served?.close();
  served = null;
  cleanup(tmp);
});

/** Приложение с настоящей проверкой доверия (по `luna_projects`), как у боевого сервера. */
const start = (opts: MakeAppOptions = {}) => {
  const app = makeApp(env, { ...opts, trustCheck: makeTrustCheck(env) });
  served = serve(app);
  return { app, s: served };
};

type Row = {
  workdir: string;
  name: string;
  kind: string;
  exists: boolean;
  counts: Record<string, number>;
};
const add = (s: Served, workdir: string, body: Record<string, unknown> = { trust: true }) =>
  s.fetch("/projects", { method: "POST", json: { workdir, ...body } });
const projects = async (s: Served) =>
  ((await (await s.fetch("/projects")).json()) as { projects: Row[] }).projects;

function gated(inner: FakeProvider, gate: Promise<void>, reached: () => void): Provider {
  return {
    name: "fake",
    async *stream(request: ModelRequest) {
      reached();
      await gate;
      yield* inner.stream(request);
    },
  };
}

describe("/projects", () => {
  test("добавить проект: появляется в списке и доверен", async () => {
    const { s } = start();
    const resp = await add(s, wd);
    expect(resp.status).toBe(200);
    expect(await resp.json()).toMatchObject({
      name: "мой проект",
      kind: "project",
      exists: true,
      counts: { running: 0, queued: 0, waiting: 0, done: 0, error: 0 },
    });
    const list = await projects(s);
    expect(list.map((p) => p.workdir)).toContain(wd);
    expect((await s.fetch(`/sessions?workdir=${encodeURIComponent(wd)}`)).status).toBe(200);
  });

  test("без trust: true — 400; не папка — 400 not_a_directory", async () => {
    const { s } = start();
    for (const body of [{}, { trust: false }, { trust: "yes" }]) {
      const resp = await add(s, wd, body);
      expect(resp.status).toBe(400);
      expect(await resp.json()).toMatchObject({ error: "bad_request" });
    }
    expect((await add(s, "relative/dir")).status).toBe(400);
    const file = join(tmp, "file.txt");
    writeFileSync(file, "x");
    const notDir = await add(s, file);
    expect(notDir.status).toBe(400);
    expect(await notDir.json()).toEqual({ error: "not_a_directory" });
    const missing = await add(s, join(tmp, "нет такой"));
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({ error: "not_a_directory" });
    expect(await projects(s)).toEqual([]);
  });

  test("счётчики по статусам задач", async () => {
    const { app, s } = start();
    await add(s, wd);
    seed(app.state.log, wd, "idle", "idle1");
    seed(app.state.log, wd, "done", "done1");
    await turn(app, "done1", wd, "привет");
    await settle(app);
    const [row] = await projects(s);
    expect(row?.counts).toEqual({ running: 0, queued: 0, waiting: 0, done: 1, error: 0 });
  });

  test("убрать: доверие снято, сессии остались в журнале", async () => {
    const { app, s } = start();
    await add(s, wd);
    const sid = seed(app.state.log, wd, "работа");
    const q = `workdir=${encodeURIComponent(wd)}`;
    const removed = await s.fetch(`/projects?${q}`, { method: "DELETE" });
    expect(removed.status).toBe(200);
    expect(await projects(s)).toEqual([]);
    const denied = await s.fetch(`/sessions?${q}`);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: "workdir_not_trusted" });
    expect(app.state.log.info(sid)).not.toBeNull();
    await add(s, wd);
    const again = (await (await s.fetch(`/sessions?${q}`)).json()) as {
      sessions: Array<{ id: string }>;
    };
    expect(again.sessions.map((x) => x.id)).toEqual([sid]);
  });

  test("убрать папку забывает её full из [access.projects]: повторное добавление — без full", async () => {
    const { s } = start();
    await add(s, wd);
    setProjectAccess(wd, "full", env);
    expect(loadConfig({ env, cwd: wd }).access).toBe("full");
    const q = `workdir=${encodeURIComponent(wd)}`;
    expect((await s.fetch(`/projects?${q}`, { method: "DELETE" })).status).toBe(200);
    await add(s, wd);
    expect(loadConfig({ env, cwd: wd }).access).toBe("ask");
  });

  test("убрать папку с идущей задачей — 409", async () => {
    const gate = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    const { s } = start({
      default: [FakeProvider.text("done")],
      wrap: (provider) => gated(provider, gate.promise, () => reached.resolve()),
    });
    await add(s, wd);
    const bg = await s.fetch("/sessions/t1/background", {
      method: "POST",
      json: { workdir: wd, content: "wait" },
    });
    expect(bg.status).toBe(200);
    await reached.promise;
    try {
      const resp = await s.fetch(`/projects?workdir=${encodeURIComponent(wd)}`, {
        method: "DELETE",
      });
      expect(resp.status).toBe(409);
      expect(await resp.json()).toEqual({ error: "session_busy" });
      expect((await projects(s)).map((p) => p.workdir)).toEqual([wd]);
    } finally {
      gate.resolve();
    }
  });

  test("исчезнувшая папка: exists=false, но в списке", async () => {
    const { s } = start();
    await add(s, wd);
    rmSync(wd, { recursive: true });
    const [row] = await projects(s);
    expect(row).toMatchObject({ name: "мой проект", exists: false });
  });

  test("порядок: новые первыми; публикуется projects_changed", async () => {
    const { app, s } = start();
    const other = join(tmp, "второй");
    mkdirSync(other);
    const events: string[] = [];
    app.state.status.subscribe((e) => events.push(e.event));
    await add(s, wd);
    await Bun.sleep(5);
    await add(s, other);
    expect((await projects(s)).map((p) => p.name)).toEqual(["второй", "мой проект"]);
    await s.fetch(`/projects?workdir=${encodeURIComponent(other)}`, { method: "DELETE" });
    expect(events).toEqual(["projects_changed", "projects_changed", "projects_changed"]);
  });

  test("DELETE без workdir — 400; неизвестная папка — 404", async () => {
    const { s } = start();
    expect((await s.fetch("/projects", { method: "DELETE" })).status).toBe(400);
    const resp = await s.fetch(`/projects?workdir=${encodeURIComponent(wd)}`, {
      method: "DELETE",
    });
    expect(resp.status).toBe(404);
  });
});
