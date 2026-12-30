import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeProvider, RateGate, toAbsPath, userConfigDir } from "@luna/core";
import { PlannerData, type ScheduledTask, type ScheduleInput, scheduleLocal } from "@luna/protocol";
import { remoteAgent } from "../src/channels/agent.ts";
import { reminderReply } from "../src/channels/reminder-reply.ts";
import { scheduleInput } from "../src/extensions/schedule.ts";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import type { PlannerBinding, PlannerDelivery } from "../src/server/planner-delivery.ts";
import { historyEntries, runScheduled } from "../src/server/turns.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

const input: ScheduleInput = {
  kind: "reminder",
  title: "Отчёт",
  text: "Проверьте отчёт.",
  rule: { type: "cron", cron: "0 8 * * *" },
  zone: "UTC",
  miss: "once",
  notify: false,
};
const headers = { authorization: "Bearer t", "content-type": "application/json" };
const owner = { id: "test-binding", version: "project-v1" };
const sharedGrant = { id: owner.id, version: "chat-v1" };
let sharedAddress: PlannerBinding | null;
let app: LunaApp;
let root: ReturnType<typeof makeEnv>;
let address: PlannerBinding | null;
let allowed: boolean;
let resolutions: number;
let adapter: PlannerDelivery;
const sent: Parameters<PlannerDelivery["send"]>[0][] = [];
const runs: Parameters<NonNullable<PlannerDelivery["run"]>>[0][] = [];
const built: string[] = [];
const providers = new Map<string, FakeProvider>();
const store = () => app.state.log.planner();

function open(script = [FakeProvider.text("Ответ из локальной сессии.")]) {
  app = makeApp(root.env, {
    trustCheck: () => allowed,
    default: script,
    built,
    providers,
  });
  app.state.planner.setDelivery(adapter);
}

beforeEach(() => {
  root = makeEnv("planner-delivery-");
  address = owner;
  sharedAddress = null;
  allowed = true;
  resolutions = 0;
  providers.clear();
  built.length = sent.length = runs.length = 0;
  adapter = {
    resolve(_id, _path, shared) {
      resolutions++;
      return shared ? sharedAddress : address;
    },
    async send(target) {
      sent.push(target);
      return "sent";
    },
    async run(target) {
      runs.push(target);
      return { status: "ok", detail: "Завершено", text: "Ответ из Telegram." };
    },
  };
  open();
});
afterEach(async () => {
  await shutdown(app);
  cleanup(root.tmp);
});

async function chat(id = "local", project?: string | null) {
  const wd = toAbsPath(root.tmp);
  const runtime = await app.state.runtimes.get(id, wd);
  if (project !== undefined)
    app.state.log.setMeta(id, { telegram: { binding: owner.id, version: owner.version, project } });
  return runtime;
}

async function message<T>(
  rt: Awaited<ReturnType<typeof chat>>,
  source: "local" | "telegram",
  act: () => T | Promise<T>,
) {
  const { state } = app;
  const started = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  state.manager.start(
    {
      async *run() {
        started.resolve();
        await done.promise;
        yield { event: "notice", level: "dim", text: "Готово" };
      },
    },
    rt.session,
    "Расписание",
    { origin: "message", telegram: source === "telegram" },
  );
  await started.promise;
  try {
    return await act();
  } finally {
    done.resolve();
    await state.manager.wait(rt.id);
    await Promise.all(state.finishing);
  }
}

async function sharedDraft(
  rt: Awaited<ReturnType<typeof chat>>,
  patch: Partial<ScheduleInput> = {},
) {
  const { state } = app;
  const host = state.planner.telegram(state, rt.session, true);
  const draft = await message(rt, "telegram", () =>
    host.scheduleTask({ ...input, ...patch }, "tg-turn", rt.session),
  );
  if (!draft) throw Error("missing shared draft");
  return { host, draft };
}

function post(path: string, body: unknown) {
  return app.request(path, { method: "POST", headers, body: JSON.stringify(body) });
}
async function create(patch: Partial<ScheduleInput> = {}, id = "local") {
  const response = await post(`/sessions/${id}/schedules`, { ...input, ...patch });
  expect(response.status).toBe(200);
  return (await response.json()) as ScheduledTask;
}
async function tick(task: ScheduledTask) {
  const { state } = app;
  state.planner.tick(state, task.nextAt ?? 0);
  state.planner.tick(state, task.nextAt ?? 0);
  await state.planner.settled();
  return store()
    .list()
    .history.find((run) => run.taskId === task.id);
}
async function planner(filter = "") {
  const response = await app.request(`/planner${filter}`, { headers });
  expect(response.status).toBe(200);
  return PlannerData.parse(await response.json());
}

test("восстановленный запуск без маршрута виден только без фильтра получателя", async () => {
  await chat();
  await tick(await create());
  const data = store().list();
  const run = data.history[0];
  if (!run) throw Error("missing run");
  run.deliveries = {};
  const list = spyOn(store(), "list").mockReturnValue(data);
  try {
    expect((await planner()).history).toEqual([run]);
    for (const channel of ["local", "journal", "both", "telegram"])
      expect((await planner(`?delivery=${channel}`)).history).toHaveLength(0);
  } finally {
    list.mockRestore();
  }
});

test("локальный маршрут по умолчанию, оба канала, тихий журнал и фильтр получателя", async () => {
  const rt = await chat();
  const local = await create();
  expect(local).toMatchObject({ delivery: "local", origin: "local", notify: false });
  expect((await tick(local))?.deliveries).toEqual({ local: "sent" });
  expect(resolutions).toBe(0);
  const both = await create({ delivery: "both" });
  expect(await tick(both)).toMatchObject({
    status: "ok",
    deliveries: { local: "sent", telegram: "sent", attempt: 1 },
  });
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({
    text: input.text,
    sessionId: rt.id,
    workdir: rt.workdir,
    binding: owner,
  });
  expect(built).toEqual([]);
  const report = await create({ kind: "agent", delivery: "journal", notify: true });
  expect(await tick(report)).toMatchObject({
    deliveries: { journal: "sent" },
    detail: "Ответ из локальной сессии.",
  });
  expect(app.state.manager.get(rt.id)?.silent).toBe(true);
  expect(sent).toHaveLength(1);
  expect((await planner("?delivery=telegram")).tasks.map((t) => t.id)).toEqual([both.id]);
  expect((await planner("?delivery=local")).history).toHaveLength(2);
  expect((await planner("?delivery=journal")).history).toHaveLength(1);
  expect((await app.request("/planner?delivery=bad", { headers })).status).toBe(400);
});

