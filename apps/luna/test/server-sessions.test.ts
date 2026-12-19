import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeProvider, Session, toAbsPath, UndoJournal } from "@luna/core";
import { relativeTime, sessionGroup } from "../src/server/sessions.ts";
import { dbPath } from "../src/store.ts";
import {
  cleanup,
  type Env,
  type MakeAppOptions,
  makeApp,
  makeEnv,
  type Served,
  seed,
  serve,
  turn,
} from "./support/server.ts";

let tmp: string;
let env: Env;
let wd: string;
let served: Served | null = null;

beforeEach(() => {
  ({ tmp, env } = makeEnv("сессии-"));
  wd = join(tmp, "проект");
  mkdirSync(wd);
});
afterEach(async () => {
  await served?.close();
  served = null;
  cleanup(tmp);
});

const start = (opts: MakeAppOptions = {}) => {
  const app = makeApp(env, opts);
  served = serve(app);
  return { app, s: served };
};

/** Сдвинуть `updated` сессии (Python `_age`). */
const age = (sessionId: string, updated: number) => {
  const db = new Database(dbPath(env));
  try {
    db.query("UPDATE sessions SET updated = ? WHERE id = ?").run(updated, sessionId);
  } finally {
    db.close();
  }
};

test("Папка просмотра доступна для пустой задачи только в доверенном проекте", async () => {
  const root = toAbsPath(wd);
  env.LUNA_PERSONAL_DIR = join(tmp, "personal");
  mkdirSync(env.LUNA_PERSONAL_DIR);
  let trusted = true;
  const { app, s } = start({ trustCheck: () => trusted });
  const log = app.state.log;
  const id = log.create(root);
  const child = log.create(root, { parentId: id, meta: { kind: "subagent" } });
  const personal = log.create(toAbsPath(env.LUNA_PERSONAL_DIR));
  const get = (key: string) => s.fetch(`/sessions/${key}/preview-root`);
  expect(await (await get(id)).json()).toEqual({ workdir: root });
  for (const key of [personal, child, "unknown"]) expect((await get(key)).status).toBe(404);
  trusted = false;
  expect((await get(id)).status).toBe(403);
});

const list = async (s: Served, dir = wd) => {
  const resp = await s.fetch(`/sessions?workdir=${encodeURIComponent(dir)}`);
  return ((await resp.json()) as { sessions: Record<string, unknown>[] }).sessions;
};

/** Локальное время в секундах (Python `datetime(...).timestamp()`). */
const ts = (y: number, mo: number, d: number, h = 0, mi = 0) =>
  new Date(y, mo - 1, d, h, mi).getTime() / 1000;
const NOW = ts(2026, 9, 28, 12, 0);

describe("session list labels", () => {
  const CASES: Array<[number, string, string]> = [
    [NOW - 30, "today", "сейчас"],
    [NOW - 11 * 60, "today", "11м"],
    [NOW - 3 * 3600, "today", "3ч"],
    [ts(2026, 9, 27, 23, 59), "yesterday", "23:59"],
    [ts(2026, 9, 22, 10, 0), "week", "вт"],
    [ts(2026, 9, 21, 10, 0), "older", "21 сен"],
    [ts(2026, 9, 20, 10, 0), "older", "20 сен"],
    [ts(2025, 12, 31, 10, 0), "older", "31 дек"],
  ];
  for (const [updated, group, label] of CASES) {
    test(`group and label: ${group} ${label}`, () => {
      expect(sessionGroup(updated, NOW)).toBe(group as never);
      expect(relativeTime(updated, NOW)).toBe(label);
    });
  }

  test("calendar day boundary, not 24 hours", () => {
    expect(sessionGroup(ts(2026, 9, 27, 23, 59), ts(2026, 9, 28, 0, 1))).toBe("yesterday");
  });

  test("a future timestamp is treated as now", () => {
    expect(sessionGroup(NOW + 600, NOW)).toBe("today");
    expect(relativeTime(NOW + 600, NOW)).toBe("сейчас");
  });
});

