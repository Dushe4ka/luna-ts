import { afterEach, beforeEach, expect, test } from "bun:test";
import { LunaClient } from "@luna/client";
import { toAbsPath } from "@luna/core";
import { CANVAS_TEXT_LIMIT } from "@luna/protocol";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

let app: LunaApp;
let client: LunaClient;
let tmp: string;
let sid: string;
let trusted: boolean;
const create = { kind: "create", title: "Черновик", format: "text", content: "abc" } as const;

beforeEach(() => {
  const fixture = makeEnv();
  tmp = fixture.tmp;
  trusted = true;
  app = makeApp(fixture.env, { trustCheck: (path) => trusted && path === toAbsPath(tmp) });
  client = new LunaClient({
    baseUrl: "http://localhost",
    token: "t",
    fetch: async (url, init) => app.request(url, init),
  });
  sid = app.state.log.create(toAbsPath(tmp));
});

afterEach(async () => {
  await client.close();
  await shutdown(app);
  cleanup(tmp);
});

test("Canvas через LunaClient и журнал агента делит версию и историю задачи", async () => {
  const before = Date.now();
  expect(await client.canvases(sid)).toEqual([]);
  const doc = await client.canvasAction(sid, create);
  const { id } = doc;
  const store = app.state.log.canvasStore();
  expect(store.list(sid)).toEqual([doc]);
  const next = store.suggest(sid, id, doc.version, [{ start: 1, end: 2, text: "B" }]);
  expect(await client.canvases(sid)).toEqual([next]);
  const save = { kind: "save", id, version: doc.version, content: "abc" } as const;
  await expect(client.canvasAction(sid, save)).rejects.toMatchObject({
    status: 409,
    code: "canvas_changed",
  });
  const review = {
    kind: "review",
    id,
    version: next.version,
    ids: next.changes.map((c) => c.id),
    accept: true,
    text: "",
  } as const;
  const accepted = await client.canvasAction(sid, review);
  expect(accepted).toEqual({ ...doc, version: 3, content: "ac" });
  await expect(client.canvasAction(sid, review)).rejects.toMatchObject({ status: 409 });
  const versions = await client.canvasHistory(sid, id);
  expect(versions.map((v) => [v.version, v.content])).toEqual([
    [3, "ac"],
    [2, "abc"],
    [1, "abc"],
  ]);
  for (const v of versions) {
    expect(v.createdAt).toBeGreaterThanOrEqual(before);
    expect(v.createdAt).toBeLessThanOrEqual(Date.now());
  }
  const restored = await client.canvasAction(sid, { ...save, version: 3 });
  expect(restored).toEqual({ ...doc, version: 4 });
  expect(await client.deleteSession(sid)).toMatchObject({ deleted: true });
  expect(store.list(sid)).toEqual([]);
  expect(() => store.history(sid, id)).toThrow("not_found");
});

test("маршруты проверяют токен, задачу, удаление, принадлежность документа и отзыв доверия", async () => {
  const path = `/sessions/${sid}/canvases`;
  expect((await app.request(path)).status).toBe(401);
  const { id } = await client.canvasAction(sid, create);
  const log = app.state.log;
  const other = log.create(toAbsPath(tmp));
  const child = log.create(toAbsPath(tmp), { parentId: sid });
  const save = { kind: "save", id, version: 1, content: "чужой" } as const;
  expect(await client.canvases(other)).toEqual([]);
  await expect(client.canvasHistory(other, id)).rejects.toMatchObject({ status: 404 });
  await expect(client.canvasAction(other, save)).rejects.toMatchObject({ status: 404 });
  app.state.runtimes.deleting.add(sid);
  for (const hidden of [sid, child, "missing"]) {
    await expect(client.canvases(hidden)).rejects.toMatchObject({ status: 404 });
    await expect(client.canvasAction(hidden, create)).rejects.toMatchObject({ status: 404 });
  }
  app.state.runtimes.deleting.delete(sid);
  trusted = false;
  await expect(client.canvases(sid)).rejects.toMatchObject({ status: 403 });
  await expect(client.canvasAction(sid, save)).rejects.toMatchObject({ status: 403 });
  await expect(client.canvasHistory(sid, id)).rejects.toMatchObject({ status: 403 });
  expect(log.canvasStore().history(sid, id)).toHaveLength(1);
});

test("сервер ограничивает тело и отвергает неверные действия до записи", async () => {
  const post = (body: string) =>
    app.request(`/sessions/${sid}/canvases`, {
      method: "POST",
      headers: { authorization: "Bearer t" },
      body,
    });
  for (const body of [
    "{",
    "null",
    JSON.stringify({ ...create, turnId: "forged" }),
    JSON.stringify({ ...create, title: "  " }),
  ]) {
    expect((await post(body)).status).toBe(400);
  }
  expect(
    (await post(JSON.stringify({ ...create, content: "x".repeat(CANVAS_TEXT_LIMIT + 1) }))).status,
  ).toBe(413);
  expect((await post(" ".repeat(2 * 1024 * 1024 + 1))).status).toBe(413);
  expect(await client.canvases(sid)).toEqual([]);
});