test("подмена адреса, внутренние поля, пустой получатель и напоминание только в журнал запрещены", async () => {
  await chat();
  const path = "/sessions/local/schedules";
  for (const patch of [{ binding: owner }, { origin: "telegram" }, { delivery: "bad" }])
    expect((await post(path, { ...input, ...patch })).status).toBe(400);
  for (const patch of [{ delivery: "journal" }, { delivery: "both", expectedBinding: "other" }])
    expect((await post(path, { ...input, ...patch })).status).toBeGreaterThanOrEqual(400);
  address = null;
  expect((await post(path, { ...input, delivery: "telegram" })).status).toBe(409);
  expect(store().list().tasks).toEqual([]);
});

test("expectedBinding проверяется перед каждой записью, правка времени сохраняет прежний адрес", async () => {
  await chat();
  const original = await create({ delivery: "both", expectedBinding: owner.id });
  expect(original).not.toHaveProperty("expectedBinding");
  const edit = (data: Partial<ScheduleInput>, revision = original.revision) =>
    post(`/planner/${original.id}`, { action: "edit", revision, input: { ...input, ...data } });
  expect((await edit({ delivery: "both", expectedBinding: "wrong" })).status).toBe(409);
  expect((await edit({ title: "Итоги" })).status).toBe(200);
  const task = store().get(original.id);
  expect(task).toMatchObject({ delivery: "both", binding: original.binding, revision: 2 });
  expect(task).not.toHaveProperty("expectedBinding");
  address = { id: "other", version: 2 };
  expect((await edit({ delivery: "both", expectedBinding: owner.id }, 2)).status).toBe(409);
  expect((await edit({ title: "Перенос" }, 2)).status).toBe(409);
  expect((await edit({ delivery: "telegram", expectedBinding: address.id }, 2)).status).toBe(200);
  expect(store().get(original.id)).toMatchObject({ delivery: "telegram", binding: address });
  expect(store().get(original.id)).not.toHaveProperty("expectedBinding");
});

test("неизвестный исход переживает рестарт. Явный повтор отправляет лишь сохранённый итог", async () => {
  await chat();
  adapter.send = async (target) => {
    sent.push(target);
    if (target.attempt === 1) throw Error("private transport error");
    return "sent";
  };
  const task = await create({ kind: "agent", delivery: "both" });
  const run = await tick(task);
  if (!run) throw Error("missing run");
  expect(run).toMatchObject({
    status: "ok",
    deliveries: { local: "sent", telegram: "unknown", attempt: 1 },
  });
  expect(JSON.stringify(run)).not.toContain("private");
  expect(providers.get("local")?.requests).toHaveLength(1);
  await shutdown(app);
  open();
  await tick(task);
  expect(sent).toHaveLength(1);
  const path = `/planner/runs/${run.id}/retry`;
  expect((await app.request(path, { method: "POST" })).status).toBe(401);
  expect((await post(path, {})).status).toBe(400);
  address = { id: owner.id, version: 2 };
  expect((await post(path, { attempt: 1 })).status).toBe(409);
  address = owner;
  const attempts = await Promise.all([post(path, { attempt: 1 }), post(path, { attempt: 1 })]);
  expect(attempts.map((r) => r.status).sort()).toEqual([200, 409]);
  expect((await post(path, { attempt: 2 })).status).toBe(409);
  expect(sent.map((t) => [t.runId, t.attempt, t.text])).toEqual([
    [run.id, 1, "Ответ из локальной сессии."],
    [run.id, 2, "Ответ из локальной сессии."],
  ]);
  expect((await planner()).history).toMatchObject([
    { status: "ok", deliveries: { telegram: "sent", attempt: 2 } },
  ]);
  expect(built).toHaveLength(1);
});

test("отзыв одного проекта и всей привязки, локальная часть остаётся, без пересылки новому получателю", async () => {
  await chat();
  await chat("other");
  await chat("tg", toAbsPath(root.tmp));
  const local = await create({ delivery: "both" });
  const remote = await create({ delivery: "local" }, "tg");
  address = { id: owner.id, version: "project-v2" };
  const phone = await create({ delivery: "telegram" }, "other");
  const { state } = app;
  expect(state.planner.revoke(state, owner)).toBe(2);
  expect(store().get(remote.id)).toMatchObject({
    state: "paused",
    nextAt: null,
    deliveryIssue: "revoked",
  });
  expect(store().get(phone.id)?.state).toBe("active");
  expect(store().get(local.id)).toMatchObject({ state: "active", deliveryIssue: "revoked" });
  expect(state.planner.revoke(state, { id: owner.id, version: "*" })).toBe(1);
  expect(store().get(phone.id)).toMatchObject({ state: "paused", deliveryIssue: "revoked" });
  expect(await tick(local)).toMatchObject({
    status: "ok",
    deliveries: { local: "sent", telegram: "revoked" },
  });
  expect(sent).toHaveLength(0);
  expect(store().list().history).toHaveLength(1);
});

function disable() {
  address = null;
  const status = spyOn(app.state.channels, "status").mockReturnValue({
    state: "disabled",
    binding: owner.id,
    projects: [],
  });
  return () => {
    status.mockRestore();
    address = owner;
  };
}

async function sharedOnce(rt: Awaited<ReturnType<typeof chat>>, kind: "agent" | "reminder") {
  sharedAddress = sharedGrant;
  const atMs = Date.now() + 60_000;
  const { host, draft } = await sharedDraft(rt, {
    kind,
    rule: { type: "once", ...scheduleLocal(atMs, input.zone), atMs },
  });
  if (kind === "reminder") {
    expect(draft).toMatchObject({ state: "active", nextAt: atMs, binding: sharedGrant });
    return draft;
  }
  expect(draft.state).toBe("draft");
  const task = await host.approve(draft.id, draft.revision);
  if (!task) throw Error("missing task");
  return task;
}