describe("/sessions", () => {
  test("create returns an id", async () => {
    const { app, s } = start();
    const resp = await s.fetch("/sessions", { method: "POST", json: { workdir: wd } });
    expect(resp.status).toBe(200);
    const data = (await resp.json()) as { id: string };
    expect(Object.keys(data)).toEqual(["id"]);
    expect(data.id).toBeTruthy();
    expect(app.state.log.info(data.id)?.workdir).toBe(toAbsPath(realpathSync(wd)));
  });

  test("create may pin the provider, the model and yolo of the new session", async () => {
    const { app, s } = start();
    const resp = await s.fetch("/sessions", {
      method: "POST",
      json: { workdir: wd, provider: "anthropic", model: "m7", yolo: true },
    });
    expect(resp.status).toBe(200);
    const { id } = (await resp.json()) as { id: string };
    const runtime = await app.state.runtimes.get(id, wd);
    expect(runtime.state.provider).toBe("anthropic");
    expect(runtime.state.model).toBe("m7");
    const config = runtime.config();
    expect([config.provider, config.model, config.yolo]).toEqual(["anthropic", "m7", true]);
  });

  test("yolo is the auto level, kept in the session state: a dropped runtime keeps it", async () => {
    const { app, s } = start();
    const resp = await s.fetch("/sessions", { method: "POST", json: { workdir: wd, yolo: true } });
    const { id } = (await resp.json()) as { id: string };
    expect((await app.state.runtimes.get(id, wd)).access()).toBe("auto");
    await app.state.runtimes.drop(id);
    const again = await app.state.runtimes.get(id, wd);
    expect(again.state.access).toBe("auto");
    expect(again.access()).toBe("auto");
  });

  test("without options the session follows the config and is not yolo", async () => {
    const { app, s } = start();
    const resp = await s.fetch("/sessions", { method: "POST", json: { workdir: wd } });
    const { id } = (await resp.json()) as { id: string };
    const runtime = await app.state.runtimes.get(id, wd);
    expect([runtime.state.provider, runtime.state.model]).toEqual([null, null]);
    expect(runtime.config().yolo).toBe(false);
    expect(runtime.state.access).toBeNull();
  });

  for (const bad of [
    { provider: 1 },
    { model: ["m"] },
    { yolo: "yes" },
    { provider: "" },
    { access: "всё" },
    { access: "auto", confirm_full: "yes" },
  ]) {
    test(`create with ${JSON.stringify(bad)} is a 400`, async () => {
      const { app, s } = start();
      const resp = await s.fetch("/sessions", { method: "POST", json: { workdir: wd, ...bad } });
      expect(resp.status).toBe(400);
      expect(await resp.json()).toEqual({ error: "bad_request" });
      expect(app.state.log.list().length).toBe(0);
    });
  }

  test("a body that is not a JSON object is a 400", async () => {
    const { s } = start();
    const resp = await s.fetch("/sessions", { method: "POST", body: "[1]" });
    expect(resp.status).toBe(400);
    expect(await resp.json()).toEqual({ error: "bad_request" });
  });

  test("list is newest first", async () => {
    const { app, s } = start();
    seed(app.state.log, wd, "first session", "t1");
    seed(app.state.log, wd, "second session", "t2");
    age("t1", Date.now() / 1000 - 60);
    const rows = await list(s);
    expect(rows.map((r) => r.id)).toEqual(["t2", "t1"]);
    expect(rows[0]?.title).toBe("second session");
    expect(rows[0]?.relative_time).toBe("сейчас");
    expect(rows[1]?.relative_time).toBe("1м");
    expect(rows[0]?.running).toBe(false);
    expect(rows[0]?.background).toBe(false);
  });

  test("list includes the group", async () => {
    const { app, s } = start();
    seed(app.state.log, wd, "first session");
    expect((await list(s))[0]?.group).toBe("today");
  });

  test("list returns more than twenty", async () => {
    const { app, s } = start();
    for (let i = 0; i < 25; i++) seed(app.state.log, wd, `session ${i}`);
    expect(await list(s)).toHaveLength(25);
  });

  test("other projects' sessions are not listed", async () => {
    const { app, s } = start();
    mkdirSync(join(tmp, "a"));
    mkdirSync(join(tmp, "b"));
    seed(app.state.log, join(tmp, "a"), "mine");
    seed(app.state.log, join(tmp, "b"), "theirs");
    expect((await list(s, join(tmp, "a"))).map((r) => r.title)).toEqual(["mine"]);
  });

  test("a running session cannot be deleted", async () => {
    writeFileSync(join(wd, "a.py"), "x\n");
    const { app, s } = start({
      default: [FakeProvider.call("delete", { file_path: "a.py" }, "d1")],
    });
    const events = await turn(app, "t1", wd, "delete it");
    expect(events.at(-1)?.event).toBe("approval_needed");
    const rows = await list(s);
    expect(rows[0]?.running).toBe(true);
    expect(rows[0]?.background).toBe(true); // никто не следит
    const resp = await s.fetch("/sessions/t1", { method: "DELETE" });
    expect(resp.status).toBe(409);
    expect(await resp.json()).toEqual({ error: "session_busy" });
    expect(existsSync(join(wd, "a.py"))).toBe(true);
  });

  test("a fork is listed", async () => {
    const { app, s } = start();
    const parent = seed(app.state.log, wd, "work", "t1");
    const fork = Session.open(app.state.log, parent).fork();
    expect(new Set((await list(s)).map((r) => r.id))).toEqual(new Set([parent, fork.id]));
  });

  test("delete takes subagent children and keeps forks", async () => {
    const { app, s } = start();
    const log = app.state.log;
    const parent = seed(log, wd, "work", "t1");
    const root = toAbsPath(realpathSync(wd));
    const sub = log.create(root, { parentId: parent, meta: { kind: "subagent" } });
    const fork = log.create(root, { parentId: parent, meta: { kind: "fork" } });
    const resp = await s.fetch(`/sessions/${parent}`, { method: "DELETE" });
    expect(await resp.json()).toEqual({ deleted: true });
    expect(log.info(sub)).toBeNull();
    expect(log.info(fork)?.parentId).toBeNull();
  });

  test("delete is refused while a child run is live", async () => {
    writeFileSync(join(wd, "a.py"), "x\n");
    const { app, s } = start({
      default: [FakeProvider.call("delete", { file_path: "a.py" }, "d1")],
    });
    const log = app.state.log;
    const parent = seed(log, wd, "work", "p1");
    log.create(toAbsPath(realpathSync(wd)), {
      id: "c1",
      parentId: parent,
      meta: { kind: "subagent" },
    });
    const events = await turn(app, "c1", wd, "delete it");
    expect(events.at(-1)?.event).toBe("approval_needed");
    const resp = await s.fetch(`/sessions/${parent}`, { method: "DELETE" });
    expect(resp.status).toBe(409);
    expect(await resp.json()).toEqual({ error: "session_busy" });
    expect(log.info(parent)).not.toBeNull();
    expect(log.info("c1")).not.toBeNull();
  });

  test("an unknown session deletes as false", async () => {
    const { s } = start();
    const resp = await s.fetch("/sessions/nope", { method: "DELETE" });
    expect(await resp.json()).toEqual({ deleted: false });
  });
  test("a session whose runtime is still loading cannot be deleted", async () => {
    const gate = Promise.withResolvers<void>();
    const real = UndoJournal.open.bind(UndoJournal);
    const open = spyOn(UndoJournal, "open").mockImplementation(async (...args) => {
      await gate.promise;
      return real(...args);
    });
    try {
      const { app, s } = start();
      const pending = app.state.runtimes.get("t1", wd);
      const resp = await s.fetch("/sessions/t1", { method: "DELETE" });
      expect(resp.status).toBe(409);
      expect(await resp.json()).toEqual({ error: "session_busy" });
      gate.resolve();
      expect((await pending).id).toBe("t1");
      expect(app.state.log.info("t1")).not.toBeNull();
    } finally {
      open.mockRestore();
    }
  });
});
