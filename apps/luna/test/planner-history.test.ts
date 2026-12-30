import { afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeProvider, type FetchLike, type ScriptItem, toAbsPath } from "@luna/core";
import { assistantMessage, type ScheduledTask, text, userMessage } from "@luna/protocol";
import { ChannelRoutes } from "../src/channels/routes.ts";
import { TelegramStore } from "../src/channels/telegram-store.ts";
import { createApp, shutdown } from "../src/server/app.ts";
import { makeSessionBuild } from "../src/server/runtime.ts";
import { cleanup, makeEnv } from "./support/server.ts";

const binding = "a".repeat(48);
const close: (() => Promise<void>)[] = [];
afterEach(async () => {
  setSystemTime();
  for (const finish of close.splice(0)) await finish();
});

function schedule(title: string, kind: "agent" | "reminder" = "reminder", text = title) {
  return FakeProvider.call(
    "schedule_task",
    {
      kind,
      task_title: title,
      text,
      type: "once",
      in_seconds: 60,
    },
    title,
  );
}

// Реальные шлюз, агент, планировщик и журналы. Ни одного HTTP-запроса.
async function setup(script: ScriptItem[], personal = false) {
  const { tmp, env } = makeEnv("planner-history-");
  const folder = join(tmp, "Project");
  mkdirSync(folder);
  const path = toAbsPath(folder);
  const provider = new FakeProvider(script);
  const sent: string[] = [];
  // Имитируем секунду между отправками без реального ожидания Telegram.
  let sendAdvance = 0;
  let ready = Promise.withResolvers<void>();
  const fetch: FetchLike = async (url, init) => {
    const method = new URL(url).pathname.split("/").at(-1);
    const ok = (result: unknown) => Response.json({ ok: true, result });
    if (method === "getMe") return ok({ id: 123, is_bot: true, username: "luna_test_bot" });
    if (method === "getWebhookInfo") return ok({ url: "" });
    if (method === "getUpdates") {
      ready.resolve();
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(Error("stopped")), { once: true });
      });
    }
    if (method === "sendMessage") {
      sendAdvance += 1_000;
      sent.push(JSON.parse(String(init.body)).text);
      return ok({ message_id: sent.length + 1 });
    }
    return ok(true);
  };
  const storage = TelegramStore.open(env, true);
  if (!storage) throw Error("Missing test store");
  try {
    storage.save({
      id: 123,
      token: "123:fake_test_token",
      bot: "luna_test_bot",
      enabled: true,
      owner: { id: 777, account: "777", binding, startMessage: 1 },
    });
  } finally {
    storage.close();
  }
  const open = () =>
    createApp({
      env,
      token: "local",
      trustCheck: () => true,
      build: makeSessionBuild({
        env,
        providerFactory: () => {
          throw Error("Local agent forbidden");
        },
      }),
      channels: {
        fetch,
        sendClock: () => performance.now() + sendAdvance,
        model: { provider, model: "fake" },
      },
    });
  let app = open();
  close.push(async () => {
    await shutdown(app);
    cleanup(tmp);
  });
  const routes = new ChannelRoutes(app.state);
  routes.init(binding);
  // Этот набор проверяет изолированного агента без локального провайдера.
  routes.setControl(binding, "limited");
  const projects = (chats: boolean) => [{ path, access: "edit" as const, chats }];
  if (!personal) {
    routes.configure(binding, projects(true));
    routes.select(binding, "Project");
  }
  const grant = routes.selected(binding)?.grant;
  if (!grant?.chatVersion) throw Error("Missing chat permission");
  app.state.channels.start();
  await ready.promise;
  let index = 0;
  async function send(body: string, threadId?: number) {
    setSystemTime(Date.now() + 1500);
    await app.state.channels.receive({
      binding,
      id: `message-${++index}`,
      ...(threadId && { threadId }),
      text: body,
      at: Date.now(),
    });
    await app.state.channels.settled();
    return sent.at(-1);
  }
  async function restart() {
    await shutdown(app);
    ready = Promise.withResolvers<void>();
    app = open();
    app.state.channels.start();
    await ready.promise;
  }
  const task = (title: string) => {
    const found = app.state.log
      .planner()
      .list()
      .tasks.find((t) => t.title === title);
    if (!found) throw Error(`Missing task ${title}`);
    return found;
  };
  const history = (id: string) => {
    const { log } = app.state;
    log.append(id, "turn_started", { turn_id: "desktop" });
    log.append(id, "user", { message: userMessage("Desktop") });
    log.append(id, "assistant", { message: assistantMessage([text("Данные компьютера")]) });
    log.append(id, "turn_done", { turn_id: "desktop" });
  };
  const access = (chats: boolean) =>
    app.state.channels.change({
      action: "projects",
      binding,
      projectMode: personal && chats ? "all" : "selected",
      projects: personal ? [] : projects(chats),
    });
  const approve = async (t: ScheduledTask) => {
    await app.state.planner.change(app.state, t.id, { action: "approve", revision: t.revision });
    return task(t.title);
  };
  return {
    get state() {
      return app.state;
    },
    sent,
    send,
    task,
    approve,
    restart,
    grant,
    history,
    provider,
    access,
    routes,
    projects,
  };
}

