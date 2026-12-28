import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeProvider, toAbsPath, userConfigDir } from "@luna/core";
import type { EventRule, ScheduleInput } from "@luna/protocol";
import { ChannelRoutes } from "../src/channels/routes.ts";
import { builtins } from "../src/profiles/presets.ts";
import { resolveProfile } from "../src/profiles/resolve.ts";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import type { SessionRuntime } from "../src/server/runtime.ts";
import { cleanup, makeApp, makeEnv, settle } from "./support/server.ts";

const owner = "owner";
const signal: EventRule = {
  type: "event",
  source: { type: "signal", name: "релиз" },
  intervalSeconds: 60,
  condition: { type: "semantic", text: "Вышла новая модель" },
};
const file: EventRule = {
  ...signal,
  source: { type: "file", folder: ".", pattern: "*.txt", event: "created", recursive: false },
  intervalSeconds: 10,
};
const event = { name: "релиз", id: "1", text: "Вышла модель Star." };
const input = (rule: EventRule): ScheduleInput => ({
  kind: "reminder",
  title: "Новости",
  text: "Есть новость",
  zone: "UTC",
  notify: false,
  miss: "once",
  rule,
  delivery: "telegram",
});
let root: ReturnType<typeof makeEnv>, app: LunaApp, routes: ChannelRoutes, model: FakeProvider;
const sent: string[] = [];

function userModel(name: string, settings = "") {
  const dir = userConfigDir(root.env);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "config.toml"),
    `[model]
provider = "office"
name = "${name}"
[provider.custom.office]
base_url = "http://127.0.0.1:1/v1"
default_model = "office"
${settings}
`,
  );
}

beforeEach(() => {
  root = makeEnv("planner-semantic-telegram-");
  userModel("office");
  model = new FakeProvider([FakeProvider.text('[[0,true,"star-release","Вышла модель Star."]]')]);
  app = makeApp(root.env, { wrap: () => model });
  sent.length = 0;
  routes = new ChannelRoutes(app.state);
  routes.init(owner, "selected");
  app.state.planner.setDelivery({
    resolve: (id, path, shared) => routes.destination(owner, id, path, shared),
    historyVersion: ({ version }) =>
      routes.grants(owner).find((g) => g.version === version)?.chatVersion,
    async send({ text }) {
      sent.push(text);
      return "sent";
    },
  });
});

afterEach(async () => {
  await shutdown(app);
  cleanup(root.tmp);
});

async function chat({ personal = false, chats = false, limited = false } = {}) {
  if (!personal) {
    routes.configure(owner, [{ path: toAbsPath(root.tmp), access: "edit", chats }]);
    routes.select(owner, "1");
  }
  if (limited) routes.setControl(owner, "limited");
  const id = routes.current(owner);
  const info = id && app.state.log.info(id);
  if (!info) throw Error("Нет чата Telegram");
  return app.state.runtimes.get(info.id, info.workdir);
}

function create(rt: SessionRuntime, rule: EventRule) {
  return app.state.planner.create(app.state, rt, input(rule), "manual");
}

async function tick() {
  const { state } = app;
  const store = state.log.planner();
  const now = store.nextDue();
  if (now === null) throw Error("Нет срока проверки");
  state.planner.tick(state, now);
  await state.planner.settled();
  await settle(app);
  return store.list().history.find((run) => run.at === now);
}

test("Telegram · в Личном недоступны файловая проба, создание и переход с сигнала на файл", async () => {
  const rt = await chat({ personal: true });
  const { state } = app;
  const task = create(rt, signal);
  writeFileSync(join(rt.workdir, "example.txt"), event.text);
  expect(() => create(rt, file)).toThrow(/Личном/);
  expect(() => create(rt, { ...file, condition: { type: "always" } })).toThrow(/Личном/);
  await expect(
    state.planner.change(state, task.id, {
      action: "edit",
      revision: task.revision,
      input: input(file),
    }),
  ).rejects.toThrow(/Личном/);
  await expect(
    state.planner.previewEvent(state, rt.id, file, new AbortController().signal),
  ).rejects.toThrow(/Личном/);
  expect(state.log.planner().get(task.id)).toEqual(task);
  expect(model.requests).toHaveLength(0);
});

test("Telegram · сохранённая ранее файловая задача в Личном не начинает наблюдение", async () => {
  const rt = await chat({ personal: true });
  const store = app.state.log.planner();
  const task = create(rt, signal);
  expect(store.update({ ...task, rule: file, nextAt: Date.now() })).toBe(true);
  expect(await tick()).toMatchObject({ status: "error", detail: expect.stringMatching(/Личном/) });
  expect(store.eventCursor(task.id)).toBeUndefined();
  expect(model.requests).toHaveLength(0);
  expect(sent).toEqual([]);
});

