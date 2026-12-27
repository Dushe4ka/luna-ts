import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentManager,
  EventLog,
  FakeProvider,
  type RunStartOptions,
  type ScriptItem,
  toAbsPath,
} from "@luna/core";
import { type SessionStatusRow, userMessage } from "@luna/protocol";
import { closeJournals } from "../src/extensions/autoprofiles.ts";
import { makeSessionBuild, RuntimeRegistry } from "../src/server/runtime.ts";
import { INTERRUPTED, StatusHub } from "../src/server/status.ts";
import type { RunNotice } from "../src/session-state.ts";

let state: ReturnType<typeof open>;
let tmp: string;
let wd: string;
let id: string;
let provider: FakeProvider;

function open() {
  const env = {
    HOME: tmp,
    XDG_CONFIG_HOME: join(tmp, "config"),
    XDG_STATE_HOME: join(tmp, "state"),
    LUNA_DB: join(tmp, "luna.db"),
  };
  const log = new EventLog(env.LUNA_DB);
  const manager = new AgentManager();
  const runtimes = new RuntimeRegistry(
    makeSessionBuild({
      env,
      providerFactory: () => ({ name: "fake", stream: (request) => provider.stream(request) }),
    }),
    { env, log, manager },
  );
  const status = new StatusHub({ log, manager, runtimes, env, trustCheck: null });
  return { log, manager, runtimes, status };
}

async function close() {
  state.status.stop();
  await state.manager.shutdown();
  await state.runtimes.aclose();
  state.log.close();
  closeJournals();
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "turn-notice-"));
  wd = join(tmp, "project");
  mkdirSync(wd);
  state = open();
  id = state.log.create(toAbsPath(wd), { title: "Общий чат" });
  state.log.append(id, "user", { message: userMessage("Начало") });
});
afterEach(async () => {
  setSystemTime();
  await close();
  rmSync(tmp, { recursive: true, force: true });
});

async function restart() {
  await close();
  state = open();
  return state.status.snapshot().find((row) => row.id === id);
}

async function run(options: RunStartOptions, script: ScriptItem[] = [FakeProvider.text("Ответ")]) {
  provider = new FakeProvider(script);
  const { manager, runtimes, status } = state;
  const rt = await runtimes.get(id, wd);
  const { agent } = await rt.bundle();
  const rows: SessionStatusRow[] = [];
  const waiting: SessionStatusRow[] = [];
  let savedWhileWaiting: RunNotice | undefined;
  const off = status.subscribe((event) => {
    if (event.event === "session_status" && event.session.id === id) rows.push(event.session);
  });
  const unsubscribe = manager.subscribe(id, (event) => {
    if (event.event !== "approval_needed") return;
    savedWhileWaiting = runtimes.store.status(id)?.notice;
    waiting.push(...status.snapshot().filter((row) => row.id === id));
    for (const request of event.value.action_requests)
      rt.session.decide(request.call_id, { type: "reject" });
  });
  try {
    const info = manager.start(agent, rt.session, "Вопрос", options);
    await manager.wait(id);
    return { rows, info, waiting, savedWhileWaiting, row: status.row(id) };
  } finally {
    unsubscribe();
    off();
  }
}

const ask = () => [
  FakeProvider.call("write_file", { file_path: "test.txt", content: "тест" }),
  FakeProvider.text("Готово"),
];

test("в общем чате ожидание и итог зависят от отправителя конкретного хода", async () => {
  const phone = await run({ telegram: true }, ask());
  expect(phone.rows.map((row) => row.status)).toContain("waiting");
  expect(phone.waiting).toMatchObject([
    { status: "waiting", activeChannel: "telegram", silent: true, noticeRunId: phone.info.runId },
  ]);
  expect(phone.savedWhileWaiting).toEqual({ silent: true, noticeRunId: phone.info.runId });
  expect(phone.row?.status).toBe("done");
  expect(phone.row?.activeChannel).toBeUndefined();
  expect(phone.rows.every((row) => row.silent && row.noticeRunId === phone.info.runId)).toBe(true);
  expect(state.status.snapshot()).toMatchObject([
    {
      status: "done",
      silent: true,
      noticeRunId: phone.info.runId,
    },
  ]);
  const local = await run({}, ask());
  expect(local.rows.map((row) => row.status)).toContain("waiting");
  expect(local.waiting[0]?.silent).toBeUndefined();
  expect(local.savedWhileWaiting).toEqual({ noticeRunId: local.info.runId });
  expect(local.rows.every((row) => !row.silent && row.noticeRunId === local.info.runId)).toBe(true);
  expect(local.row?.status).toBe("done");
  expect(local.info.runId).not.toBe(phone.info.runId);
  const restored = await restart();
  expect(restored).toMatchObject({ status: "done", noticeRunId: local.info.runId });
  expect(restored?.silent).toBeUndefined();
  const again = await run({ telegram: true });
  expect(await restart()).toMatchObject({
    status: "done",
    silent: true,
    noticeRunId: again.info.runId,
  });
  expect([...state.log.dialoguePairs(id)].length).toBeGreaterThanOrEqual(3);
});

