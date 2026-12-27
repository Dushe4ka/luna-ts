import { afterEach, expect, setSystemTime, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeProvider, type ScriptItem, Session, toAbsPath } from "@luna/core";
import { assistantMessage, emptyUsage, text } from "@luna/protocol";
import type { ChannelContext } from "../src/channels/context.ts";
import type { Button } from "../src/channels/menu.ts";
import { ChannelRoutes } from "../src/channels/routes.ts";
import { ChannelWork } from "../src/channels/work.ts";
import { shutdown } from "../src/server/app.ts";
import { cleanup, makeApp, makeEnv, settle, turn } from "./support/server.ts";

const binding = "owner";
const close: (() => Promise<void>)[] = [];
afterEach(async () => {
  setSystemTime();
  for (const finish of close.splice(0)) await finish();
});

const write = (name = "one.txt") =>
  FakeProvider.call("write_file", { file_path: name, content: "ok" }, "call");
const done = FakeProvider.text("Итог локального хода");

async function setup(script: ScriptItem[] = [write(), done], access: "read" | "edit" = "edit") {
  const { tmp, env } = makeEnv("channel-work-");
  const path = toAbsPath(join(tmp, "Orders"));
  mkdirSync(path);
  const providers = new Map<string, FakeProvider>();
  const app = makeApp({ ...env, LUNA_PLUGIN_MODE: "local" }, { default: script, providers });
  const { state } = app;
  const work = new ChannelWork(state);
  close.push(async () => {
    work.stop();
    await shutdown(app);
    cleanup(tmp);
  });
  const routes = new ChannelRoutes(state);
  routes.init(binding, "selected");
  routes.setControl(binding, "ask");
  const grant = (chats: boolean) => routes.configure(binding, [{ path, access, chats }]);
  grant(true);
  routes.select(binding, "1");
  const id = state.log.create(path, { title: "Заказы" });
  const scopeFor = (sid: string) => {
    const info = state.log.info(sid);
    return info ? routes.scope(binding, info) : null;
  };
  const scope = scopeFor(id);
  if (!scope?.shared) throw Error("Нет доступа к чату");
  const replies: {
    text: string;
    buttons: Button[];
    session?: string | undefined;
    thread?: number | undefined;
  }[] = [];
  const command = (line: string, extra: Partial<ChannelContext> = {}) => {
    const [name, ...args] = line.split(" ");
    return work.command({
      state,
      routes,
      binding,
      sessionId: id,
      control: "ask",
      scope,
      scopeFor,
      command: name ?? "",
      arg: args.join(" "),
      allowed: () => true,
      reply: (text, buttons = [], session) =>
        replies.push({ text, buttons, session, thread: extra.threadId }),
      ...extra,
    });
  };
  const last = () => replies.at(-1);
  const button = (prefix: string) => {
    const item = last()?.buttons.find((b) => b.data.startsWith(`${prefix} `));
    if (!item) throw Error(`Нет кнопки ${prefix} в ${JSON.stringify(last())}`);
    expect(Buffer.byteLength(item.data)).toBeLessThanOrEqual(64);
    return item.data;
  };
  const waiting = async (sid = id) => {
    await turn(app, sid, path, "Задача");
    expect(state.manager.get(sid)?.status).toBe("waiting");
  };
  const runtime = await state.runtimes.get(id, path);
  const finish = async () => {
    await state.manager.wait(id);
    await settle(app);
  };
  return {
    state,
    work,
    path,
    id,
    grant,
    waiting,
    command,
    last,
    button,
    replies,
    runtime,
    providers,
    finish,
    scopeFor,
    routes,
  };
}