test("Telegram · доступ к истории Личного не позволяет запустить локальную файловую задачу кнопкой", async () => {
  const { state } = app;
  routes.configure(owner, [], "all");
  const personal = routes.grants(owner)[0];
  if (!personal) throw Error("Нет Личного");
  const rt = await state.runtimes.get("local", toAbsPath(personal.path));
  const scopeFor = (id: string) => {
    const info = state.log.info(id);
    return info && routes.scope(owner, info);
  };
  const scope = scopeFor(rt.id);
  if (!scope) throw Error("Нет общего чата");
  const ctx = {
    state,
    binding: owner,
    sessionId: rt.id,
    scope,
    routes,
    scopeFor,
    control: "session" as const,
    allowed: () => true,
  };
  const local = (rule: EventRule) =>
    state.planner.create(state, rt, { ...input(rule), delivery: "local" }, "manual");
  expect(state.planner.channelAccess(ctx, local(signal))?.editable).toBe(true);
  expect(state.planner.channelAccess(ctx, local(file))).toBeNull();
});

for (const [mode, options] of [
  ["без истории", { chats: false }],
  ["с историей в ограниченном режиме", { chats: true, limited: true }],
] as const) {
  test(`Telegram · чат ${mode} сверяет модель при создании и правке`, async () => {
    const rt = await chat(options);
    writeFileSync(join(rt.workdir, ".luna.toml"), '[model]\nname="project"');
    const task = create(rt, { ...signal, condition: { type: "always" } });
    const { state } = app;
    expect(() => create(rt, signal)).toThrow(/модел.*Telegram/i);
    await expect(
      state.planner.previewEvent(state, rt.id, file, new AbortController().signal),
    ).rejects.toThrow(/модел.*Telegram/i);
    expect(
      (await state.planner.previewEvent(state, rt.id, signal, new AbortController().signal)).status,
    ).toBe("empty");
    await expect(
      state.planner.change(state, task.id, {
        action: "edit",
        revision: task.revision,
        input: input(signal),
      }),
    ).rejects.toThrow(/модел.*Telegram/i);
    expect(state.log.planner().get(task.id)).toEqual(task);
    expect(model.requests).toHaveLength(0);
  });
}

test("Telegram · смена только пользовательской модели блокирует отложенный запуск до восстановления", async () => {
  const rt = await chat();
  writeFileSync(join(rt.workdir, ".luna.toml"), '[model]\nname="office"');
  const task = create(rt, signal);
  const { state } = app;
  expect(state.planner.emitEvent(state, rt.id, event)).toBe(1);
  userModel("other");
  expect(await tick()).toMatchObject({
    status: "error",
    detail: expect.stringMatching(/модел.*Telegram/i),
  });
  expect(state.log.planner().eventSignals(task.id)).toHaveLength(1);
  expect(model.requests).toHaveLength(0);
  expect(sent).toEqual([]);
  userModel("office");
  expect((await tick())?.status).toBe("ok");
  expect(model.requests.map((r) => r.model)).toEqual(["office"]);
  expect(sent).toHaveLength(1);
});

test("Telegram · ограниченный чат с привязанным локальным профилем не запускает проверку", async () => {
  const rt = await chat();
  const task = create(rt, { ...file, condition: { type: "always" } });
  const record = builtins().find((p) => p.ref.id === "analyst");
  if (!record) throw Error("Нет профиля");
  const { card } = resolveProfile(record, rt.profileContext());
  await rt.bindProfile({ version: 1, record, reviewId: card.reviewId });
  expect(() => create(rt, signal)).toThrow(/профил.*Telegram/i);
  expect(() => create(rt, file)).toThrow(/профил.*Telegram/i);
  await expect(
    app.state.planner.previewEvent(app.state, rt.id, file, new AbortController().signal),
  ).rejects.toThrow(/профил.*Telegram/i);
  expect(await tick()).toMatchObject({
    status: "error",
    detail: expect.stringMatching(/профил.*Telegram/i),
  });
  expect(app.state.log.planner().eventCursor(task.id)).toBeUndefined();
  expect(model.requests).toHaveLength(0);
});