for (const kind of ["reminder", "agent"] as const) {
  test(`очередь Desktop → Telegram → расписание сохраняет разовый срок (${kind})`, async () => {
    const { state } = app;
    const rt = await chat();
    const task = await sharedOnce(rt, kind);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    // Как в Gateway.sessionIdle: сообщение уже в очереди, но между освобождением
    // Desktop и стартом Telegram шлюз ещё получает runtime и берёт блокировку.
    const idle = spyOn(state.channels, "sessionIdle").mockImplementationOnce((id) => {
      void state.runtimes.get(id, rt.workdir).then((runtime) =>
        runtime.lock.run(async () => {
          state.manager.start(
            {
              async *run() {
                started.resolve();
                await release.promise;
                yield { event: "notice", level: "dim", text: "Ответ с телефона" };
              },
            },
            runtime.session,
            "Очередь Telegram",
            { origin: "message", telegram: true },
          );
        }),
      );
    });
    try {
      await message(rt, "local", () => {
        const active = state.manager.get(rt.id);
        state.planner.tick(state, task.nextAt ?? 0);
        state.planner.tick(state, task.nextAt ?? 0);
        expect(state.manager.get(rt.id)).toBe(active);
        expect(state.planner.reserved(rt.id)).toBe(false);
        expect(sent).toHaveLength(kind === "reminder" ? 1 : 0);
      });
      await started.promise;
      if (kind === "agent") {
        expect(store().get(task.id)).toEqual(task);
        expect(store().list().history).toEqual([]);
      }
      expect(runs).toEqual([]);
      expect(sent).toHaveLength(kind === "reminder" ? 1 : 0);
    } finally {
      release.resolve();
      idle.mockRestore();
    }
    await state.manager.wait(rt.id);
    await state.planner.settled();
    expect(store().list().history).toMatchObject([
      { taskId: task.id, at: task.nextAt, status: "ok", deliveries: { telegram: "sent" } },
    ]);
    expect(store().get(task.id)?.state).toBe("done");
    expect(runs).toHaveLength(kind === "agent" ? 1 : 0);
    expect(sent).toHaveLength(1);
    expect(built).toEqual([]);
  });
}

test("напоминание в теме Telegram приходит до конца ответа и не входит в контекст модели", async () => {
  const { state } = app;
  const rt = await chat("tg", null);
  const host = state.planner.telegram(state, rt.session, false, undefined, 77);
  const bundle = await rt.bundle();
  const provider = providers.get(rt.id);
  if (!provider) throw Error("missing provider");
  const blocked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const stream = provider.stream.bind(provider);
  provider.stream = async function* (request) {
    blocked.resolve();
    await release.promise;
    yield* stream(request);
  };
  const active = state.manager.start(bundle.agent, rt.session, "Долгий запрос", {
    origin: "message",
    telegram: true,
    silent: true,
  });
  try {
    await blocked.promise;
    const atMs = Date.now() + 60_000;
    const task = host.scheduleTask(
      { ...input, notify: true, rule: { type: "once", ...scheduleLocal(atMs, "UTC"), atMs } },
      "tg-turn",
      rt.session,
    );
    if (!task) throw Error("missing reminder");
    const before = rt.session.messages({ currentTurn: true });
    state.planner.tick(state, atMs);
    state.planner.tick(state, atMs);
    expect(sent).toMatchObject([{ binding: { ...owner, threadId: 77 }, text: task.text }]);
    expect(state.manager.get(rt.id)).toBe(active);
    expect(state.status.row(rt.id)).toMatchObject({
      status: "running",
      noticeRunId: active.runId,
      silent: true,
    });
    expect(rt.session.messages({ currentTurn: true })).toEqual(before);
  } finally {
    release.resolve();
    await state.manager.wait(rt.id);
    await state.planner.settled();
  }
  expect(provider.requests).toHaveLength(1);
  expect(sent).toHaveLength(1);
  expect(store().list().history).toMatchObject([
    { status: "ok", deliveries: { telegram: "sent" } },
  ]);
  const history = historyEntries(rt.session.records());
  expect(
    history.filter((entry) => entry.role === "notice" && entry.text === input.text),
  ).toHaveLength(1);
  expect(history.filter((entry) => entry.role === "assistant")).toHaveLength(1);
});

function once(atMs: number): ScheduleInput["rule"] {
  return { type: "once", ...scheduleLocal(atMs, "UTC"), atMs };
}

for (const delivery of ["telegram", "local", "both"] as const) {
  test(`фоновый task без основного хода не расходует разовый срок впустую (${delivery})`, async () => {
    const rt = await chat();
    const task = await create({ rule: once(Date.now() + 60_000), delivery, notify: true });
    const gate = Promise.withResolvers<string>();
    const handle = rt.background.start("Фоновая работа", () => gate.promise, {
      session: rt.session,
    });
    try {
      const run = await tick(task);
      expect(run).toMatchObject({ status: "ok" });
      expect(rt.hasLiveTasks).toBe(true);
      if (delivery !== "telegram") {
        expect(run?.deliveries?.local).toBe("sent");
        expect(app.state.status.row(rt.id)).toMatchObject({
          reminder: true,
          scheduledTitle: task.title,
        });
      } else expect(app.state.manager.get(rt.id)).toBeNull();
      if (delivery !== "local") expect(run?.deliveries?.telegram).toBe("sent");
    } finally {
      gate.resolve("Готово");
      await rt.background.wait(handle);
    }
    await tick(task);
    expect(sent).toHaveLength(delivery === "local" ? 0 : 1);
    expect(store().list().history).toHaveLength(1);
    expect(built).toEqual([]);
  });
}