test("только локальные запуски в разрешённых чатах, тема ограничена своим чатом", async () => {
  const f = await setup();
  expect(await f.command("/status")).toBe(false);
  expect(await f.command("/stop")).toBe(false);
  expect(await f.command("/yes x")).toBe(false);
  expect(await f.command("/no x")).toBe(false);
  await f.waiting();
  const other = f.state.log.create(f.path, { title: "Второй" });
  await f.waiting(other);
  expect(await f.command("/tasks")).toBe(true);
  expect(f.last()?.text).toContain("Второй");
  expect(f.last()?.text).toContain("Заказы");
  expect(f.last()?.text).not.toContain(f.path);
  const status = f.last()?.buttons.find((b) => b.label.includes("Второй"))?.data;
  if (!status) throw Error("no target");
  await f.command(status);
  await f.command(f.button("/open"));
  expect(f.routes.current(binding)).toBe(other);
  await f.command("/tasks", { threadId: 7 });
  expect(f.last()?.text).not.toContain("Второй");
  expect(await f.command("/stop 12")).toBe(false);
  expect(await f.command("/status")).toBe(true);
  expect(f.last()?.text).toContain("one.txt");
  expect(f.last()?.session).toBe(f.id);
  expect(f.state.manager.get(f.id)?.status).toBe("waiting");
});

test("решение относится к одному вызову, старые кнопки не действуют на следующий запуск с тем же call_id", async () => {
  const f = await setup([write(), done, write("two.txt"), done]);
  await f.waiting();
  await f.command("/status");
  const approve = f.button("/approve");
  await f.command("/status");
  const stale = f.button("/approve");
  await f.command(approve, { threadId: 9 });
  expect(f.runtime.session.pendingApprovals()).toEqual(["call"]);
  await f.command(approve);
  await f.finish();
  expect(existsSync(join(f.path, "one.txt"))).toBe(true);
  await f.waiting();
  await f.command(stale);
  await f.command(approve);
  expect(f.runtime.session.pendingApprovals()).toEqual(["call"]);
  await f.command("/status");
  await f.command(f.button("/reject"));
  await f.finish();
  expect(existsSync(join(f.path, "two.txt"))).toBe(false);
});

test("ask подтверждает уточнение и остановку, full останавливает только выбранный запуск", async () => {
  const f = await setup([write(), done, write(), done]);
  await f.waiting();
  await f.command("/steer Учти остатки");
  expect(f.runtime.session.hasQueuedInput).toBe(false);
  await f.command(f.button("/approve"));
  await f.command("/stop");
  const stop = f.button("/approve");
  await f.command("/status");
  await f.command(f.button("/reject"));
  await f.finish();
  expect(JSON.stringify(f.providers.get(f.id)?.requests.at(-1)?.messages)).toContain(
    "Учти остатки",
  );
  await f.waiting();
  await f.command(stop);
  expect(f.state.manager.get(f.id)?.status).toBe("waiting");
  await f.command("/stop", { control: "full" });
  await f.finish();
  expect(f.state.manager.get(f.id)?.status).toBe("cancelled");
});

test("подписка в теме однократная, без промежуточных ответов и влияния на наблюдателей Desktop", async () => {
  const first = assistantMessage([text("Черновик"), ...write().content]);
  const f = await setup([first, done]);
  await f.waiting();
  const topic = { threadId: 5 };
  await f.command("/watch", topic);
  await f.command("/watch", topic);
  expect(f.state.manager.hasListeners(f.id)).toBe(false);
  await f.command("/unwatch", { threadId: 6 });
  const count = f.replies.length;
  f.runtime.session.decide("call", { type: "reject" });
  await f.finish();
  expect(f.replies).toHaveLength(count + 1);
  expect(f.last()).toMatchObject({ thread: 5, session: f.id });
  expect(f.last()?.text).toContain("Итог локального хода");
  expect(f.last()?.text).not.toContain("Черновик");
});

for (const action of ["unwatch", "stop", "revoke", "closed"]) {
  test(`подписка не пересылает результат после ${action}`, async () => {
    const f = await setup();
    await f.waiting();
    let allowed = true;
    await f.command("/watch", { allowed: () => allowed });
    if (action === "unwatch") await f.command("/unwatch");
    if (action === "stop") f.work.stop();
    if (action === "closed") allowed = false;
    if (action === "revoke") {
      f.grant(false);
      f.grant(true);
    }
    const count = f.replies.length;
    f.runtime.session.decide("call", { type: "reject" });
    await f.finish();
    expect(f.replies).toHaveLength(count);
  });
}