test("Telegram · при смене маршрута нельзя возобновить правило, но можно убрать смысловую проверку", async () => {
  const rt = await chat();
  writeFileSync(join(rt.workdir, ".luna.toml"), '[model]\nname="office"');
  const task = create(rt, signal);
  const { state } = app;
  const host = state.planner.telegram(state, rt.session);
  const paused = await host.change(task.id, { action: "pause", revision: task.revision });
  if (!paused) throw Error("Нет задачи");
  userModel("other");
  await expect(
    host.change(task.id, { action: "resume", revision: paused.revision }),
  ).rejects.toThrow(/модел.*Telegram/i);
  expect(state.log.planner().get(task.id)).toEqual(paused);
  const edited = await host.change(task.id, {
    action: "edit",
    revision: paused.revision,
    input: input({ ...signal, condition: { type: "always" } }),
  });
  if (!edited) throw Error("Нет задачи");
  expect(edited.reviewId).toBeUndefined();
  await host.change(task.id, { action: "resume", revision: edited.revision });
  expect(state.planner.emitEvent(state, rt.id, event)).toBe(1);
  expect((await tick())?.status).toBe("ok");
  expect(model.requests).toHaveLength(0);
  expect(sent).toHaveLength(1);
});

test("Telegram · общий чат с управлением сохраняет модель проекта", async () => {
  userModel("office", "[agent]\nmax_cost=20");
  const rt = await chat({ chats: true });
  writeFileSync(join(rt.workdir, ".luna.toml"), '[model]\nname="project"\n[agent]\nmax_cost=10');
  create(rt, signal);
  expect(app.state.planner.emitEvent(app.state, rt.id, event)).toBe(1);
  expect((await tick())?.status).toBe("ok");
  expect(model.requests.map((r) => r.model)).toEqual(["project"]);
  expect(sent).toHaveLength(1);
});

test("Telegram · отзыв истории блокирует запрос проектной модели у действующей задачи", async () => {
  const rt = await chat({ chats: true });
  writeFileSync(join(rt.workdir, ".luna.toml"), '[model]\nname="project"');
  const task = create(rt, signal);
  const { state } = app;
  expect(state.planner.emitEvent(state, rt.id, event)).toBe(1);
  routes.configure(owner, [{ path: toAbsPath(root.tmp), access: "edit", chats: false }]);
  expect(await tick()).toMatchObject({
    status: "error",
    detail: expect.stringMatching(/модел.*Telegram/i),
  });
  expect(model.requests).toHaveLength(0);
  expect(state.log.planner().eventSignals(task.id)).toHaveLength(1);
  expect(sent).toEqual([]);
});

test("Telegram · одно имя модели у разных провайдеров не разрешает отправку", async () => {
  const rt = await chat();
  writeFileSync(
    join(rt.workdir, ".luna.toml"),
    `[model]
provider = "project"
name = "office"
[provider.custom.project]
base_url = "http://127.0.0.1:2/v1"
`,
  );
  expect(() => create(rt, signal)).toThrow(/модел.*Telegram/i);
  expect(model.requests).toHaveLength(0);
});

test("Telegram · проект не может поднять нулевой бюджет пользователя при создании, правке и пробе", async () => {
  userModel("office", "[agent]\nmax_cost=0");
  const rt = await chat({ limited: true, chats: true });
  const { state } = app;
  const existing = create(rt, signal);
  expect(state.planner.emitEvent(state, rt.id, event)).toBe(1);
  writeFileSync(join(rt.workdir, ".luna.toml"), "[agent]\nmax_cost=100");
  writeFileSync(join(rt.workdir, "release.txt"), event.text);
  expect(await tick()).toMatchObject({
    status: "error",
    detail: expect.stringMatching(/лимит.*Telegram/i),
  });
  expect(state.log.planner().eventSignals(existing.id)).toHaveLength(1);
  expect(sent).toEqual([]);
  const ordinary = create(rt, { ...signal, condition: { type: "always" } });
  expect(() => create(rt, signal)).toThrow(/лимит.*Telegram/i);
  await expect(
    state.planner.change(state, ordinary.id, {
      action: "edit",
      revision: ordinary.revision,
      input: input(signal),
    }),
  ).rejects.toThrow(/лимит.*Telegram/i);
  await expect(
    state.planner.previewEvent(state, rt.id, file, new AbortController().signal),
  ).rejects.toThrow(/лимит.*Telegram/i);
  expect(state.log.planner().get(ordinary.id)).toEqual(ordinary);
  expect(model.requests).toHaveLength(0);
});