test("плановое поручение пропускает только напоминание без баннера и сохраняет резерв чата", async () => {
  const { state } = app;
  const rt = await chat();
  const start = Date.now();
  const agent = await create({ kind: "agent", rule: once(start + 1000) });
  const banner = await create({ notify: true, rule: once(start + 2000) });
  const reminder = await create({ delivery: "telegram", notify: true, rule: once(start + 3000) });
  await rt.bundle();
  const provider = providers.get(rt.id);
  if (!provider) throw Error("missing provider");
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const stream = provider.stream.bind(provider);
  provider.stream = async function* (request) {
    entered.resolve();
    await gate.promise;
    yield* stream(request);
  };
  jest.useFakeTimers({ now: start });
  try {
    state.planner.start(state);
    jest.advanceTimersByTime(1000);
    await entered.promise;
    const active = state.manager.get(rt.id);
    jest.advanceTimersByTime(1999);
    expect(sent).toEqual([]);
    const run = store().list().history[0];
    if (!run) throw Error("missing scheduled run");
    expect(store().claim(reminder, null, Date.now(), "stale")).toBeNull();
    expect(store().claim({ ...banner, notify: false }, null, Date.now(), run.id)).toBeNull();
    jest.advanceTimersByTime(1);
    expect(sent).toMatchObject([{ text: reminder.text }]);
    state.planner.wake(state);
    expect(state.planner.reserved(rt.id)).toBe(true);
    expect(state.manager.get(rt.id)).toBe(active);
    expect(store().get(agent.id)?.running).toBe(true);
    expect(store().get(banner.id)).toEqual(banner);
    expect(store().claimNow(banner, Date.now())).toBeNull();
  } finally {
    gate.resolve();
    await state.planner.settled();
    state.planner.stop();
    jest.useRealTimers();
  }
  expect(provider.requests).toHaveLength(1);
  expect(sent).toHaveLength(1);
  expect(store().list().history).toMatchObject([
    { taskId: reminder.id, status: "ok", deliveries: { telegram: "sent" } },
    { taskId: agent.id, status: "ok" },
  ]);
});

test("таймер видит напоминания за ожидающим баннером, не выдаёт их за завершение ответа", async () => {
  const { state } = app;
  const rt = await chat();
  const notices: string[] = [];
  const unsubscribe = rt.listen((event) => {
    if (event.event === "notice") notices.push(event.text);
  });
  const start = Date.now();
  jest.useFakeTimers({ now: start });
  try {
    const banner = await create({ rule: once(start + 1000), notify: true, text: "С баннером" });
    const both = await create({ rule: once(start + 2000), delivery: "both" });
    const local = await create({ rule: once(start + 3000), text: "Локально" });
    await message(rt, "telegram", () => {
      const active = state.manager.get(rt.id);
      state.planner.start(state);
      jest.advanceTimersByTime(1999);
      expect(store().list().history).toEqual([]);
      jest.advanceTimersByTime(1);
      expect(sent).toMatchObject([{ text: both.text }]);
      jest.advanceTimersByTime(1000);
      state.planner.wake(state);
      expect(notices).toEqual([both.text, local.text]);
      expect(store().get(banner.id)).toEqual(banner);
      expect(state.manager.get(rt.id)).toBe(active);
      expect(state.status.row(rt.id)).toMatchObject({ silent: true, noticeRunId: active?.runId });
    });
    await state.planner.settled();
    expect(state.status.row(rt.id)).toMatchObject({ reminder: true, scheduledTitle: banner.title });
    expect(state.status.row(rt.id)?.silent).toBeUndefined();
    expect(store().list().history).toMatchObject([
      { taskId: local.id, deliveries: { local: "sent" } },
      { taskId: both.id, deliveries: { local: "sent", telegram: "sent" } },
      { taskId: banner.id, deliveries: { local: "sent" } },
    ]);
    expect(sent).toHaveLength(1);
    expect(built).toEqual([]);
  } finally {
    state.planner.stop();
    jest.useRealTimers();
    unsubscribe();
  }
});

test("повтор только отправки и отзыв прав при занятом чате не дублируют историю", async () => {
  const { state } = app;
  const rt = await chat();
  const task = await create({ delivery: "telegram", notify: true });
  adapter.send = async (target) => {
    sent.push(target);
    return target.attempt === 1 ? "unknown" : "sent";
  };
  await message(rt, "local", async () => {
    void rt.session.expectDecision("write");
    const run = await tick(task);
    if (!run) throw Error("missing reminder run");
    expect(run.deliveries).toEqual({ telegram: "unknown", attempt: 1 });
    expect(rt.session.pendingApprovals()).toEqual(["write"]);
    rt.session.decide("write", { type: "reject" });
    await state.planner.retry(state, run.id, 1);
    const repeat = store().get(task.id);
    if (!repeat?.nextAt) throw Error("missing repeat");
    address = { ...owner, version: "project-v2" };
    expect(await tick(repeat)).toMatchObject({ id: run.id, deliveries: { telegram: "sent" } });
    expect(store().get(task.id)).toMatchObject({ state: "paused", deliveryIssue: "revoked" });
    expect(state.status.row(rt.id)?.silent).toBeUndefined();
  });
  expect(store().list().history).toHaveLength(1);
  expect(sent.map((target) => target.attempt)).toEqual([1, 2]);
  expect(rt.session.records().filter((row) => row.type === "luna_notice")).toHaveLength(1);
});

test("отключение Telegram во время ожидания Desktop оставляет поручение на паузе", async () => {
  const { state } = app;
  const rt = await chat();
  const task = await sharedOnce(rt, "agent");
  const enable = await message(rt, "local", () => {
    state.planner.tick(state, task.nextAt ?? 0);
    return disable();
  });
  await state.planner.settled();
  const paused = store().get(task.id);
  if (!paused) throw Error("missing paused task");
  expect(paused).toMatchObject({ state: "paused", nextAt: task.nextAt, binding: task.binding });
  expect(paused.deliveryIssue).toBeUndefined();
  expect(store().list().history).toEqual([]);
  expect(runs).toEqual([]);
  expect(sent).toEqual([]);
  enable();
  await state.planner.change(state, task.id, { action: "resume", revision: paused.revision });
  expect((await tick(task))?.status).toBe("ok");
  expect(runs).toHaveLength(1);
  expect(sent).toHaveLength(1);
});

