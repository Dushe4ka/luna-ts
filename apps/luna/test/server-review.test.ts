import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runArgv, toAbsPath } from "@luna/core";
import { IsolatedSession, userMessage } from "@luna/protocol";
import { configPath } from "../src/config/config.ts";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import { makeTrustCheck } from "../src/server/trust.ts";
import { cleanup, type Env, makeApp, makeEnv } from "./support/server.ts";

let tmp: string, env: Env, root: string, wd: string, app: LunaApp;
const review = {
  branch: "task",
  isolated: true,
  files: [],
  revision: "r",
  canPr: true,
  commits: 1,
  truncated: false,
};
const commit = { action: "commit", revision: "r", paths: ["file"], message: "commit" };
const pr = { action: "pr", revision: "r", title: "title", body: "" };
const req = async (path: string, body?: unknown, method = body ? "POST" : "GET") =>
  app.request(path, {
    method,
    headers: { authorization: "Bearer t", "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
const create = async () =>
  IsolatedSession.parse(await (await req("/sessions", { workdir: root, isolated: true })).json());
const add = () => req("/projects", { workdir: root, trust: true });
const remove = () => req(`/projects?workdir=${encodeURIComponent(root)}`, undefined, "DELETE");

beforeEach(async () => {
  ({ tmp, env } = makeEnv("review-"));
  root = join(realpathSync.native(tmp), "project");
  wd = join(realpathSync.native(tmp), "task");
  mkdirSync(root);
  mkdirSync(wd);
  app = makeApp(env, { trustCheck: makeTrustCheck(env) });
  await add();
  app.state.reviewGit = {
    async createTaskTree(projectRoot) {
      return { projectRoot, workdir: wd, branch: "task", base: "abc", baseBranch: "main" };
    },
    async readReview(path, _, tree) {
      expect(path).toBe(wd);
      expect(tree?.projectRoot).toBe(root);
      return review;
    },
    async performReview() {
      return review;
    },
  };
});
afterEach(async () => {
  await shutdown(app);
  cleanup(tmp);
});

test("worktree принадлежит проекту, доверие отзывается даже после перезапуска", async () => {
  const session = await create();
  expect(session).toMatchObject({ workdir: wd, projectRoot: root });
  const { id } = session;
  app.state.log.append(id, "user", { message: userMessage("задача") });
  app.state.runtimes.store.markFinished(id, wd, "done", null);
  const git = app.state.reviewGit;
  await shutdown(app);
  app = makeApp(env, { trustCheck: makeTrustCheck(env) });
  app.state.reviewGit = git;
  expect(app.state.status.snapshot()).toMatchObject([{ ...session, status: "done" }]);
  expect(await (await req("/sessions?all=1")).json()).toMatchObject({ sessions: [session] });
  expect(await (await req("/projects")).json()).toMatchObject({
    projects: [{ workdir: root, counts: { done: 1 } }],
  });
  const path = `/sessions/${id}/review`;
  expect(await (await req(path)).json()).toEqual(review);
  expect((await remove()).status).toBe(200);
  expect((await req(path)).status).toBe(403);
  expect(app.state.status.snapshot()).toEqual([]);
  await add();
  expect((await req(path)).status).toBe(200);
});

test("правила читаются из worktree, подмена каталога симлинком отзывает доступ", async () => {
  const { id } = await create();
  mkdirSync(join(wd, ".luna"));
  writeFileSync(
    join(wd, ".luna", "permissions.toml"),
    '[permissions]\ndeny = ["read_file:private.txt"]\n',
  );
  const state = `/sessions/${id}/state?workdir=${encodeURIComponent(wd)}`;
  expect((await req(state)).status).toBe(200);
  const runtime = await app.state.runtimes.get(id, wd);
  expect(
    (await runtime.bundle()).agent.policy.rules.match("read_file", { path: "private.txt" }),
  ).toBe("deny");
  const other = join(tmp, "other");
  mkdirSync(other);
  renameSync(wd, `${wd}-old`);
  symlinkSync(other, wd, "junction");
  expect((await req(state)).status).toBe(403);
  expect((await req(`/sessions/${id}/review`, commit)).status).toBe(403);
  expect((await req("/sessions", { isolated: true, workdir: root })).status).toBe(500);
});

test("offline запрещает PR до Git и не мешает локальному коммиту", async () => {
  const { id } = await create();
  const path = `/sessions/${id}/review`;
  let calls = 0;
  app.state.reviewGit.performReview = async () => {
    calls++;
    return review;
  };
  mkdirSync(dirname(configPath(env)), { recursive: true });
  writeFileSync(configPath(env), "[network]\noffline=true\n");
  expect(await (await req(path, pr)).json()).toEqual({ error: "offline_pr" });
  expect(calls).toBe(0);
  expect(await (await req(path)).json()).toMatchObject({ canPr: false });
  expect(await (await req(path, commit)).json()).toMatchObject({ canPr: false });
  expect(calls).toBe(1);
});

test("агент и запись Git взаимно исключаются для всех сессий папки", async () => {
  const { id } = await create();
  const path = `/sessions/${id}/review`;
  const runtime = await app.state.runtimes.get("other", wd);
  const gate = Promise.withResolvers<void>();
  const task = runtime.background.start("slow", () => gate.promise.then(() => "ok"), {
    session: runtime.session,
  });
  try {
    expect((await req(path, commit)).status).toBe(409);
    expect((await req(path)).status).toBe(200);
  } finally {
    gate.resolve();
    await runtime.background.wait(task);
  }
  const start = Promise.withResolvers<void>(),
    end = Promise.withResolvers<void>();
  app.state.reviewGit.performReview = async () => {
    start.resolve();
    await end.promise;
    throw new Error("review_changed");
  };
  const pending = req(path, commit);
  await start.promise;
  try {
    expect(await (await req(path, pr)).json()).toEqual({ error: "session_busy" });
    expect((await req("/sessions/other/background", { workdir: wd, content: "hi" })).status).toBe(
      409,
    );
    expect((await remove()).status).toBe(409);
    expect((await req(`/sessions/${id}`, undefined, "DELETE")).status).toBe(409);
  } finally {
    end.resolve();
  }
  expect(await (await pending).json()).toEqual({ error: "review_changed" });
  app.state.reviewGit.performReview = async () => review;
  expect((await req(path, pr)).status).toBe(200);
});

test("только явная изоляция, проверка входа и безопасные ошибки", async () => {
  const normal = await (await req("/sessions", { workdir: root })).json();
  expect(Object.keys(normal as object)).toEqual(["id"]);
  expect((await req("/sessions", { personal: true, isolated: true })).status).toBe(400);
  expect((await req("/sessions", { isolated: "true", workdir: root })).status).toBe(400);
  const { id } = await create();
  expect((await req(`/sessions/${id}/review`, { ...commit, paths: [] })).status).toBe(400);
  app.state.reviewGit.readReview = async () => {
    throw new Error("private detail");
  };
  expect(await (await req(`/sessions/${id}/review`)).json()).toEqual({ error: "git_failed" });
  app.state.reviewGit.createTaskTree = async () => {
    throw new Error("not_git");
  };
  expect(await (await req("/sessions", { workdir: root, isolated: true })).json()).toEqual({
    error: "not_git",
  });
});

test("изолированная задача видна до сообщения, обычная пустая скрыта", async () => {
  const events: unknown[] = [];
  const stop = app.state.status.subscribe((event) => events.push(event));
  await req("/sessions", { workdir: root });
  const session = await create();
  stop();
  const row = { ...session, title: "Новая задача", status: "idle" };
  expect(events).toMatchObject([{ event: "session_status", session: row }]);
  expect(app.state.status.snapshot()).toMatchObject([row]);
  await shutdown(app);
  app = makeApp(env, { trustCheck: makeTrustCheck(env) });
  expect(app.state.status.snapshot()).toMatchObject([row]);
  expect(await (await req("/sessions?all=1")).json()).toMatchObject({ sessions: [row] });
  const content = "Проверь проект";
  expect((await req(`/sessions/${session.id}/background`, { workdir: wd, content })).status).toBe(
    200,
  );
  await app.state.manager.wait(session.id);
  expect(app.state.status.row(session.id)?.title).toBe(content);
});

test("конфликт индекса возвращает staged_conflict и 409", async () => {
  const { id } = await create();
  app.state.reviewGit.performReview = async () => {
    throw new Error("staged_conflict");
  };
  const response = await req(`/sessions/${id}/review`, commit);
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ error: "staged_conflict" });
});

test("во время первого хода проект считает активную задачу и запрещает запись", async () => {
  const { id } = await create();
  const git = app.state.reviewGit;
  await shutdown(app);
  const gate = Promise.withResolvers<void>();
  app = makeApp(env, {
    trustCheck: makeTrustCheck(env),
    wrap: (inner) => ({
      name: "fake",
      async *stream(request) {
        await gate.promise;
        yield* inner.stream(request);
      },
    }),
  });
  app.state.reviewGit = git;
  try {
    expect(
      (await req(`/sessions/${id}/background`, { workdir: wd, content: "Старт" })).status,
    ).toBe(200);
    expect(await (await req("/projects")).json()).toMatchObject({
      projects: [{ workdir: root, counts: { running: 1 } }],
    });
    expect((await remove()).status).toBe(409);
    expect(await (await req(`/sessions/${id}/review`, commit)).json()).toEqual({
      error: "session_busy",
    });
  } finally {
    gate.resolve();
    await app.state.manager.wait(id);
  }
});

test("вторая сессия в worktree сохраняет проверку исходной ветки", async () => {
  const original = await create();
  const other = await req("/sessions", { workdir: wd });
  expect(other.status).toBe(200);
  const { id } = (await other.json()) as { id: string };
  app.state.reviewGit.performReview = async (_path, _env, _input, tree) => {
    if (tree?.branch === "task") throw new Error("unsafe_branch");
    return review;
  };
  const path = `/sessions/${id}/review`;
  expect((await req(path, commit)).status).toBe(409);
  expect(app.state.log.info(id)?.meta.taskTree).toEqual(
    app.state.log.info(original.id)?.meta.taskTree,
  );
  const old = app.state.log.create(toAbsPath(original.workdir));
  expect((await req(`/sessions/${old}/review`, commit)).status).toBe(409);
});

test("review views are validated and read-only; the stored base survives restart", async () => {
  const { id } = await create();
  const path = `/sessions/${id}/review`;
  const git = app.state.reviewGit;
  await shutdown(app);
  app = makeApp(env, { trustCheck: makeTrustCheck(env) });
  app.state.reviewGit = git;
  const seen: unknown[] = [];
  app.state.reviewGit.readReview = async (_path, _env, _tree, query, base) => {
    seen.push(query);
    expect(base).toEqual({ head: "abc", branch: "task", initialDirty: false });
    return review;
  };
  for (const params of [
    "view=unknown",
    "view=task&view=history",
    "view=task&offset=1",
    "view=commit&oid=HEAD",
    "view=history&offset=-1",
    "view=history&offset=1.5",
    "view=history&offset=1000001",
  ])
    expect((await req(`${path}?${params}`)).status).toBe(400);
  expect((await req(`${path}?view=task`, commit)).status).toBe(400);
  expect((await req(`${path}?view=task`)).status).toBe(200);
  expect((await req(`${path}?view=history&offset=30`)).status).toBe(200);
  const oid = "b".repeat(40);
  expect((await req(`${path}?view=commit&oid=${oid}`)).status).toBe(200);
  expect(seen).toEqual([
    { view: "task" },
    { view: "history", offset: 30 },
    { view: "commit", oid },
  ]);
  await remove();
  expect((await req(`${path}?view=history`)).status).toBe(403);
});

test("общая папка сохраняет точку отсчёта задачи после перезапуска", async () => {
  env.PATH = process.env.PATH;
  env.GIT_CONFIG_NOSYSTEM = "1";
  async function git(...args: string[]) {
    const result = await runArgv(
      ["git", "-c", "user.name=Test", "-c", "user.email=test@example.org", ...args],
      { env, cwd: toAbsPath(root), timeoutMs: 5000 },
    );
    if (result.exitCode !== 0) throw new Error(result.output);
    return result.output.trim();
  }
  await git("init", "-b", "main");
  await git("commit", "--allow-empty", "-m", "start");
  const base = await git("rev-parse", "HEAD");
  const { id } = (await (await req("/sessions", { workdir: root })).json()) as { id: string };
  writeFileSync(join(root, "saved"), "first");
  await git("add", "saved");
  await git("commit", "-m", "update");
  writeFileSync(join(root, "pending"), "second");
  await shutdown(app);
  app = makeApp(env, { trustCheck: makeTrustCheck(env) });
  const path = `/sessions/${id}/review`;
  expect(await (await req(path)).json()).toMatchObject({ files: [{ path: "pending" }] });
  expect(await (await req(`${path}?view=task`)).json()).toMatchObject({
    base,
    commits: 1,
    initialDirty: false,
    files: [{ path: "pending" }, { path: "saved" }],
  });
});