test("ошибка Telegram остаётся видимой после рестарта, локальная ошибка снова уведомляет", async () => {
  const phone = await run({ telegram: true, silent: true }, [[new Error("ошибка канала")]]);
  expect(phone.row).toMatchObject({ status: "error", silent: true });
  expect(await restart()).toMatchObject({
    status: "error",
    silent: true,
    noticeRunId: phone.info.runId,
  });
  state.status.seen(id);
  expect(state.status.row(id)?.status).toBe("idle");
  state.log.setMeta(id, { telegram: { binding: "phone" } });
  const local = await run({}, [[new Error("локальная ошибка")]]);
  expect(local.row?.status).toBe("error");
  expect(local.row?.silent).toBeUndefined();
  expect((await restart())?.silent).toBeUndefined();
});

test("сбой сервера до завершения хода сохраняет выбор уведомлений и сбрасывает его на следующем старте", async () => {
  const store = state.runtimes.store;
  store.markStarted(id, wd, 1, { noticeRunId: "phone", silent: true });
  expect(await restart()).toMatchObject({
    status: "error",
    error: INTERRUPTED,
    silent: true,
    noticeRunId: "phone",
  });
  state.runtimes.store.markStarted(id, wd, 2, { noticeRunId: "local" });
  const local = await restart();
  expect(local).toMatchObject({ status: "error", error: INTERRUPTED, noticeRunId: "local" });
  expect(local?.silent).toBeUndefined();
});

test("правка холста и перезапуск не меняют время завершения напоминания", async () => {
  const canvas = state.log.canvasStore();
  const doc = canvas.create(id, { title: "Отчёт", format: "markdown", content: "План" });
  const { info } = await run({ scheduled: "reminder", label: "Кофе", origin: "background" });
  if (info.finished === null) throw Error("Напоминание не завершено");
  setSystemTime(Date.now() + 60_000);
  canvas.action(id, { kind: "save", id: doc.id, version: doc.version, content: "Новый план" });
  const live = state.status.snapshot().find((row) => row.id === id);
  expect(live?.updated).toBeGreaterThan(info.finished);
  expect(live?.noticeFinishedAt).toBe(info.finished);
  expect(await restart()).toMatchObject({
    status: "done",
    scheduledTitle: "Кофе",
    noticeFinishedAt: info.finished,
    updated: live?.updated,
  });
  state.runtimes.store.markStarted(id, wd, Date.now() / 1000);
  expect((await restart())?.noticeFinishedAt).toBeUndefined();
});

for (const scheduled of ["reminder", "agent"] as const) {
  test(`явная локальная доставка ${scheduled} из Telegram сохраняется, тихая не даёт баннер`, async () => {
    const options = { scheduled, telegram: true, label: "Отчёт", origin: "background" };
    const local = await run({ ...options, silent: false });
    expect(local.row).toMatchObject({ status: "done", scheduledTitle: "Отчёт" });
    expect(local.row?.silent).toBeUndefined();
    const restored = await restart();
    expect(restored).toMatchObject({
      status: "done",
      scheduledTitle: "Отчёт",
      noticeRunId: local.info.runId,
      noticeFinishedAt: local.info.finished,
    });
    expect(!!restored?.reminder).toBe(scheduled === "reminder");
    const quiet = await run({ ...options, silent: true });
    expect(quiet.row?.silent).toBe(true);
    const snapshot = await restart();
    expect(snapshot?.silent).toBe(true);
    expect(snapshot?.noticeFinishedAt).toBeUndefined();
    expect(snapshot?.scheduledTitle).toBeUndefined();
    expect(snapshot?.reminder).toBeUndefined();
  });
}