test("disabled сохраняет разовый срок до явного возобновления после перезапуска", async () => {
  await chat();
  const atMs = Date.now() + 60_000;
  const task = await create({
    delivery: "telegram",
    rule: { type: "once", ...scheduleLocal(atMs, input.zone), atMs },
  });
  const enable = disable();
  expect(await tick(task)).toBeUndefined();
  const paused = store().get(task.id);
  if (!paused) throw Error("missing reminder");
  expect(paused).toMatchObject({ state: "paused", binding: task.binding, rule: task.rule });
  expect(paused.deliveryIssue).toBeUndefined();
  expect(store().nextDue()).toBeNull();
  const resume = () => post(`/planner/${task.id}`, { action: "resume", revision: paused.revision });
  expect((await resume()).status).toBe(409);
  expect(sent).toEqual([]);
  enable();
  await shutdown(app);
  open();
  address = { id: "other", version: owner.version };
  expect((await resume()).status).toBe(409);
  address = owner;
  const now = atMs + 600_000;
  const clock = spyOn(Date, "now").mockReturnValue(now);
  try {
    expect((await resume()).status).toBe(200);
    expect((await resume()).status).toBe(409);
    expect(await tick({ ...task, nextAt: now })).toMatchObject({
      status: "ok",
      deliveries: { telegram: "sent" },
    });
  } finally {
    clock.mockRestore();
  }
  expect(store().get(task.id)?.state).toBe("done");
  expect(sent).toHaveLength(1);
  expect(built).toEqual([]);
});

test("disabled сохраняет повтор из общего чата только для прежней версии разрешения", async () => {
  sharedAddress = sharedGrant;
  const rt = await chat();
  const { host, draft } = await sharedDraft(rt, { kind: "agent" });
  const task = await host.approve(draft.id, draft.revision);
  if (!task) throw Error("missing task");
  const enable = disable();
  expect(await tick(task)).toBeUndefined();
  const paused = store().get(task.id);
  if (!paused) throw Error("missing paused task");
  expect(paused).toMatchObject({ state: "paused", binding: task.binding });
  expect(paused.deliveryIssue).toBeUndefined();
  expect(runs).toEqual([]);
  expect(sent).toEqual([]);
  enable();
  const resume = { action: "resume" as const, revision: paused.revision };
  sharedAddress = { ...sharedGrant, version: "chat-v2" };
  expect((await post(`/planner/${task.id}`, resume)).status).toBe(409);
  sharedAddress = sharedGrant;
  expect(host.list()).toEqual([paused]);
  const resumed = await host.change(task.id, resume);
  if (!resumed) throw Error("missing resumed task");
  expect((await tick(resumed))?.deliveries?.telegram).toBe("sent");
  expect(store().get(task.id)?.nextAt).toBeGreaterThan(resumed.nextAt ?? 0);
  expect(runs).toHaveLength(1);
  expect(sent).toHaveLength(1);
  expect(built).toEqual([]);
});

test("отзыв во время disabled не позволяет возобновить задачу даже после включения", async () => {
  const rt = await chat("tg", null);
  const task = await create({}, rt.id);
  const enable = disable();
  expect(await tick(task)).toBeUndefined();
  const { state } = app;
  expect(state.planner.revoke(state, owner)).toBe(1);
  enable();
  const paused = store().get(task.id);
  if (!paused) throw Error("missing task");
  expect(paused).toMatchObject({ state: "paused", deliveryIssue: "revoked" });
  expect(state.planner.telegram(state, rt.session).list()).toEqual([]);
  expect(
    (await post(`/planner/${task.id}`, { action: "resume", revision: paused.revision })).status,
  ).toBe(409);
  expect(sent).toEqual([]);
});

test("disabled не мешает локальной доставке и разрешает повторить только отправку после включения", async () => {
  await chat();
  const task = await create({ kind: "agent", delivery: "both" });
  const enable = disable();
  const run = await tick(task);
  if (!run) throw Error("missing run");
  expect(run.deliveries).toEqual({ local: "sent", telegram: "failed", attempt: 1 });
  const retry = () => post(`/planner/runs/${run.id}/retry`, { attempt: 1 });
  expect((await retry()).status).toBe(409);
  expect(sent).toEqual([]);
  enable();
  expect((await retry()).status).toBe(200);
  expect(sent).toMatchObject([{ attempt: 2, text: "Ответ из локальной сессии." }]);
  expect(providers.get("local")?.requests).toHaveLength(1);
});

for (const mode of ["local", "intranet", "offline"]) {
  test(`закрытый контур ${mode}: ни одного вызова адаптера, локальная доставка работает`, async () => {
    await chat();
    await chat("phone");
    await chat("tg", toAbsPath(root.tmp));
    const both = await create({ delivery: "both" });
    const phone = await create({ delivery: "telegram" }, "phone");
    const agent = await create({ kind: "agent" }, "tg");
    if (mode === "offline") {
      const dir = userConfigDir(root.env);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "config.toml"), "[network]\noffline = true\n");
    } else root.env.LUNA_PLUGIN_MODE = mode;
    resolutions = 0;
    expect(
      (await post("/sessions/local/schedules", { ...input, delivery: "telegram" })).status,
    ).toBe(409);
    expect(await tick(both)).toMatchObject({ deliveries: { local: "sent", telegram: "revoked" } });
    for (const item of [phone, agent]) {
      const paused = store().get(item.id);
      expect(paused?.state).toBe("paused");
      expect(paused?.deliveryIssue).toBeUndefined();
    }
    expect({ resolutions, sent, runs, built }).toEqual({
      resolutions: 0,
      sent: [],
      runs: [],
      built: [],
    });
  });
}