test("Telegram · нулевые цены проекта блокируют отложенный запрос до восстановления цены основной модели", async () => {
  userModel("office", "[model.pricing.off]\ninput=1000000\noutput=1000000");
  const rt = await chat();
  const task = create(rt, signal);
  const { state } = app;
  expect(state.planner.emitEvent(state, rt.id, event)).toBe(1);
  const path = join(rt.workdir, ".luna.toml");
  writeFileSync(path, "[model.pricing.office]\ninput=0\noutput=0");
  expect(await tick()).toMatchObject({
    status: "error",
    detail: expect.stringMatching(/цен.*Telegram/i),
  });
  expect(state.log.planner().eventSignals(task.id)).toHaveLength(1);
  expect(model.requests).toHaveLength(0);
  expect(sent).toEqual([]);
  writeFileSync(
    path,
    "[model.pricing.office]\noutput=1000000\ninput=1000000\n[model.pricing.other]\ninput=0\noutput=0",
  );
  expect((await tick())?.status).toBe("ok");
  expect(model.requests).toHaveLength(1);
  expect(rt.session.cost()).toBe(15);
  expect(sent).toHaveLength(1);
});

test("Telegram · проект не может увеличить пользовательский лимит токенов ответа", async () => {
  userModel("office", "[agent]\nmax_tokens=64");
  const rt = await chat();
  writeFileSync(join(rt.workdir, ".luna.toml"), "[agent]\nmax_tokens=640");
  expect(() => create(rt, signal)).toThrow(/лимит.*Telegram/i);
  expect(model.requests).toHaveLength(0);
});

test("Telegram · проба повторно сверяет бюджет после ожидания слота модели", async () => {
  userModel("office", "[agent]\nmax_cost=100");
  const rt = await chat();
  writeFileSync(join(rt.workdir, ".luna.toml"), "[agent]\nmax_cost=100");
  writeFileSync(join(rt.workdir, "release.txt"), event.text);
  if (!rt.modelAccess) throw Error("Нет очереди модели");
  const gate = spyOn(rt.modelAccess.gate, "acquire").mockImplementationOnce(async () => {
    userModel("office", "[agent]\nmax_cost=0");
  });
  try {
    await expect(
      app.state.planner.previewEvent(app.state, rt.id, file, new AbortController().signal),
    ).rejects.toThrow();
    expect(gate).toHaveBeenCalledTimes(1);
    expect(model.requests).toHaveLength(0);
  } finally {
    gate.mockRestore();
  }
});

test("Telegram · правка действующего правила и смена модели во время ожидания запроса", async () => {
  const rt = await chat();
  writeFileSync(join(rt.workdir, ".luna.toml"), '[model]\nname="office"');
  const task = create(rt, { ...signal, condition: { type: "always" } });
  const { state } = app;
  const host = state.planner.telegram(state, rt.session);
  const updated = await host.change(task.id, {
    action: "edit",
    revision: task.revision,
    input: input(signal),
  });
  expect(updated?.reviewId).toBeTruthy();
  expect(state.planner.emitEvent(state, rt.id, event)).toBe(1);
  if (!rt.modelAccess) throw Error("Нет очереди модели");
  const gate = spyOn(rt.modelAccess.gate, "acquire").mockImplementationOnce(async () => {
    userModel("other");
  });
  try {
    expect((await tick())?.status).toBe("error");
    expect(gate).toHaveBeenCalledTimes(1);
    expect(model.requests).toHaveLength(0);
    expect(state.log.planner().eventSignals(task.id)).toHaveLength(1);
    expect(sent).toEqual([]);
  } finally {
    gate.mockRestore();
  }
});

test("Telegram · совпадающая основная модель допускает доступные файлы с отдельной быстрой моделью проекта", async () => {
  const rt = await chat();
  writeFileSync(join(rt.workdir, ".luna.toml"), '[model]\nfast="other"');
  mkdirSync(join(rt.workdir, ".luna"), { recursive: true });
  writeFileSync(join(rt.workdir, ".luna", "permissions.toml"), 'deny = ["read_file:blocked.txt"]');
  create(rt, file);
  await tick();
  writeFileSync(join(rt.workdir, "blocked.txt"), "Недоступный фрагмент");
  writeFileSync(join(rt.workdir, "allowed.txt"), event.text);
  await tick();
  expect((await tick())?.status).toBe("ok");
  expect(model.requests).toHaveLength(1);
  const request = JSON.stringify(model.requests[0]?.messages);
  expect(request).toContain("allowed.txt");
  expect(request).not.toContain("blocked.txt");
  expect(request).not.toContain("Недоступный фрагмент");
  expect(sent).toHaveLength(1);
});