test("read разрешает просмотр, но не подтверждение, остановку и уточнение даже при full", async () => {
  const f = await setup(undefined, "read");
  await f.waiting();
  const full = { control: "full" as const };
  await f.command("/status", full);
  expect(f.last()?.buttons.some((b) => b.data.startsWith("/approve "))).toBe(false);
  await f.command("/stop", full);
  await f.command("/steer Нет", full);
  expect(f.runtime.session.hasQueuedInput).toBe(false);
  expect(f.state.manager.get(f.id)?.status).toBe("waiting");
  await f.command("/watch", full);
  f.runtime.session.decide("call", { type: "reject" });
  await f.finish();
  expect(f.last()?.text).toContain("Итог локального хода");
});

test("кнопка не переносится на повторный вызов с тем же call_id внутри хода", async () => {
  const f = await setup([write(), write("two.txt"), done]);
  await f.waiting();
  await f.command("/status");
  const stale = f.button("/approve");
  const next = Promise.withResolvers<void>();
  const unsubscribe = f.state.manager.subscribe(f.id, (e) => {
    if (e.event === "approval_needed") next.resolve();
  });
  try {
    await f.command("/watch");
    f.runtime.session.decide("call", { type: "reject" });
    await next.promise;
    expect(f.last()?.text).toContain("two.txt");
    const reject = f.button("/reject");
    await f.command(stale);
    expect(f.runtime.session.pendingApprovals()).toEqual(["call"]);
    await f.command(reject);
    await f.finish();
    expect(existsSync(join(f.path, "two.txt"))).toBe(false);
  } finally {
    unsubscribe();
  }
});

test("истекшее решение и кнопка после отзыва полномочий ничего не меняют", async () => {
  const f = await setup();
  await f.waiting();
  await f.command("/status");
  const approve = f.button("/approve");
  setSystemTime(Date.now() + 121000);
  await f.command(approve);
  expect(f.runtime.session.pendingApprovals()).toEqual(["call"]);
  let allowed = true;
  await f.command("/status", { allowed: () => allowed });
  const reject = f.button("/reject");
  allowed = false;
  await f.command(reject);
  expect(f.runtime.session.pendingApprovals()).toEqual(["call"]);
  const count = f.replies.length;
  await f.command("/stop", { control: "full", allowed: () => false });
  expect(f.replies).toHaveLength(count);
  expect(f.state.manager.get(f.id)?.status).toBe("waiting");
});

test("уточнение отменённого хода не переходит в следующий и не стирает очередь компьютера", async () => {
  const f = await setup();
  await f.waiting();
  await f.command("/steer Проверь адрес", { control: "full" });
  expect(f.runtime.session.hasQueuedInput).toBe(true);
  f.runtime.session.queue("Локальный вопрос");
  await f.command("/stop", { control: "full" });
  await f.finish();
  expect(f.runtime.session.drainQueue()).toEqual(["Локальный вопрос"]);
});

test("revoke снимает только свои уточнения, подписки и кнопки до продолжения хода", async () => {
  const f = await setup();
  await f.waiting();
  await f.command("/watch");
  await f.command("/status");
  const approve = f.button("/approve");
  await f.command("/steer Отозванное уточнение", { control: "full" });
  f.runtime.session.queue("С компьютера");
  f.work.revoke("other");
  expect(f.runtime.session.hasQueuedInput).toBe(true);
  f.grant(false);
  f.work.revoke(binding);
  f.grant(true);
  const scope = f.scopeFor(f.id);
  if (!scope) throw Error("Нет доступа");
  await f.command(approve, { scope });
  expect(f.runtime.session.pendingApprovals()).toEqual(["call"]);
  const count = f.replies.length;
  f.runtime.session.decide("call", { type: "reject" });
  await f.finish();
  const messages = JSON.stringify(f.providers.get(f.id)?.requests.at(-1)?.messages);
  expect(messages).toContain("С компьютера");
  expect(messages).not.toContain("Отозванное уточнение");
  expect(f.replies).toHaveLength(count);
});