test("личное напоминание в Telegram активно сразу, пауза и удаление ограничены этой личкой", async () => {
  const { state } = app;
  const rt = await chat("tg", null);
  rt.setAccess("full");
  const host = state.planner.telegram(state, rt.session);
  const provider = new FakeProvider([
    FakeProvider.call("schedule_task", {
      kind: "reminder",
      task_title: input.title,
      text: input.text,
      type: "once",
      in_seconds: 5,
    }),
    FakeProvider.text("Подтвердите по времени выдуманного города"),
  ]);
  const agent = remoteAgent(
    state,
    rt.session,
    rt.workdir,
    { binding: owner.id, version: owner.version, project: null, access: "read" },
    () => true,
    false,
    new RateGate(null),
    { provider, model: "fake" },
  );
  state.manager.start(agent, rt.session, "Напомни через 5 секунд", {
    origin: "message",
    telegram: true,
  });
  await state.manager.wait(rt.id);
  await Promise.all(state.finishing);
  const [task] = host.list();
  if (!task) throw Error("missing reminder");
  expect(task).toMatchObject({
    state: "active",
    delivery: "telegram",
    origin: "telegram",
    binding: owner,
  });
  expect(task.draftDelayMs).toBeUndefined();
  expect(task.nextAt).toBeGreaterThan(Date.now());
  expect(task.nextAt).toBeLessThanOrEqual(Date.now() + 5000);
  const events = state.manager.events(rt.id);
  const { date, time } = scheduleLocal(task.nextAt ?? 0, task.zone, true);
  expect(reminderReply([task], events)).toBe(
    `Напомню здесь ${date.split("-").reverse().join(".")} в ${time}.`,
  );
  expect(reminderReply([task, task], events)).toBeUndefined();
  expect(reminderReply([{ ...task, delivery: "both" }], events)).toBeUndefined();
  expect(reminderReply([{ ...task, state: "paused" }], events)).toBeUndefined();
  expect(reminderReply([{ ...task, turnId: "different" }], events)).toBeUndefined();
  expect(reminderReply([task], events.slice(1))).toBeUndefined();
  expect(reminderReply([task], events.slice(0, -1))).toBeUndefined();
  const extra = {
    event: "tool_finished",
    name: "read_file",
    call_id: "another",
    duration: 1,
    detail: "итог",
  } as const;
  for (const ok of [true, false]) {
    const mixed = [...events];
    mixed.splice(-1, 0, { ...extra, ok, index: 10 });
    expect(reminderReply([task], mixed)).toBeUndefined();
  }
  expect(
    reminderReply(
      [task],
      events.map((e) => (e.event === "tool_finished" ? { ...e, ok: false } : e)),
    ),
  ).toBeUndefined();
  expect(JSON.stringify(provider.requests[1]?.messages)).not.toContain(owner.id);
  await chat();
  const foreign = await create();
  await expect(host.change(foreign.id, { action: "delete", revision: 1 })).rejects.toThrow();
  await expect(host.approve(task.id, task.revision)).rejects.toThrow();
  await expect(host.change(task.id, { action: "run", revision: task.revision })).rejects.toThrow();
  const paused = await host.change(task.id, { action: "pause", revision: task.revision });
  expect(paused?.state).toBe("paused");
  const active = await host.change(task.id, { action: "resume", revision: 2 });
  if (!active) throw Error("missing resumed task");
  expect(await tick(active)).toMatchObject({ status: "ok", deliveries: { telegram: "sent" } });
  expect(state.manager.get(rt.id)?.silent).toBe(true);
  expect(sent).toHaveLength(1);
  expect(built).toHaveLength(0);
  expect(runs).toHaveLength(0);
  const done = host.list()[0];
  if (!done) throw Error("missing finished task");
  await host.change(done.id, { action: "delete", revision: done.revision });
  expect(host.list()).toEqual([]);
});

test("исключение для Telegram не действует на запрос с компьютера, даже в чате бота", async () => {
  const { state } = app;
  const rt = await chat("tg", null);
  const once = scheduleInput(
    { kind: "reminder", type: "once", task_title: "Кофе", text: "Пора", in_minutes: 5 },
    Date.now(),
  );
  const task = await message(rt, "local", () =>
    state.planner.create(state, rt, once, "chat", "desktop"),
  );
  expect(task.state).toBe("draft");
  const desktop = await chat();
  desktop.setAccess("ask");
  const local = await message(desktop, "local", () =>
    state.planner.create(state, desktop, { ...once, delivery: "telegram" }, "chat", "local"),
  );
  expect(local).toMatchObject({ origin: "local", state: "draft", delivery: "telegram" });
});

test("общий чат требует явного разрешения и отдельной версии, в закрытом режиме адаптер не вызывается", async () => {
  const rt = await chat();
  const { state } = app;
  const list = () => state.planner.telegram(state, rt.session, true).list();
  expect(list).toThrow();
  sharedAddress = sharedGrant;
  expect(() => state.planner.telegram(state, rt.session).list()).toThrow();
  expect(list()).toEqual([]);
  const native = await chat("native", rt.workdir);
  expect(() => state.planner.telegram(state, native.session, true).list()).toThrow();
  sharedAddress = { ...sharedGrant, id: "another" };
  expect(list).toThrow();
  adapter.resolve = () => owner;
  expect(list).toThrow();
  root.env.LUNA_PLUGIN_MODE = "local";
  resolutions = 0;
  adapter.resolve = () => {
    resolutions++;
    return sharedGrant;
  };
  expect(list).toThrow();
  expect(resolutions).toBe(0);
  expect(store().list().tasks).toEqual([]);
});