test("Холст без первого сообщения виден в списке задач, переименование сохраняется", async () => {
  expect(app.state.status.row(sid)).toBeNull();
  const doc = await client.canvasAction(sid, create);
  expect(app.state.status.row(sid)?.title).toBe(create.title);
  expect(app.state.status.visible().map((s) => s.id)).toContain(sid);
  app.state.log.setTitle(sid, "Вручную");
  await client.canvasAction(sid, { kind: "save", id: doc.id, version: 1, content: "Текст" });
  expect(app.state.status.row(sid)?.title).toBe("Вручную");
});

test("версии по запросу: компактный список, отдельный снимок, прежняя история и права", async () => {
  const { id } = await client.canvasAction(sid, {
    ...create,
    content: "я".repeat(CANVAS_TEXT_LIMIT),
  });
  await client.canvasAction(sid, { kind: "save", id, version: 1, content: "" });
  const path = `/sessions/${sid}/canvases/${id}/versions`;
  const get = (suffix: string) =>
    app.request(path + suffix, { headers: { authorization: "Bearer t" } });
  expect((await app.request(path)).status).toBe(401);
  expect((await (await get("")).text()).length).toBeLessThan(200);
  const old = await client.canvasHistory(sid, id);
  expect(await client.canvasVersions(sid, id)).toEqual(
    old.map(({ createdAt, version }) => ({ createdAt, version })),
  );
  expect(old).toHaveLength(2);
  for (const row of old) {
    expect(await client.canvasVersion(sid, id, row.version)).toEqual(row);
  }
  for (const n of ["0", "-1", "01", "1e0", "1.2", "9007199254740992"]) {
    expect((await get(`/${n}`)).status).toBe(400);
  }
  await expect(client.canvasVersion(sid, id, 3)).rejects.toMatchObject({ status: 404 });
  const other = app.state.log.create(toAbsPath(tmp));
  await expect(client.canvasVersions(other, id)).rejects.toMatchObject({ status: 404 });
  await expect(client.canvasVersion(other, id, 1)).rejects.toMatchObject({ status: 404 });
  trusted = false;
  await expect(client.canvasVersions(sid, id)).rejects.toMatchObject({ status: 403 });
  await expect(client.canvasVersion(sid, id, 2)).rejects.toMatchObject({ status: 403 });
});

test("инкрементальный GET передаёт тексты только новых и изменённых холстов", async () => {
  const large = await client.canvasAction(sid, {
    ...create,
    content: "я".repeat(CANVAS_TEXT_LIMIT),
  });
  const edit = await client.canvasAction(sid, create);
  const known = await client.canvases(sid);
  expect(known).toEqual([edit, large]);
  const latest = await client.canvasAction(sid, {
    kind: "save",
    id: edit.id,
    version: 1,
    content: "Правка",
  });
  const added = await client.canvasAction(sid, create);
  const path = `/sessions/${sid}/canvases`;
  const query = new URLSearchParams({
    known: JSON.stringify(known.map(({ id, version }) => ({ id, version }))),
  });
  const response = await app.request(`${path}?${query}`, {
    headers: { authorization: "Bearer t" },
  });
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text.length).toBeLessThan(1024);
  expect(JSON.parse(text)).toEqual({ canvases: [added, latest, { id: large.id, version: 1 }] });
  const docs = await client.canvases(sid, known);
  expect(docs).toEqual([added, latest, large]);
  expect(docs[2]).toBe(known[1]);
  expect(docs[1]).not.toBe(known[0]);
  const again = await client.canvases(sid, docs);
  for (const [i, doc] of docs.entries()) expect(again[i]).toBe(doc);
  expect(await client.canvases(sid, [])).toEqual(docs);
  const other = app.state.log.create(toAbsPath(tmp));
  expect(await client.canvases(other, docs)).toEqual([]);
  trusted = false;
  await expect(client.canvases(sid, docs)).rejects.toMatchObject({ status: 403 });
});

test("список known ограничен парами идентификаторов и версий текущего запроса", async () => {
  const pair = { id: "doc", version: 1 };
  const get = (known: string) =>
    app.request(`/sessions/${sid}/canvases?${new URLSearchParams({ known })}`, {
      headers: { authorization: "Bearer t" },
    });
  for (const raw of [
    "{",
    "null",
    " ".repeat(4097),
    ...[
      [pair, pair],
      [{ ...pair, version: 0 }],
      [{ ...pair, id: ".." }],
      [{ ...pair, content: "лишний текст" }],
      Array.from({ length: 17 }, (_, n) => ({ id: String(n), version: 1 })),
    ].map((v) => JSON.stringify(v)),
  ])
    expect((await get(raw)).status).toBe(400);
  expect((await get("[]")).status).toBe(200);
});
