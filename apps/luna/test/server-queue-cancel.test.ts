import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeProvider, Session, toAbsPath } from "@luna/core";
import { messageText } from "@luna/protocol";
import { shutdown } from "../src/server/app.ts";
import { cleanup, makeApp, makeEnv, readSse, settle, until } from "./support/server.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});

async function fixture(stage: "bundle" | "beforeTurn") {
  const { tmp, env } = makeEnv("queue-cancel-");
  const workdir = join(tmp, "project");
  mkdirSync(workdir);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const wait = async () => {
    entered.resolve();
    await release.promise;
  };
  const providers = new Map<string, FakeProvider>();
  const app = makeApp(env, {
    providers,
    default: [FakeProvider.text("ok"), FakeProvider.text("ok")],
    ...(stage === "beforeTurn" && { turnDeps: { beforeTurn: wait } }),
  });
  cleanups.push(async () => {
    release.resolve();
    await shutdown(app);
    cleanup(tmp);
  });
  const { state } = app;
  const { id } = Session.create(state.log, toAbsPath(workdir));
  const runtime = await state.runtimes.get(id, workdir);
  if (stage === "bundle") (await runtime.bundle()).preparePlugins = wait;
  const post = (path: string, body = {}) =>
    app.request(`/sessions/${id}/${path}`, {
      method: "POST",
      headers: { authorization: "Bearer t", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const send = (content: string, now = false, fields = {}) =>
    state.messageQueue.act(id, {
      action: "send",
      source: "desktop",
      requestId: crypto.randomUUID(),
      body: { workdir, content, ...fields },
      now,
    });
  const requests = () =>
    providers
      .get(id)
      ?.requests.map((request) =>
        request.messages.filter((m) => m.role === "user").map((m) => messageText(m)),
      ) ?? [];
  const idle = async () => {
    await settle(app);
    await until(() => !state.runtimes.running(id) && !state.finishing.size && !runtime.lock.locked);
  };
  return {
    id,
    state,
    workdir,
    post,
    send,
    requests,
    idle,
    snapshot: () => state.messageQueue.snapshot(id),
    cancel: async (query = "") => (await post(`cancel${query}`)).json(),
    resume: () => state.messageQueue.act(id, { action: "resume" }),
    entered: entered.promise,
    release: release.resolve,
  };
}

for (const stage of ["bundle", "beforeTurn"] as const) {
  test(`ручная остановка в ${stage} исключает повтор первого сообщения после resume`, async () => {
    const f = await fixture(stage);
    const key = crypto.randomUUID();
    await f.send("исходное", false, { client_message_id: key });
    await f.entered;
    await f.send("следующее");
    expect(await f.cancel()).toEqual({ cancelled: true });
    f.release();
    await f.idle();
    expect(f.requests()).toEqual([]);
    expect(f.snapshot().paused).toBe(true);
    expect(f.snapshot().items.map((item) => item.content)).toEqual(["следующее"]);
    expect(f.state.log.channels().queue("local:desktop")).toHaveLength(1);
    if (stage === "beforeTurn")
      expect(f.state.materials.getSubmission(f.id, key)?.status).toBe("interrupted");
    await f.resume();
    await f.idle();
    expect(f.requests()).toEqual([["следующее"]]);
  });

  test(`остановка внешнего хода в ${stage} ставит зависимые сообщения на паузу`, async () => {
    const f = await fixture(stage);
    const background = f.post("background", { workdir: f.workdir, content: "первая задача" });
    await f.entered;
    await f.send("зависимая");
    expect(await f.cancel()).toEqual({ cancelled: true });
    f.release();
    const response = await background;
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "cancelled" });
    await f.idle();
    expect(f.requests()).toEqual([]);
    expect(f.snapshot().paused).toBe(true);
    expect(f.snapshot().items.map((item) => item.content)).toEqual(["зависимая"]);
    await f.resume();
    await f.idle();
    expect(f.requests()).toEqual([["зависимая"]]);
  });

  test(`срочное сообщение во время ${stage} сохраняет приоритет и паузу остальных`, async () => {
    const f = await fixture(stage);
    await f.send("исходное");
    await f.entered;
    await f.send("зависимое");
    await f.send("срочное", true);
    f.release();
    await f.idle();
    expect(f.requests()).toEqual([["срочное"]]);
    expect(f.snapshot().paused).toBe(true);
    expect(f.snapshot().items.map((item) => item.content)).toEqual(["зависимое"]);
  });

  test(`Сейчас во время ${stage} внешнего /background отменяет его до manager.start`, async () => {
    const f = await fixture(stage);
    const start = spyOn(f.state.manager, "start");
    try {
      const background = f.post("background", { workdir: f.workdir, content: "исходное" });
      await f.entered;
      await f.send("зависимое");
      await f.send("срочное", true);
      f.release();
      const response = await background;
      await f.idle();
      expect(start.mock.calls.map((call) => call[2])).toEqual(["срочное"]);
      expect(f.requests()).toEqual([["срочное"]]);
      expect(f.snapshot().paused).toBe(true);
      expect(f.snapshot().items.map((item) => item.content)).toEqual(["зависимое"]);
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "cancelled" });
    } finally {
      start.mockRestore();
    }
  });

  test(`удаление срочного сообщения во время ${stage} внешнего хода не запускает следующее`, async () => {
    const f = await fixture(stage);
    const background = f.post("background", { workdir: f.workdir, content: "исходное" });
    await f.entered;
    await f.send("зависимое");
    const queue = await f.send("срочное", true);
    await f.state.messageQueue.act(f.id, { action: "remove", id: queue.items[0]?.id ?? -1 });
    f.release();
    expect((await background).status).toBe(409);
    await f.idle();
    expect(f.requests()).toEqual([]);
    expect(f.snapshot().paused).toBe(true);
    expect(f.snapshot().items.map((item) => item.content)).toEqual(["зависимое"]);
  });
}

test("остановка открытого потока до запуска завершает его событием cancelled", async () => {
  const f = await fixture("beforeTurn");
  const stream = f.post("messages", { workdir: f.workdir, content: "отменить" });
  await f.entered;
  expect(await f.cancel()).toEqual({ cancelled: true });
  expect(await f.cancel()).toEqual({ cancelled: false });
  f.release();
  const events = await readSse(await stream, () => false);
  expect(events.at(-1)).toEqual({ event: "cancelled" });
  expect(f.requests()).toEqual([]);
});

test("отмена с устаревшим expected_run не меняет подготовку или очередь", async () => {
  const f = await fixture("beforeTurn");
  await f.send("исходное");
  await f.entered;
  await f.send("следующее");
  expect(await f.cancel("?expected_run=stale")).toEqual({ cancelled: false });
  f.release();
  await f.idle();
  expect(f.requests().map((request) => request.at(-1))).toEqual(["исходное", "следующее"]);
  expect(f.snapshot().paused).toBe(false);
});