test("отзыв истории скрывает зависимый черновик и останавливает поручение, сохраняя независимое напоминание", async () => {
  const f = await setup([
    schedule("Телефон"),
    FakeProvider.text("Первое"),
    schedule("Закрытый", "agent"),
    schedule("Отчёт", "agent"),
    FakeProvider.text("Второе"),
    FakeProvider.call("list_schedules", {}),
    FakeProvider.text("Список"),
  ]);
  await f.send("Телефон");
  const phone = f.task("Телефон");
  expect(phone.binding?.historyVersion).toBeUndefined();
  f.history(phone.sessionId);
  await f.send("Задачи с историей");
  expect(JSON.stringify(f.provider.requests[2]?.messages)).toContain("Данные компьютера");
  const draft = f.task("Закрытый");
  const active = await f.approve(f.task("Отчёт"));
  await f.access(false);
  expect(f.task("Закрытый").deliveryIssue).toBe("revoked");
  expect(f.task("Отчёт")).toMatchObject({
    state: "paused",
    deliveryIssue: "revoked",
    nextAt: null,
  });
  for (const t of [draft, active])
    expect(t.binding).toMatchObject({
      version: f.grant.version,
      historyVersion: f.grant.chatVersion,
    });
  expect(f.task("Телефон")).toEqual(phone);
  const menu = await f.send("/planner");
  expect(menu).toContain("Телефон");
  expect(menu).not.toMatch(/Закрытый|Отчёт/);
  expect(await f.send(`/confirm ${draft.id}.${draft.revision}`)).toContain("устарел");
  await f.restart();
  await f.access(true);
  const rt = await f.state.runtimes.get(phone.sessionId, f.grant.path);
  const host = f.state.planner.telegram(f.state, rt.session);
  expect(host.list()).toEqual([phone]);
  await expect(host.approve(draft.id, f.task("Закрытый").revision)).rejects.toThrow();
  await expect(
    host.change(active.id, { action: "resume", revision: f.task("Отчёт").revision }),
  ).rejects.toThrow();
  await f.access(false);
  await f.send("Список");
  const request = JSON.stringify(f.provider.requests.at(-1)?.messages);
  expect(request).toContain(phone.id);
  expect(request).not.toContain(draft.id);
  expect(phone.state).toBe("active");
  f.state.planner.tick(f.state, phone.nextAt ?? 0);
  await f.state.planner.settled();
  expect(f.sent.at(-1)).toContain("Телефон");
}, 15000);

test("после свёртки list_schedules привязывает ответ и копию к истории до возврата текста модели", async () => {
  const secret = "Данные компьютера";
  const f = await setup([
    schedule("Исходное", "reminder", secret),
    FakeProvider.text("Готово"),
    schedule("До списка"),
    FakeProvider.call("list_schedules", {}),
    schedule("Копия", "reminder", secret),
    FakeProvider.text("Ответ по списку"),
  ]);
  const id = f.routes.current(binding);
  if (!id) throw Error("No native chat");
  f.history(id);
  await f.send("Сохрани");
  const { log } = f.state;
  const cutoff = log.records(id).at(-1)?.seq;
  log.append(id, "compacted", { upto_seq: cutoff, summary: "Сводка" });
  expect([...log.dialoguePairs(id)]).toEqual([]);
  await f.send("Создай напоминание, затем прочти расписания и сделай копию");
  expect(JSON.stringify(f.provider.requests[3]?.messages)).not.toContain(secret);
  expect(JSON.stringify(f.provider.requests[4]?.messages)).toContain(secret);
  expect(f.task("До списка").binding?.historyVersion).toBeUndefined();
  const copy = f.task("Копия");
  expect(copy.binding?.historyVersion).toBe(f.grant.chatVersion);
  expect(log.channels().standalone(binding, id, copy.turnId)).toBe(false);
  expect(log.channels().latest(binding, id)?.result).toContain("Ответ по списку");
  if (!copy.turnId) throw Error("Missing turn");
  expect(log.channels().bindHistory(binding, copy.turnId, "another")).toBe(false);
  await f.access(false);
  expect(log.channels().latest(binding, id)).toMatchObject({ state: "revoked", result: "" });
  expect(log.channels().bindHistory(binding, copy.turnId, "another")).toBe(false);
  expect(f.task("До списка").deliveryIssue).toBeUndefined();
  for (const title of ["Исходное", "Копия"]) expect(f.task(title).deliveryIssue).toBe("revoked");
  await f.restart();
  expect(await f.send("/planner")).not.toMatch(/Копия|Исходное|Данные компьютера/);
  expect(await f.send("/history")).not.toContain("Ответ по списку");
  await expect(f.approve(f.task("Копия"))).rejects.toThrow();
  const allowed = f.task("До списка");
  expect(allowed.state).toBe("active");
  const count = f.sent.length;
  f.state.planner.tick(f.state, allowed.nextAt ?? 0);
  await f.state.planner.settled();
  expect(f.sent.slice(count)).toHaveLength(1);
  expect(f.sent.at(-1)).toContain("До списка");
});