test("кнопка отписывает исходный запуск после смены чата только в той же теме", async () => {
  const f = await setup();
  await f.waiting();
  await f.command("/watch");
  const off = f.button("/unwatch");
  await f.command("/watch", { threadId: 5 });
  await f.command(off, { threadId: 5 });
  const sessionId = f.state.log.create(f.path, { title: "Другой" });
  const scope = f.scopeFor(sessionId);
  if (!scope) throw Error("Нет доступа");
  await f.command(off, { sessionId, scope });
  expect(f.last()?.session).toBe(f.id);
  expect(f.last()?.text).toContain("не придёт");
  const count = f.replies.length;
  f.runtime.session.decide("call", { type: "reject" });
  await f.finish();
  expect(f.replies.slice(count).map((reply) => reply.thread)).toEqual([5]);
});

test("подписка показывает второе решение в одной пачке без смены waiting", async () => {
  const second = FakeProvider.call("write_file", { file_path: "two.txt", content: "ok" }, "two");
  const f = await setup([assistantMessage([...write().content, ...second.content]), done]);
  await f.waiting();
  await f.command("/watch");
  const next = Promise.withResolvers<void>();
  const off = f.state.manager.subscribe(f.id, (e) => {
    if (e.event === "approval_needed") next.resolve();
  });
  try {
    f.runtime.session.decide("call", { type: "approve" });
    await next.promise;
    expect(f.last()?.text).toContain("two.txt");
    expect(f.last()?.text).not.toContain("one.txt");
    await f.command(f.button("/reject"));
    await f.finish();
    expect(existsSync(join(f.path, "two.txt"))).toBe(false);
    expect(f.replies.filter((item) => item.text.includes("two.txt"))).toHaveLength(1);
  } finally {
    off();
  }
  expect(f.state.manager.hasListeners(f.id)).toBe(false);
});

test("фоновая задача после завершения родителя видна в /tasks, решение привязано к событию", async () => {
  const f = await setup();
  await f.waiting();
  f.runtime.session.decide("call", { type: "reject" });
  await f.finish();
  const { session, background } = f.runtime;
  const child = Session.open(f.state.log, f.state.log.create(f.path, { parentId: f.id }));
  session.adopt(child);
  const gate = Promise.withResolvers<string>();
  const handle = background.start("Инвентаризация", () => gate.promise, { session });
  const ask = (description: string) => {
    const answer = child.expectDecision("same");
    session.notify({
      event: "approval_needed",
      value: {
        action_requests: [
          { call_id: `${child.id}:same`, name: "write_file", args: {}, description },
        ],
      },
    });
    return answer;
  };
  try {
    const first = ask("Записать one.txt");
    expect(await f.command("/tasks")).toBe(true);
    expect(f.last()?.text).toContain("Ждёт решения");
    await f.command(f.button("/status"));
    expect(f.last()?.text).toContain("Инвентаризация");
    expect(f.last()?.text).toContain("one.txt");
    const stale = f.button("/approve");
    child.decide("same", { type: "reject" });
    await first;
    const second = ask("Записать two.txt");
    await f.command(stale);
    expect(child.pendingApprovals()).toEqual(["same"]);
    await f.command("/status");
    expect(f.last()?.text).toContain("two.txt");
    expect(f.last()?.text).not.toContain("Итог локального хода");
    await f.command(f.button("/approve"));
    expect((await second).type).toBe("approve");
    expect(f.runtime.pendingOutOfTurn()).toEqual([]);
  } finally {
    session.release(child);
    gate.resolve("Готово");
    await background.wait(handle);
  }
});

test("нативный чат теряет старые решения и подписку после отзыва и возврата истории", async () => {
  const f = await setup();
  const id = f.routes.current(binding);
  if (!id) throw Error("Нет чата бота");
  const scope = f.scopeFor(id);
  if (!scope?.history || scope.shared) throw Error("Нет доступа к истории");
  const ctx = { sessionId: id, scope };
  await f.waiting(id);
  await f.command("/watch", ctx);
  await f.command("/status", ctx);
  const approve = f.button("/approve");
  f.grant(false);
  f.grant(true);
  await f.command(approve, ctx);
  const session = f.state.runtimes.peek(id)?.session;
  expect(session?.pendingApprovals()).toEqual(["call"]);
  const count = f.replies.length;
  session?.decide("call", { type: "reject" });
  await f.state.manager.wait(id);
  expect(f.replies).toHaveLength(count);
});

