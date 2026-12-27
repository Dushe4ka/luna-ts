import { afterEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeProvider, Session, toAbsPath } from "@luna/core";
import { Material, type MessageQueue, messageText, type QueueAction } from "@luna/protocol";
import { cleanup, makeApp, makeEnv, serve, until } from "./support/server.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});
function fixture(options: { beforeTurn?: () => Promise<void>; trusted?: () => boolean } = {}) {
  const { tmp, env } = makeEnv();
  const workdir = join(tmp, "проект");
  mkdirSync(workdir);
  const release = Promise.withResolvers<void>();
  const requests: string[][] = [];
  let active = 0,
    maxActive = 0;
  const app = makeApp(env, {
    ...(options.beforeTurn && { turnDeps: { beforeTurn: options.beforeTurn } }),
    ...(options.trusted && { trustCheck: options.trusted }),
    default: Array.from({ length: 8 }, () => FakeProvider.text("Ответ")),
    wrap: (fake) => ({
      name: fake.name,
      async *stream(request) {
        active++;
        maxActive = Math.max(active, maxActive);
        try {
          requests.push(
            request.messages.filter((m) => m.role === "user").map((m) => messageText(m)),
          );
          if (requests.length === 1) {
            await Promise.race([
              release.promise,
              new Promise<void>((resolve) =>
                request.signal.addEventListener("abort", () => resolve(), { once: true }),
              ),
            ]);
            request.signal.throwIfAborted();
          }
          yield* fake.stream(request);
        } finally {
          active--;
        }
      },
    }),
  });
  const server = serve(app);
  const { id } = Session.create(app.state.log, toAbsPath(workdir));
  const base = "/sessions/" + id;
  cleanups.push(async () => {
    release.resolve();
    await server.close();
    cleanup(tmp);
  });
  const post = (json: QueueAction) => server.fetch(base + "/queue", { method: "POST", json });
  const act = async (json: QueueAction) => {
    const res = await post(json);
    expect(res.status).toBe(200);
    return (await res.json()) as MessageQueue;
  };
  const send = (
    content: string,
    source: "desktop" | "orb" | "tui" = "desktop",
    now = false,
    requestId = crypto.randomUUID(),
  ) => act({ action: "send", requestId, source, body: { workdir, content }, now });
  const begin = async () => {
    const res = await server.fetch(base + "/background", {
      method: "POST",
      json: { workdir, content: "Сверь продажи" },
    });
    expect(res.ok).toBe(true);
    await until(() => requests.length === 1);
  };
  const idle = (n: number) =>
    until(
      () =>
        requests.length === n &&
        !app.state.runtimes.running(id) &&
        !app.state.runtimes.finishing.has(id),
    );
  return {
    env,
    app,
    id,
    base,
    server,
    requests,
    post,
    act,
    send,
    release,
    begin,
    idle,
    maxActive: () => maxActive,
    workdir,
  };
}

test("Очередь одна для всех окон. Правка сохраняет позицию, удаление и повтор не дублируют ход", async () => {
  const f = fixture();
  await f.begin();
  const requestId = crypto.randomUUID();
  const q = await f.send("март", "tui", false, requestId);
  await f.send("март", "tui", false, requestId);
  const q2 = await f.send("убрать", "orb");
  expect(q2.items.map((i) => i.source)).toEqual(["tui", "orb"]);
  await f.send("финал");
  await f.act({ action: "edit", id: q.items[0]?.id ?? -1, content: "апрель" });
  await f.act({ action: "remove", id: q2.items[1]?.id ?? -1 });
  f.release.resolve();
  await f.idle(3);
  expect(f.requests.map((r) => r.at(-1))).toEqual(["Сверь продажи", "апрель", "финал"]);
  expect(f.maxActive()).toBe(1);
});
test("смена режима между нажатием и приёмом не прерывает ход без запроса клиента", async () => {
  const f = fixture();
  await f.begin();
  await f.act({ action: "mode", mode: "interrupt" });
  for (const source of ["desktop", "orb", "tui"] as const) {
    const response = await f.post({
      action: "send",
      source,
      requestId: crypto.randomUUID(),
      expectedMode: "queue",
      body: { workdir: f.workdir, content: "Уточнение" },
    });
    expect(response.status).toBe(409);
    expect(f.app.state.manager.get(f.id)?.finished).toBeNull();
    expect(f.app.state.messageQueue.snapshot(f.id).items).toEqual([]);
  }
  f.release.resolve();
  await f.idle(1);
});
for (const text of ["только за март", "стоп", "Вместо отчёта начни другую задачу"]) {
  test("Сейчас передаёт исходный текст и историю без анализа смысла — " + text, async () => {
    const f = fixture();
    await f.begin();
    await f.send(text, "orb", true);
    await f.idle(2);
    expect(f.requests[1]).toEqual(["Сверь продажи", text]);
    expect(f.maxActive()).toBe(1);
  });
}
test("Сейчас прерывает только текущий ход и оставляет остальные поручения на паузе", async () => {
  const f = fixture();
  await f.begin();
  await f.send("сохрани");
  const q = await f.send("другая задача", "tui");
  await f.act({ action: "now", id: q.items[1]?.id ?? -1 });
  await f.idle(2);
  const s = f.app.state.messageQueue.snapshot(f.id);
  expect(s.paused).toBe(true);
  expect(s.items.map((i) => i.content)).toEqual(["сохрани"]);
  await f.act({ action: "resume" });
  await f.idle(3);
  expect(f.requests.map((r) => r.at(-1))).toEqual(["Сверь продажи", "другая задача", "сохрани"]);
});
test("Глобальный режим касается только будущих запросов. Отказ до отмены при неверной папке", async () => {
  const f = fixture();
  await f.begin();
  await f.send("ждёт");
  await f.app.state.messageQueue.act("_", { action: "mode", mode: "interrupt" });
  const invalid = await f.post({
    action: "send",
    requestId: crypto.randomUUID(),
    source: "desktop",
    body: { workdir: "/wrong", content: "не отправлять" },
  });
  expect(invalid.ok).toBe(false);
  expect(f.app.state.runtimes.running(f.id)).toBe(true);
  await f.send("срочно", "tui");
  await f.idle(2);
  expect(f.requests[1]?.at(-1)).toBe("срочно");
  expect((await f.act({ action: "clear" })).items).toEqual([]);
});

