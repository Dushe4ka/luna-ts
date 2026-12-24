import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LunaClient } from "@luna/client";
import { toAbsPath } from "@luna/core";
import { type SessionStatusRow, type StreamEvent, userMessage } from "@luna/protocol";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import { dbPath } from "../src/store.ts";
import { cleanup, makeApp, makeEnv, readSse, seed, turn } from "./support/server.ts";

const month = 30 * 86_400_000;
let app: LunaApp;
let tmp: string;
let trusted: boolean;

beforeEach(() => {
  const fixture = makeEnv("branch-trash-");
  tmp = toAbsPath(fixture.tmp);
  trusted = true;
  app = makeApp(fixture.env, { trustCheck: (wd) => trusted && wd === tmp });
  seed(app.state.log, tmp, "Чат", "root");
});

afterEach(async () => {
  await shutdown(app);
  cleanup(tmp);
});

function request(path: string, method = "GET", body?: unknown) {
  return app.request(path, {
    method,
    headers: { authorization: "Bearer t", "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const trash = (id: string, restore = false) =>
  request(`/sessions/${id}/branch-trash`, "POST", { restore });
const rename = (id: string, title: string) => request(`/sessions/${id}`, "PATCH", { title });
const remove = (id: string) => request(`/sessions/${id}`, "DELETE");

async function list(query = "all=1") {
  const result = await request(`/sessions?${query}`);
  expect(result.status).toBe(200);
  return ((await result.json()) as { sessions: SessionStatusRow[] }).sessions;
}

function fork(id: string, parentId: string, thread: Record<string, unknown>) {
  const { log } = app.state;
  log.create(toAbsPath(tmp), {
    id,
    parentId,
    title: id,
    meta: { kind: "fork", thread: { rootId: "root", ...thread }, marker: id },
  });
  log.append(id, "user", { text: id });
}

function versions() {
  fork("edit", "root", { chatId: "root", editParentId: "root", editTurnId: "t1" });
}

const branch = { chatId: "branch", parentId: "edit", forkTurnId: "t2" };
const edited = { ...branch, editParentId: "branch", editTurnId: "t3", editIndex: 2 };

function branches() {
  versions();
  fork("branch", "edit", branch);
  fork("next", "branch", edited);
  fork("nested", "next", { chatId: "nested", parentId: "next", forkTurnId: "t4" });
}

test("имя и корзина меняются у всех версий одной ветки в /stream и allSessions", async () => {
  branches();
  const { log, status } = app.state;
  const [snapshot] = await readSse(await request("/stream"), () => true);
  for (const rows of [snapshot?.sessions, await list()]) {
    expect(rows).toContainEqual(
      expect.objectContaining({
        id: "next",
        thread: { rootId: "root", ...edited },
      }),
    );
  }
  const events: StreamEvent[] = [];
  status.subscribe((event) => events.push(event));
  expect(await (await rename("next", "  Новое имя ")).json()).toEqual({ ok: true });
  expect(log.info("branch")?.title).toBe("Новое имя");
  expect(log.info("next")?.title).toBe("Новое имя");
  expect(log.info("nested")?.title).toBe("nested");
  expect(events).toHaveLength(2);
  const before = Date.now();
  expect(await (await trash("branch")).json()).toEqual({ ok: true });
  const deletedAt = status.row("next")?.thread?.deletedAt;
  if (deletedAt === undefined) throw new Error("Нет отметки удаления");
  expect(deletedAt).toBeGreaterThanOrEqual(before);
  expect(deletedAt).toBeLessThanOrEqual(Date.now());
  expect(events).toHaveLength(4);
  for (const [id, thread] of [
    ["branch", branch],
    ["next", edited],
  ] as const) {
    const row = { id, title: "Новое имя", thread: { rootId: "root", ...thread, deletedAt } };
    expect(await list()).toContainEqual(expect.objectContaining(row));
    expect(events).toContainEqual({
      event: "session_status",
      session: expect.objectContaining(row),
    });
    expect(log.info(id)?.meta.marker).toBe(id);
  }
  expect((await list(`workdir=${encodeURIComponent(tmp)}`)).map((row) => row.id).sort()).toEqual([
    "edit",
    "nested",
    "root",
  ]);
  expect((await trash("next")).status).toBe(200);
  expect(log.info("branch")?.meta.thread).toEqual({ ...branch, rootId: "root", deletedAt });
  expect((await rename("next", "скрыто")).status).toBe(404);
  for (const path of ["messages", "events", "materials", "canvases", "preview-root"]) {
    expect(
      (await request(`/sessions/next/${path}?workdir=${encodeURIComponent(tmp)}`)).status,
    ).toBe(404);
  }
  expect(
    (await request("/sessions/branch/messages", "POST", { workdir: tmp, content: "!" })).status,
  ).toBe(404);
  expect(await (await trash("next", true)).json()).toEqual({ ok: true });
  expect(log.info("branch")?.meta.thread).toEqual({ ...branch, rootId: "root" });
  expect(log.info("next")?.meta.thread).toEqual({ ...edited, rootId: "root" });
  expect(log.records("next")).toHaveLength(1);
  expect(events).toHaveLength(6);
});

test("исходный чат без thread и правка образуют одну группу, ветки защищены", async () => {
  branches();
  expect((await rename("root", "Заголовок")).status).toBe(200);
  expect(app.state.log.info("edit")?.title).toBe("Заголовок");
  expect(app.state.log.info("branch")?.title).toBe("branch");
  for (const id of ["root", "edit"]) expect((await trash(id)).status).toBe(400);
  expect((await remove("next")).status).toBe(409);
  expect((await trash("nested")).status).toBe(200);
  expect(await (await remove("root")).json()).toEqual({ deleted: true });
  for (const id of ["root", "edit"]) expect(app.state.log.info(id)).toBeNull();
  expect((await list()).map((row) => row.id).sort()).toEqual(["branch", "nested", "next"]);
  expect(app.state.status.row("nested")?.thread?.deletedAt).toBeNumber();
  expect((await trash("nested", true)).status).toBe(200);
  expect(app.state.log.records("branch")).toHaveLength(1);
});

test("DELETE по любой версии удаляет историю группы, включая дочерние запуски, но сохраняет /fork", async () => {
  versions();
  const { log, status } = app.state;
  const child = log.create(toAbsPath(tmp), { parentId: "edit", meta: { kind: "subagent" } });
  const oldFork = log.fork("edit", null);
  const store = app.state.runtimes.store;
  for (const id of ["edit", child, oldFork]) store.markFinished(id, tmp, "done", null);
  await turn(app, "root", tmp, "секрет");
  await Promise.all(app.state.finishing);
  expect(app.state.manager.events("root").length).toBeGreaterThan(0);
  const events: StreamEvent[] = [];
  status.subscribe((event) => events.push(event));
  expect(await (await remove("edit")).json()).toEqual({ deleted: true });
  expect(store.statuses().has(oldFork)).toBe(true);
  for (const id of ["root", "edit", child]) {
    expect(store.statuses().has(id)).toBe(false);
    expect(log.info(id)).toBeNull();
    expect(log.records(id)).toEqual([]);
    expect(app.state.runtimes.peek(id)).toBeNull();
  }
  expect(events).toHaveLength(2);
  for (const id of ["root", "edit"])
    expect(events).toContainEqual({ event: "session_removed", id });
  expect(log.info(oldFork)?.parentId).toBeNull();
  expect((await request("/sessions/root/events")).status).toBe(404);
  expect((await request(`/sessions/root/messages?workdir=${encodeURIComponent(tmp)}`)).status).toBe(
    404,
  );
  expect(await (await remove("missing")).json()).toEqual({ deleted: false });
  log.create(toAbsPath(tmp), { id: "root" });
  expect((await request("/sessions/root/events")).status).toBe(404);
});

test("доверие, занятые версии и запуски проверяются до любых изменений", async () => {
  branches();
  const { log, runtimes } = app.state;
  expect((await trash("missing")).status).toBe(404);
  expect((await request("/sessions/branch/branch-trash", "POST", { restore: 1 })).status).toBe(400);
  trusted = false;
  expect((await trash("next")).status).toBe(403);
  expect((await rename("branch", "нет")).status).toBe(403);
  expect(await list()).toEqual([]);
  trusted = true;
  const child = log.create(toAbsPath(tmp), { parentId: "branch", meta: { kind: "subagent" } });
  runtimes.finishing.add(child);
  expect((await trash("next")).status).toBe(409);
  runtimes.finishing.delete(child);
  runtimes.deleting.add("next");
  expect((await trash("branch")).status).toBe(409);
  expect((await rename("branch", "нет")).status).toBe(409);
  runtimes.deleting.delete("next");
  expect(log.info("branch")?.meta.thread).toEqual({ rootId: "root", ...branch });
  expect(log.info("branch")?.title).toBe("branch");
  expect((await trash("nested")).status).toBe(200);
  expect((await trash("branch")).status).toBe(200);
  expect((await trash("nested", true)).status).toBe(200);
  expect((await request("/sessions/next/events")).status).toBe(404);
});

test("ровно через 30 суток восстановление закрыто, при очистке вложенная ветка остаётся", async () => {
  branches();
  const { log, runtimes } = app.state;
  const age = (ms: number) => {
    const deletedAt = Date.now() - ms;
    for (const [id, thread] of [
      ["branch", branch],
      ["next", edited],
    ] as const) {
      log.setMeta(id, { thread: { rootId: "root", ...thread, deletedAt } });
    }
  };
  age(month - 60_000);
  expect((await trash("branch", true)).status).toBe(200);
  age(month);
  runtimes.finishing.add("next");
  expect((await list()).map((row) => row.id).sort()).toEqual(["edit", "nested", "root"]);
  expect(log.info("branch")).not.toBeNull();
  runtimes.finishing.delete("next");
  expect((await trash("next", true)).status).toBe(410);
  await list();
  expect(log.info("branch")).toBeNull();
  expect(log.info("next")).toBeNull();
  expect(log.info("nested")?.parentId).toBeNull();
  expect(log.info("nested")?.meta.thread).toMatchObject({ parentId: "next" });
});

test("клиент создаёт ветку и правку первого хода, имя и корзина переживают перезапуск", async () => {
  const { log, env } = app.state;
  const id = log.create(toAbsPath(tmp));
  log.append(id, "turn_started", { turn_id: "first" });
  log.append(id, "user", { message: userMessage("Первый вопрос") });
  log.append(id, "turn_done", { turn_id: "first" });
  const client = new LunaClient({
    baseUrl: "http://local.test",
    token: "t",
    fetch: async (url, init) => app.request(url, init),
  });
  try {
    const child = await client.forkConversation(id, tmp, "first", "branch");
    await client.renameSession(child.id, "Ветка");
    const edit = await client.forkConversation(child.id, tmp, "first", "edit");
    expect(edit.thread).toMatchObject({
      chatId: child.id,
      rootId: id,
      parentId: id,
      editParentId: child.id,
      editIndex: 0,
    });
    expect(edit.thread.editPending).toBe(true);
    expect(app.state.status.row(edit.id)).toBeNull();
    const events: StreamEvent[] = [];
    app.state.status.subscribe((event) => events.push(event));
    const response = await request(`/sessions/${edit.id}/messages`, "POST", {
      workdir: tmp,
      content: "Исправленный вопрос",
    });
    expect(response.status).toBe(200);
    await readSse(response);
    await Promise.all(app.state.finishing);
    expect(app.state.status.row(edit.id)?.title).toBe("Ветка");
    const published = events.flatMap((event) =>
      event.event === "session_status" ? [event.session] : [],
    );
    expect(published.length).toBeGreaterThan(0);
    for (const row of published) {
      expect(row.thread?.editPending).toBeUndefined();
      expect(row.thread?.editIndex).toBe(0);
    }
    await client.trashBranch(edit.id, false);
    expect(app.state.runtimes.peek(child.id)).toBeNull();
    await shutdown(app);
    app = makeApp(env);
    const rows = (await client.listAllSessions()).filter((row) => row.thread?.chatId === child.id);
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row.thread?.deletedAt).toBeNumber();
    await client.trashBranch(child.id, true);
    for (const version of [child.id, edit.id]) {
      const row = app.state.status.row(version);
      expect(row?.title).toBe("Ветка");
      expect(row?.thread?.deletedAt).toBeUndefined();
    }
  } finally {
    await client.close();
  }
});

test("запрос до чтения тела защищает группу от удаления", async () => {
  branches();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const response = app.request("/sessions/next/messages", {
    headers: { authorization: "Bearer t" },
    method: "POST",
    body: new ReadableStream(
      {
        async pull(controller) {
          started.resolve();
          await release.promise;
          controller.close();
        },
      },
      { highWaterMark: 0 },
    ),
  });
  await started.promise;
  try {
    expect((await trash("branch")).status).toBe(409);
  } finally {
    release.resolve();
    await response;
  }
  expect((await trash("branch")).status).toBe(200);
});

test("правка с копией истории невидима до принятия вопроса, включая запуск и откат", async () => {
  branches();
  const { log, manager, status } = app.state;
  const thread = { rootId: "root", ...edited, editPending: true };
  log.setMeta("next", { thread });
  const events: StreamEvent[] = [];
  status.subscribe((event) => events.push(event));
  const folder = `workdir=${encodeURIComponent(tmp)}`;
  const hidden = async () => {
    status.refresh("next", true);
    expect(status.row("next")).toBeNull();
    for (const rows of [status.snapshot(), await list(), await list(folder)])
      expect(rows.map((row) => row.id)).not.toContain("next");
    expect(
      events.some((event) => event.event === "session_status" && event.session.id === "next"),
    ).toBe(false);
  };
  await hidden();
  await trash("branch");
  await hidden();
  await trash("branch", true);
  expect(log.info("next")?.meta.thread).toEqual(thread);
  const runtime = await app.state.runtimes.get("next", tmp);
  const release = Promise.withResolvers<void>();
  manager.start(
    {
      async *run() {
        await release.promise;
        yield { event: "cancelled", turn_id: "unaccepted" };
      },
    },
    runtime.session,
    "отмена",
  );
  try {
    await hidden();
    expect((await trash("branch")).status).toBe(409);
  } finally {
    release.resolve();
    await manager.wait("next");
    await Promise.all(app.state.finishing);
  }
  expect(() =>
    log.transaction(() => {
      log.append("next", "user", { message: userMessage("откат") });
      throw new Error("откат");
    }),
  ).toThrow("откат");
  await hidden();
  log.append("next", "user", { message: userMessage("принято") });
  await Promise.resolve();
  expect(events).toContainEqual({
    event: "session_status",
    session: expect.objectContaining({ id: "next", thread: { rootId: "root", ...edited } }),
  });
  expect(status.row("next")?.thread).toEqual({ rootId: "root", ...edited });
  expect((await list(folder)).map((row) => row.id)).toContain("next");
});

test("DELETE с files=delete сохраняет общую папку, копии вложений и индексы, включая корзину", async () => {
  const { log, materials, runtimes, env } = app.state;
  env.LUNA_PERSONAL_DIR = tmp;
  const folder = join(tmp, "Общее");
  mkdirSync(folder);
  const file = join(folder, "план.txt");
  writeFileSync(file, "План");
  runtimes.store.setMaterials("root", tmp, folder);
  const input = await materials.upload(
    "root",
    { requestId: crypto.randomUUID(), displayName: "итог.txt", mediaType: "text/plain" },
    (async function* () {
      yield Buffer.from("Итог");
    })(),
  );
  const index = [{ locator: "text", text: "Итог" }];
  materials.finishExtraction("root", input.id, index);
  materials.reserveSubmission("root", "key", "fingerprint", [input.id]);
  materials.acceptSubmission("root", "key", "turn");
  log.append("root", "user", {
    message: userMessage("Файл"),
    materials: [materials.get("root", input.id)],
  });
  const children = ["live", "trash"].map(() => {
    const id = log.fork("root", null);
    log.setMeta(id, {
      thread: { rootId: "root", chatId: id, parentId: "root", forkTurnId: "turn" },
    });
    return id;
  });
  const archived = children[1] as string;
  expect((await trash(archived)).status).toBe(200);
  expect(await (await remove("root?files=delete")).json()).toEqual({
    deleted: true,
    files_deleted: false,
  });
  expect(readFileSync(file, "utf8")).toBe("План");
  expect(materials.get("root", input.id)).toBeNull();
  expect((await trash(archived, true)).status).toBe(200);
  for (const id of children) {
    expect(log.info(id)?.parentId).toBeNull();
    expect(materials.isAcceptedInput(id, input.id)).toBe(true);
    expect(Buffer.from(await materials.readBytes(id, input.id)).toString()).toBe("Итог");
    expect(await materials.readIndex(id, input.id)).toEqual(index);
  }
});

test("ветка изолированной задачи остаётся привязана к доверию исходного проекта", async () => {
  const { log, status } = app.state;
  const workdir = join(tmp, "рабочая копия");
  mkdirSync(workdir);
  const root = seed(log, workdir, "Задача");
  log.setMeta(root, {
    taskTree: { workdir, projectRoot: tmp, branch: "task", base: "base", baseBranch: "main" },
  });
  const child = log.fork(root, null);
  log.setMeta(child, {
    thread: { rootId: root, chatId: child, parentId: root, forkTurnId: "turn" },
    slotProjectRoot: tmp,
  });
  const events: StreamEvent[] = [];
  status.snapshot();
  status.subscribe((event) => events.push(event));
  expect((await remove(root)).status).toBe(200);
  expect(status.row(child)?.projectRoot).toBe(tmp);
  expect(events).toContainEqual({
    event: "session_status",
    session: expect.objectContaining({ id: child, projectRoot: tmp }),
  });
  trusted = false;
  expect(status.row(child)).toBeNull();
  expect((await trash(child)).status).toBe(403);
});

test("Личное сохраняет папку другого чата и по явному запросу убирает только собственную", async () => {
  const { env, log, runtimes } = app.state;
  env.LUNA_PERSONAL_DIR = tmp;
  for (const shared of [true, false]) {
    const id = seed(log, tmp, "Чат");
    const folder = join(tmp, id);
    mkdirSync(folder);
    runtimes.store.setMaterials(id, tmp, folder);
    if (shared) runtimes.store.setMaterials("root", tmp, folder);
    expect(await (await remove(`${id}?files=delete`)).json()).toEqual({
      deleted: true,
      files_deleted: !shared,
    });
  }
});

test("через сутки очищается только незавершённая правка, включая копию истории", async () => {
  branches();
  const { log, runtimes, status, env } = app.state;
  for (const id of ["old", "recent", "accepted", "busy"]) {
    fork(id, "branch", edited);
    log.setMeta(id, { thread: { rootId: "root", ...edited, editPending: true } });
  }
  log.append("accepted", "user", { message: userMessage("сохранено") });
  await Promise.resolve();
  const db = new Database(dbPath(env));
  try {
    const now = Date.now() / 1000;
    db.query("UPDATE sessions SET created = ?1, updated = ?1").run(now - 86_401);
    db.query("UPDATE sessions SET updated = ? WHERE id = 'recent'").run(now - 86_340);
  } finally {
    db.close();
  }
  const before = log.list(undefined, -1).filter((item) => item.id !== "old");
  const events: StreamEvent[] = [];
  status.subscribe((event) => events.push(event));
  runtimes.finishing.add("busy");
  trusted = false;
  await list();
  expect(log.info("old")).not.toBeNull();
  trusted = true;
  await list();
  expect(log.info("old")).toBeNull();
  expect(log.records("old")).toEqual([]);
  expect(log.list(undefined, -1)).toEqual(before);
  expect(events).toEqual([]);
  runtimes.finishing.delete("busy");
  await readSse(await request("/stream"), () => true);
  expect(log.info("busy")).toBeNull();
  expect(log.info("recent")).not.toBeNull();
  expect(status.row("accepted")?.thread?.editIndex).toBe(2);
  expect(log.info("branch")?.title).toBe("branch");
});