test("/status показывает итог до отмены хода в истории и уступает очереди Telegram", async () => {
  const f = await setup();
  await f.waiting();
  f.runtime.session.decide("call", { type: "reject" });
  await f.finish();
  expect(await f.command("/status")).toBe(true);
  expect(f.last()?.text).toContain("Итог локального хода");
  const jobs = f.state.log.channels();
  jobs.enqueue(binding, "next", f.id, Date.now(), "С телефона", f.scopeFor(f.id)?.version);
  expect(await f.command("/status")).toBe(false);
  expect(await f.command("/stop")).toBe(false);
  const start = f.state.manager.events(f.id).find((e) => e.event === "turn_started");
  if (!start) throw Error("Нет начала хода");
  f.state.log.append(f.id, "rewound", { turn_id: start.turn_id });
  expect(await f.command("/status", { threadId: 12 })).toBe(false);
});

test("нельзя отправить в тему промежуточный текст или локальный путь", async () => {
  const f = await setup([write(), FakeProvider.text("Ответ в /home/example/projects/report")]);
  await f.waiting();
  await f.command("/watch", { threadId: 7 });
  f.runtime.session.decide("call", { type: "reject" });
  await f.finish();
  expect(f.last()?.text).toContain("Завершено");
  expect(f.last()?.text).not.toContain("/home/");
});

test("запуск из Telegram и поручение планировщика остаются у своих обработчиков", async () => {
  const f = await setup();
  for (const opts of [{ telegram: true }, { scheduled: "agent" as const }]) {
    const hold = Promise.withResolvers<void>();
    f.state.manager.start(
      {
        async *run() {
          await hold.promise;
          yield { event: "cancelled" };
        },
      },
      f.runtime.session,
      "Тест",
      opts,
    );
    try {
      for (const cmd of ["/status", "/stop", "/tasks"]) expect(await f.command(cmd)).toBe(false);
      await f.command("/watch");
      await f.command("/steer Нет", { control: "full" });
      expect(f.runtime.session.hasQueuedInput).toBe(false);
    } finally {
      hold.resolve();
      await f.finish();
    }
  }
});

test("уточнение во время финального текста доходит до агента в том же запуске", async () => {
  const f = await setup([FakeProvider.text("Начальный итог"), done]);
  const bundle = await f.runtime.bundle();
  let submitted: Promise<boolean> | undefined;
  const off = f.state.manager.subscribe(f.id, (e) => {
    if (!submitted && e.event === "text_delta")
      submitted = f.command("/steer Учти возвраты", { control: "full" });
  });
  try {
    f.state.manager.start(bundle.agent, f.runtime.session, "Итог");
    await f.finish();
    expect(await submitted).toBe(true);
    const calls = f.providers.get(f.id)?.requests;
    expect(calls).toHaveLength(2);
    expect(JSON.stringify(calls?.[1]?.messages)).toContain("Учти возвраты");
    expect(f.runtime.session.hasQueuedInput).toBe(false);
  } finally {
    off();
  }
});

function actor(f: Awaited<ReturnType<typeof setup>>, id = "one") {
  const calls: string[] = [];
  const run = {
    id,
    sessionId: f.id,
    parentId: null,
    childId: null,
    callId: null,
    name: "Сверка",
    dynamic: false,
    background: true,
    status: "running" as const,
    createdAt: 1,
    startedAt: 2,
    endedAt: null,
    steps: 2,
    maxSteps: 9,
  };
  f.runtime.activity.observe(run, () => calls.push("stop"), {
    messages: [
      { role: "activity", text: "private trace" },
      { role: "task", text: "api_key=HIDDEN" },
      { role: "assistant", text: "Сверил отчёт" },
    ],
    canSend: true,
    send(text) {
      calls.push(text);
      return true;
    },
  });
  return {
    calls,
    finish: () => f.runtime.activity.observe({ ...run, status: "done", endedAt: 3 }, () => {}),
  };
}