test("общий чат разделяет инструменты и права Telegram и локального full, даже при одном получателе", async () => {
  const rt = await chat();
  rt.setAccess("full");
  sharedAddress = sharedGrant;
  const { state } = app;
  const localHost = state.planner.management(state, rt.session, () => rt);
  const local = await message(rt, "local", () =>
    state.planner.create(state, rt, { ...input, delivery: "telegram" }, "chat"),
  );
  expect(local).toMatchObject({ origin: "local", state: "active", binding: owner });
  const { host, draft } = await sharedDraft(rt, { kind: "agent" });
  expect(draft).toMatchObject({
    origin: "telegram",
    access: "telegram",
    profile: "Telegram",
    state: "draft",
    delivery: "telegram",
    binding: sharedGrant,
  });
  expect(state.log.info(rt.id)?.meta).not.toHaveProperty("telegram");
  expect(host.list()).toEqual([draft]);
  const remove = { action: "delete" as const, revision: 1 };
  const review = { binding: undefined };
  await expect(host.change(local.id, remove)).rejects.toThrow();
  await message(rt, "telegram", async () => {
    expect(() => localHost.list()).toThrow();
    expect(() => state.planner.create(state, rt, input, "chat")).toThrow();
    await expect(localHost.change(local.id, remove, undefined)).rejects.toThrow();
    const tools = host.scheduleManagement;
    expect(tools.list()).toEqual([draft]);
    await expect(tools.change(local.id, remove, review)).rejects.toThrow();
    await expect(tools.change(draft.id, remove, undefined)).rejects.toThrow();
    const edit = { ...input, kind: "agent" as const, title: "Сводка", delivery: "both" as const };
    const binding = tools.reviewBinding(draft, edit);
    expect(binding).toMatchObject(sharedGrant);
    const updated = await tools.change(
      draft.id,
      { action: "edit", input: edit, revision: 1 },
      { binding },
    );
    expect(updated).toMatchObject({ state: "draft", title: "Сводка", binding: sharedGrant });
  });
  await message(rt, "local", async () => {
    expect(() => host.scheduleManagement.list()).toThrow();
    expect(() => host.scheduleTask(input, "local-turn", rt.session)).toThrow();
    expect(localHost.list()).toEqual([local]);
    await expect(localHost.change(draft.id, { ...remove, revision: 2 }, review)).rejects.toThrow();
  });
  expect(store().get(local.id)).toEqual(local);
  const task = await host.approve(draft.id, 2);
  if (!task) throw Error("missing task");
  expect(await runScheduled(state, task, rt.workdir, 100)).toMatchObject({ status: "skipped" });
  await expect(host.change(task.id, { action: "run", revision: task.revision })).rejects.toThrow();
  expect(
    (await post(`/planner/${task.id}`, { action: "run", revision: task.revision })).status,
  ).toBe(200);
  await state.planner.settled();
  expect(runs).toMatchObject([
    { shared: true, binding: sharedGrant, task: { access: "telegram" } },
  ]);
  expect(sent).toMatchObject([{ shared: true, binding: sharedGrant, text: "Ответ из Telegram." }]);
  expect(built).toEqual([]);
});

test("общий чат с локальным full не даёт агенту Telegram локальные задачи или запасной запуск", async () => {
  sharedAddress = sharedGrant;
  const { state } = app;
  const rt = await chat();
  rt.setAccess("full");
  const local = await create({ title: "Локальная задача" });
  const provider = new FakeProvider([
    FakeProvider.call("list_schedules", {}),
    FakeProvider.call("schedule_task", {
      kind: "agent",
      task_title: input.title,
      text: input.text,
      type: "once",
      in_seconds: 30,
    }),
    FakeProvider.text("Подтвердите"),
  ]);
  const agent = remoteAgent(
    state,
    rt.session,
    rt.workdir,
    {
      binding: owner.id,
      version: sharedGrant.version,
      project: rt.workdir,
      shared: true,
      access: "edit",
    },
    () => true,
    false,
    new RateGate(null),
    { provider, model: "fake" },
  );
  state.manager.start(agent, rt.session, "Составь отчёт через 30 секунд", {
    origin: "message",
    telegram: true,
  });
  await state.manager.wait(rt.id);
  await Promise.all(state.finishing);
  expect(provider.requests).toHaveLength(3);
  expect(JSON.stringify(provider.requests[1]?.messages)).not.toContain(local.id);
  const host = state.planner.telegram(state, rt.session, true);
  const [draft] = host.list();
  if (!draft) throw Error("missing draft");
  expect(draft).toMatchObject({
    state: "draft",
    kind: "agent",
    access: "telegram",
    binding: sharedGrant,
  });
  const task = await host.approve(draft.id, draft.revision);
  if (!task) throw Error("missing task");
  expect(await runScheduled(state, { ...task, origin: "local" }, rt.workdir, 100)).toMatchObject({
    status: "skipped",
  });
  delete adapter.run;
  expect(
    (await post(`/planner/${task.id}`, { action: "run", revision: task.revision })).status,
  ).toBe(409);
  sharedAddress = null;
  await tick(task);
  expect(store().get(task.id)).toMatchObject({ state: "paused", deliveryIssue: "revoked" });
  expect(built).toEqual([]);
  expect(runs).toEqual([]);
  expect(sent).toEqual([]);
});

test("общий чат после рестарта использует версию чатов для напоминания и повтора, отзыв оставляет проект", async () => {
  sharedAddress = sharedGrant;
  const rt = await chat();
  const { host, draft } = await sharedDraft(rt);
  const task = await host.approve(draft.id, draft.revision);
  if (!task) throw Error("missing reminder");
  await shutdown(app);
  open();
  adapter.send = async (target) => {
    sent.push(target);
    return target.attempt === 1 && target.shared ? "unknown" : "sent";
  };
  const run = await tick(task);
  if (!run) throw Error("missing reminder run");
  expect(app.state.manager.get(task.sessionId)).toMatchObject({
    telegram: true,
    scheduled: "reminder",
  });
  expect(run.deliveries).toMatchObject({ telegram: "unknown" });
  const path = `/planner/runs/${run.id}/retry`;
  sharedAddress = { ...sharedGrant, version: "chat-v2" };
  expect((await post(path, { attempt: 1 })).status).toBe(409);
  sharedAddress = sharedGrant;
  expect((await post(path, { attempt: 1 })).status).toBe(200);
  expect(sent).toMatchObject([
    { shared: true, binding: sharedGrant, attempt: 1 },
    { shared: true, binding: sharedGrant, attempt: 2 },
  ]);
  const local = await create({ delivery: "telegram" });
  expect(app.state.planner.revoke(app.state, sharedGrant)).toBe(1);
  sharedAddress = null;
  expect(store().get(task.id)).toMatchObject({ state: "paused", deliveryIssue: "revoked" });
  expect(store().get(local.id)).toEqual(local);
  expect((await tick(local))?.deliveries?.telegram).toBe("sent");
  expect(sent.at(-1)?.binding).toMatchObject(owner);
  expect(sent.at(-1)?.shared).not.toBe(true);
  expect(built).toEqual([]);
  expect(runs).toEqual([]);
});