test("При смене модели текст не уходит до решения владельца", async () => {
  const f = fixture();
  await f.act({ action: "pause" });
  await f.send("приватный текст");
  const runtime = await f.app.state.runtimes.get(f.id, f.workdir);
  runtime.state.model = "other-model";
  await f.act({ action: "resume" });
  const queue = f.app.state.messageQueue;
  await until(() => queue.snapshot(f.id).paused);
  expect(queue.snapshot(f.id).reason).toContain("модель");
  expect(f.requests).toEqual([]);
  f.release.resolve();
  await f.act({ action: "resume" });
  await f.idle(1);
  expect(f.requests[0]).toEqual(["приватный текст"]);
});

test("Остановка кнопкой ставит следующие сообщения на паузу. После перезапуска нет повтора", async () => {
  const f = fixture();
  await f.begin();
  await f.send("после остановки");
  await f.server.fetch(f.base + "/cancel", { method: "POST", json: {} });
  await f.idle(1);
  expect(f.app.state.messageQueue.snapshot(f.id).paused).toBe(true);
  await f.server.close();
  const providers = new Map<string, FakeProvider>();
  const app = makeApp(f.env, { providers, default: [FakeProvider.text("ок")] });
  const second = serve(app);
  try {
    const queue = app.state.messageQueue;
    const snapshot = queue.snapshot(f.id);
    expect(snapshot.paused).toBe(true);
    expect(snapshot.items.map((x) => x.content)).toEqual(["после остановки"]);
    await queue.act(f.id, { action: "resume" });
    await until(() => !!providers.get(f.id)?.requests.length && !app.state.runtimes.running(f.id));
    expect(providers.get(f.id)?.requests).toHaveLength(1);
    expect(queue.snapshot(f.id).items).toEqual([]);
  } finally {
    await second.close();
  }
});

test("Файл в очереди переживает перезапуск, правка меняет только текст", async () => {
  const f = fixture();
  await f.act({ action: "pause" });
  const path = f.base + "/materials";
  const upload = await f.server.fetch(
    path + "?" + new URLSearchParams({ name: "файл.txt", requestId: crypto.randomUUID() }),
    { method: "POST", body: "Проверка вложения" },
  );
  let item = Material.parse(await upload.json());
  for (let i = 0; i < 200 && item.status === "processing"; i++) {
    await Bun.sleep(12);
    item = Material.parse(await (await f.server.fetch(path + "/" + item.id)).json());
  }
  const key = crypto.randomUUID();
  const q = await f.act({
    action: "send",
    source: "desktop",
    requestId: key,
    body: {
      content: "версия 1",
      workdir: f.workdir,
      client_message_id: key,
      material_ids: [item.id],
    },
  });
  expect(q.items[0]?.attachments).toBe(1);
  await f.act({ action: "edit", id: q.items[0]?.id ?? -1, content: "версия 2" });
  await f.server.close();
  const providers = new Map<string, FakeProvider>();
  const app = makeApp(f.env, { providers, default: [FakeProvider.text("ок")] });
  const second = serve(app);
  try {
    const queue = app.state.messageQueue;
    expect(queue.snapshot(f.id).items[0]?.attachments).toBe(1);
    await queue.act(f.id, { action: "resume" });
    await until(() => !!providers.get(f.id)?.requests.length && !app.state.runtimes.running(f.id));
    const request = JSON.stringify(providers.get(f.id)?.requests[0]?.messages);
    expect(request).toContain("версия 2");
    expect(request).toContain("Проверка вложения");
    expect(request).not.toContain("версия 1");
  } finally {
    await second.close();
  }
});

for (const how of ["now", "revoke", "shutdown"]) {
  test("Пока идёт подготовка сообщения — " + how, async () => {
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let trusted = true;
    const f = fixture({
      trusted: () => trusted,
      beforeTurn: async () => {
        started.resolve();
        await gate.promise;
      },
    });
    f.release.resolve();
    await f.send("исходный");
    await started.promise;
    let shutdown: Promise<void> | undefined;
    try {
      if (how === "now") await f.send("только этот", "orb", true);
      if (how === "revoke") trusted = false;
      if (how === "shutdown") shutdown = f.server.close();
    } finally {
      gate.resolve();
    }
    if (shutdown) await shutdown;
    else await until(() => !f.app.state.finishing.size && !f.app.state.runtimes.running(f.id));
    if (how === "now") {
      expect(f.requests.map((r) => r.at(-1))).toEqual(["только этот"]);
      expect(f.app.state.messageQueue.snapshot(f.id).items).toEqual([]);
    } else expect(f.requests).toHaveLength(0);
  });
}
test("Неверное тело срочной отправки не прерывает работу", async () => {
  const f = fixture();
  await f.begin();
  const res = await f.post({
    action: "send",
    requestId: crypto.randomUUID(),
    source: "tui",
    now: true,
    body: { workdir: f.workdir, content: "невозможно", literal_summary: false },
  });
  expect(res.status).toBe(400);
  expect(f.app.state.runtimes.running(f.id)).toBe(true);
});