test("/agent сохраняет фонового исполнителя после окончания ответа Telegram", async () => {
  const f = await setup();
  const hold = Promise.withResolvers<void>();
  f.state.manager.start(
    {
      async *run() {
        await hold.promise;
        yield { event: "text_delta", text: "Ответ" };
        yield { event: "turn_done", usage: emptyUsage(), cost: null, stop_reason: "end" };
      },
    },
    f.runtime.session,
    "Задача",
    { telegram: true },
  );
  const background = actor(f);
  try {
    await f.command("/agent 1", { channelRun: "other" });
    expect(f.last()?.text).not.toContain("Сверил отчёт");
    await f.command("/agent 1", { channelRun: f.state.manager.get(f.id)?.runId });
    expect(f.last()?.text).toContain("Сверил отчёт");
  } finally {
    hold.resolve();
    await f.finish();
  }
  expect(f.state.manager.get(f.id)?.status).toBe("done");
  await f.command("/agent");
  expect(f.last()?.text).toContain("Сверка");
  await f.command("/agent 1");
  expect(f.last()?.text).toContain("Сверил отчёт");
  await f.command("/agent 1 Проверь итоги");
  await f.command(f.button("/approve"));
  expect(background.calls).toEqual(["Проверь итоги"]);
  await f.command("/agent 1 stop");
  await f.command(f.button("/approve"));
  expect(background.calls).toEqual(["Проверь итоги", "stop"]);
  expect(await f.command("/status")).toBe(false);
});

test("/agent показывает публичную переписку и подтверждает действие для одного исполнителя", async () => {
  const f = await setup();
  const a = actor(f);
  const b = actor(f, "two");
  await f.command("/agent");
  expect(f.last()?.text).toContain("№2");
  await f.command("/agent 2");
  expect(f.last()?.text).toContain("Сверил отчёт");
  expect(f.last()?.text).not.toMatch(/HIDDEN|private trace/);
  await f.command("/agent 2 Учти  возвраты\nза май");
  const approve = f.button("/approve");
  expect(approve).not.toContain("возвраты");
  expect(b.calls).toEqual([]);
  await f.command(approve, { threadId: 7 });
  expect(b.calls).toEqual([]);
  await f.command(approve);
  await f.command(approve);
  expect(b.calls).toEqual(["Учти  возвраты\nза май"]);
  await f.command("/agent 1 stop");
  await f.command(f.button("/reject"));
  expect(a.calls).toEqual([]);
  await f.command("/agent 2 stop");
  a.finish();
  await f.command(f.button("/approve"));
  expect(b.calls.at(-1)).toBe("stop");
  expect(a.calls).toEqual([]);
});

test("/agent не переносит подтверждение после завершения, смены режима или отзыва", async () => {
  const f = await setup();
  const a = actor(f);
  await f.command("/agent 1 stop");
  const cancel = f.button("/approve");
  a.finish();
  const b = actor(f, "two");
  await f.command(cancel);
  await f.command("/agent 2 stop");
  f.runtime.setAccess("full");
  await f.command(f.button("/approve"));
  await f.command("/agent 2 stop");
  f.grant(false);
  await f.command(f.button("/approve"));
  expect(a.calls).toEqual([]);
  expect(b.calls).toEqual([]);
});

test("/agent запрещает управление при чтении и не пересылает секреты", async () => {
  const f = await setup([], "read");
  actor(f);
  await f.command("/agent 1", { control: "full" });
  expect(f.last()?.text).not.toContain("stop");
  await f.command("/agent 1 stop", { control: "full" });
  expect(f.last()?.buttons).toEqual([]);
  const g = await setup();
  actor(g);
  await g.command("/agent 1 api_key=HIDDEN");
  expect(JSON.stringify(g.last())).not.toContain("HIDDEN");
  expect(g.last()?.buttons).toEqual([]);
});