test("общий чат не переносит черновик, запуск или ответ на новое разрешение чатов", async () => {
  sharedAddress = sharedGrant;
  const rt = await chat();
  const { host, draft } = await sharedDraft(rt, { kind: "agent" });
  const next = { ...sharedGrant, version: "chat-v2" };
  sharedAddress = next;
  const rebound = app.state.planner.telegram(app.state, rt.session, true);
  expect(rebound.list()).toEqual([]);
  await expect(rebound.approve(draft.id, 1)).rejects.toThrow();
  await expect(rebound.change(draft.id, { action: "delete", revision: 1 })).rejects.toThrow();
  await message(rt, "telegram", () => {
    expect(() => host.scheduleTask(input, "old", rt.session)).toThrow();
  });
  sharedAddress = sharedGrant;
  const task = await host.approve(draft.id, 1);
  if (!task) throw Error("missing task");
  adapter.run = async (target) => {
    runs.push(target);
    sharedAddress = next;
    return { status: "ok", detail: "Готово", text: "Не отправлять" };
  };
  expect(await tick(task)).toMatchObject({ status: "ok", deliveries: { telegram: "revoked" } });
  const stored = store().get(task.id);
  if (!stored) throw Error("missing task");
  expect(
    (
      await post(`/planner/${task.id}`, {
        action: "edit",
        revision: stored.revision,
        input: { ...input, delivery: "telegram", expectedBinding: owner.id },
      })
    ).status,
  ).toBe(409);
  await tick(stored);
  expect(store().get(task.id)).toMatchObject({ state: "paused", deliveryIssue: "revoked" });
  expect(sent).toEqual([]);
  expect(runs).toHaveLength(1);
  expect(built).toEqual([]);
});

test("поручение Telegram идёт только в ограниченный run, также при ручном запуске", async () => {
  const rt = await chat("tg", toAbsPath(root.tmp));
  const task = await create({ kind: "agent" }, "tg");
  const { state } = app;
  expect(await runScheduled(state, task, rt.workdir, 100)).toMatchObject({ status: "skipped" });
  expect(await runScheduled(state, { ...task, origin: "local" }, rt.workdir, 100)).toMatchObject({
    status: "skipped",
  });
  expect(
    (await post(`/planner/${task.id}`, { action: "run", revision: task.revision })).status,
  ).toBe(200);
  await state.planner.settled();
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({ sessionId: rt.id, timeoutMs: 3600000, binding: owner });
  expect(sent[0]?.text).toBe("Ответ из Telegram.");
  delete adapter.run;
  expect((await post("/sessions/tg/schedules", { ...input, kind: "agent" })).status).toBe(409);
  await tick(task);
  expect(runs).toHaveLength(1);
  expect(built).toEqual([]);
});

test("запрет проекта, смена версии или потеря доверия между выполнением и отправкой", async () => {
  const rt = await chat("tg", null);
  expect((await post("/sessions/tg/schedules", { ...input, kind: "agent" })).status).toBe(409);
  app.state.log.setMeta(rt.id, {
    telegram: { binding: owner.id, project: join(rt.workdir, "other") },
  });
  expect((await post("/sessions/tg/schedules", input)).status).toBe(409);
  app.state.log.setMeta(rt.id, { telegram: { binding: owner.id, project: rt.workdir } });
  const task = await create({ kind: "agent" }, "tg");
  adapter.run = async () => {
    allowed = false;
    return { status: "ok", detail: "Готово", text: "Не отправлять" };
  };
  expect(await tick(task)).toMatchObject({ status: "ok", deliveries: { telegram: "revoked" } });
  expect(sent).toHaveLength(0);
  allowed = true;
  address = { ...owner, version: 3 };
  await tick(store().get(task.id) as ScheduledTask);
  expect(store().get(task.id)?.state).toBe("paused");
  expect(built).toEqual([]);
});

test("частичная правка инструмента оставляет получателя, journal нельзя выбрать для напоминания", () => {
  const current = { ...input, delivery: "telegram" as const };
  expect(
    scheduleInput({ time: "11:20", type: "repeat", days: [1] }, Date.now(), current),
  ).toMatchObject({
    delivery: "telegram",
    notify: false,
  });
  expect(() => scheduleInput({ delivery: "journal" }, Date.now(), current)).toThrow();
});

test("внешний отчёт содержит только итог, без промежуточного текста и локального пути", async () => {
  await shutdown(app);
  const step = FakeProvider.call("list_schedules", {});
  step.content.unshift({ type: "text", text: "Промежуточные данные." });
  open([step, FakeProvider.text("Готово /tmp/project/report.txt")]);
  await chat();
  const task = await create({ kind: "agent", delivery: "telegram", notify: true });
  expect((await tick(task))?.deliveries?.telegram).toBe("sent");
  expect(sent[0]?.text).toBe("Готово [локальный путь]");
  expect(app.state.manager.get(task.sessionId)?.silent).toBe(true);
});

test("отзыв во время отправки закрывает повтор до и после перезапуска", async () => {
  await chat();
  const task = await create({ delivery: "both" });
  const entered = Promise.withResolvers<AbortSignal>();
  adapter.send = ({ signal }) => {
    entered.resolve(signal);
    return new Promise(() => {});
  };
  const result = tick(task);
  const signal = await entered.promise;
  expect(store().list().history[0]?.deliveries?.telegram).toBe("sending");
  app.state.planner.revoke(app.state, owner);
  expect(signal.aborted).toBe(true);
  const run = await result;
  if (!run) throw Error("missing run");
  expect(store().retryable(run.id, 1)).toBeNull();
  await shutdown(app);
  open();
  expect(store().retryable(run.id, 1)).toBeNull();
  expect(store().list().history).toMatchObject([
    { status: "ok", deliveries: { local: "sent", telegram: "revoked" } },
  ]);
  expect((await post(`/planner/runs/${run.id}/retry`, { attempt: 1 })).status).toBe(409);
});

test("отзыв завершает ожидание канала и не позволяет запустить локального агента", async () => {
  await chat("tg", toAbsPath(root.tmp));
  const task = await create({ kind: "agent" }, "tg");
  const entered = Promise.withResolvers<AbortSignal>();
  adapter.run = ({ signal }) => {
    entered.resolve(signal);
    return new Promise(() => {});
  };
  const result = tick(task);
  const signal = await entered.promise;
  app.state.planner.revoke(app.state, owner);
  expect(signal.aborted).toBe(true);
  expect(await result).toMatchObject({ status: "error", deliveries: { telegram: "revoked" } });
  expect(store().get(task.id)).toMatchObject({ state: "paused", running: false });
  expect(sent).toHaveLength(0);
  expect(built).toHaveLength(0);
});