test("листая расписания, модель не читает историю с пропущенной страницы", async () => {
  const f = await setup([
    schedule("Телефон"),
    FakeProvider.text("Готово"),
    schedule("Закрытый"),
    FakeProvider.text("Сохранено"),
    FakeProvider.call("list_schedules", { offset: 1 }),
    schedule("Вторая копия"),
    FakeProvider.text("Создано"),
  ]);
  await f.send("Телефон");
  const id = f.routes.current(binding);
  if (!id) throw Error("No native chat");
  f.history(id);
  await f.send("Сохрани");
  expect(f.task("Закрытый").binding?.historyVersion).toBe(f.grant.chatVersion);
  const { log } = f.state;
  log.append(id, "compacted", { upto_seq: log.records(id).at(-1)?.seq, summary: "Сводка" });
  await f.send("Скопируй напоминание со второй страницы");
  const page = JSON.stringify(f.provider.requests[5]?.messages);
  expect(page).toContain("Телефон");
  expect(page).not.toContain("Закрытый");
  expect(f.task("Вторая копия").binding?.historyVersion).toBeUndefined();
  await f.access(false);
  expect(f.task("Вторая копия").state).toBe("active");
});

test("Desktop Личное допускает напоминание, но не черновик agent и не смену типа", async () => {
  const f = await setup(
    [schedule("Нельзя", "agent"), schedule("Можно"), FakeProvider.text("Готово")],
    true,
  );
  const id = f.state.log.create(toAbsPath(f.grant.path), { title: "Личное" });
  f.history(id);
  expect(
    f.routes.choose(binding, `${f.grant.chatVersion?.replaceAll("-", "")}.${id}`),
  ).toBeTruthy();
  await f.send("Добавь");
  expect(
    f.state.log
      .planner()
      .forSession(id)
      .map((t) => t.title),
  ).toEqual(["Можно"]);
  expect(JSON.stringify(f.provider.requests[1]?.messages)).toContain("разрешённый проект");
  const task = f.task("Можно");
  await expect(
    f.state.planner.change(f.state, task.id, {
      action: "edit",
      revision: task.revision,
      input: {
        kind: "agent",
        title: "Поручение",
        text: "Сделай",
        zone: task.zone,
        rule: task.rule,
        miss: task.miss,
        notify: false,
      },
    }),
  ).rejects.toThrow("разрешённый проект");
  expect(f.task("Можно").state).toBe("active");
});

test("отзыв на ходу после schedule_task останавливает активное напоминание до ответа", async () => {
  const f = await setup([schedule("Не показывать"), FakeProvider.text("Ответ")], true);
  const id = f.routes.current(binding);
  if (!id) throw Error("No native chat");
  f.history(id);
  const blocked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const stream = f.provider.stream.bind(f.provider);
  f.provider.stream = async function* (request) {
    if (f.provider.requests.length === 1) {
      blocked.resolve();
      await release.promise;
    }
    yield* stream(request);
  };
  const pending = f.send("Напомни");
  try {
    await blocked.promise;
    expect(f.task("Не показывать").state).toBe("active");
    await f.access(false);
    expect(f.task("Не показывать").deliveryIssue).toBe("revoked");
  } finally {
    release.resolve();
    await pending;
  }
  expect(JSON.stringify(f.sent)).not.toContain("Не показывать");
  expect(await f.send("/planner")).not.toContain("Не показывать");
  await expect(f.approve(f.task("Не показывать"))).rejects.toThrow();
});

test("смена версии без уведомления об отзыве блокирует меню, управление, исполнение и доставку после рестарта", async () => {
  const f = await setup([
    schedule("Старая", "agent"),
    schedule("Запуск", "agent"),
    schedule("Повтор"),
    FakeProvider.text("Ок"),
  ]);
  const id = f.routes.current(binding);
  if (!id) throw Error("No native chat");
  f.history(id);
  await f.send("Используй историю");
  const stale = f.task("Старая");
  const retry = f.task("Повтор");
  expect(retry.state).toBe("active");
  const store = f.state.log.planner();
  const run = store.claimNow(retry, Date.now());
  if (!run) throw Error("No run");
  store.finish(run.id, "ok", "ok", { body: "Закрытый результат" });
  store.delivered(run.id, 1, "unknown");
  const active = await f.approve(f.task("Запуск"));
  // Сбой между записью новых прав и рассылкой событий revoke.
  f.routes.configure(binding, f.projects(false));
  f.routes.configure(binding, f.projects(true));
  await f.restart();
  const { state } = f;
  const rt = await state.runtimes.get(id, f.grant.path);
  const host = state.planner.telegram(state, rt.session);
  expect(host.list()).toEqual([]);
  expect(await f.send("/planner")).not.toMatch(/Старая|Запуск|Повтор/);
  expect(await f.send(`/confirm ${stale.id}.${stale.revision}`)).toContain("устарел");
  await expect(host.approve(stale.id, stale.revision)).rejects.toThrow();
  await expect(
    host.change(active.id, { action: "pause", revision: active.revision }),
  ).rejects.toThrow();
  await expect(
    state.planner.change(state, active.id, { action: "run", revision: active.revision }),
  ).rejects.toThrow();
  await expect(state.planner.retry(state, run.id, 1)).rejects.toThrow();
  state.planner.tick(state, active.nextAt ?? 0);
  await state.planner.settled();
  expect(f.task("Запуск")).toMatchObject({ state: "paused", deliveryIssue: "revoked" });
  if (!active.binding) throw Error("No address");
  const target = {
    sessionId: id,
    workdir: f.grant.path,
    binding: active.binding,
    runId: run.id,
    signal: new AbortController().signal,
  };
  expect(await state.channels.delivery.send({ ...target, text: "Запрещено", attempt: 2 })).toBe(
    "revoked",
  );
  expect(
    (await state.channels.delivery.run?.({ ...target, task: active, timeoutMs: 2000 }))?.status,
  ).toBe("skipped");
  expect(f.provider.requests).toHaveLength(4);
  expect(f.sent).not.toContain("Закрытый результат");
});

test("отзыв истории обрывает отправку и очищает сохранённый результат до позднего ответа", async () => {
  const f = await setup([schedule("Итог"), FakeProvider.text("Ок")]);
  const id = f.routes.current(binding);
  if (!id) throw Error("No chat");
  f.history(id);
  await f.send("Напомни");
  const task = f.task("Итог");
  expect(task.state).toBe("active");
  const { state } = f;
  const started = Promise.withResolvers<AbortSignal>();
  const response = Promise.withResolvers<"unknown">();
  state.planner.setDelivery({
    ...state.channels.delivery,
    send: async ({ signal }) => {
      started.resolve(signal);
      return response.promise;
    },
  });
  state.planner.tick(state, task.nextAt ?? 0);
  try {
    const signal = await started.promise;
    await f.access(false);
    expect(signal.aborted).toBe(true);
  } finally {
    response.resolve("unknown");
    await state.planner.settled();
  }
  const [run] = state.log.planner().list().history;
  if (!run) throw Error("No delivery");
  expect(run.deliveries?.telegram).toBe("revoked");
  expect(state.log.planner().retryable(run.id, 1)).toBeNull();
  await f.restart();
  await expect(f.state.planner.retry(f.state, run.id, 1)).rejects.toThrow();
});

test("подтверждение и пауза в теме используют права на историю, не запуская новый ход", async () => {
  const f = await setup([
    schedule("Старт"),
    FakeProvider.text("Первое"),
    schedule("Из темы", "agent"),
    FakeProvider.text("Второе"),
  ]);
  await f.send("Старт");
  const id = f.task("Старт").sessionId;
  f.history(id);
  const owner = f.task("Старт").binding?.id;
  if (!owner) throw Error("Нет владельца");
  expect(f.state.log.channels().bindTopic(owner, 77, id, f.grant.version)).toBe(true);
  await f.send("Напомни по данным компьютера", 77);
  const task = f.task("Из темы");
  expect(task.binding).toMatchObject({ historyVersion: f.grant.chatVersion, threadId: 77 });
  expect(await f.send(`/confirm ${task.id}.${task.revision}`)).toContain("устарел");
  expect(await f.send(`/confirm ${task.id}.${task.revision}`, 77)).toContain("подтверждено");
  const runtime = await f.state.runtimes.get(id, f.grant.path);
  const host = f.state.planner.telegram(f.state, runtime.session, false, undefined, 77);
  for (const action of ["pause", "resume"] as const) {
    const updated = await host.change(task.id, { revision: f.task("Из темы").revision, action });
    expect(updated?.state).toBe(action === "pause" ? "paused" : "active");
    expect(updated?.binding).toEqual(task.binding);
  }
  expect(f.provider.requests).toHaveLength(4);
});
