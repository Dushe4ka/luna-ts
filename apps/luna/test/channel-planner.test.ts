import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeProvider, toAbsPath } from "@luna/core";
import type { ScheduleInput } from "@luna/protocol";
import { plannerCommand } from "../src/channels/channel-planner.ts";
import type { ChannelContext } from "../src/channels/context.ts";
import type { Button } from "../src/channels/menu.ts";
import { reminderReply } from "../src/channels/reminder-reply.ts";
import { ChannelRoutes } from "../src/channels/routes.ts";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import type { PlannerDelivery } from "../src/server/planner-delivery.ts";
import { startChannelTurn } from "../src/server/turns.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

const binding = "a".repeat(48);
const input: ScheduleInput = {
  kind: "reminder",
  title: "Сводка",
  text: "Сверить остатки",
  rule: { type: "repeat", time: "10:00", days: [1, 2, 3] },
  zone: "UTC",
  miss: "once",
  notify: true,
};
let app: LunaApp;
let tmp: string;
let root: ReturnType<typeof toAbsPath>;
let ctx: ChannelContext;
let routes: ChannelRoutes;
let buttons: Button[];
let reply: string;
let allowed: boolean;
let trusted: boolean;
const sent: Parameters<PlannerDelivery["send"]>[0][] = [];
const store = () => app.state.log.planner();
const built: string[] = [];
const providers = new Map<string, FakeProvider>();

beforeEach(async () => {
  const fixture = makeEnv("channel-planner-");
  tmp = fixture.tmp;
  mkdirSync(join(tmp, "Project"));
  root = toAbsPath(join(tmp, "Project"));
  allowed = trusted = true;
  providers.clear();
  sent.length = built.length = 0;
  app = makeApp(fixture.env, {
    trustCheck: () => trusted,
    built,
    providers,
    scripts: {
      boundaries: [
        ...[
          { kind: "agent", type: "once", in_seconds: 60 },
          { kind: "reminder", type: "repeat", time: "09:00", days: [1] },
          { kind: "reminder", type: "cron", cron: "0 9 * * *" },
          { kind: "reminder", type: "once", in_seconds: 60, delivery: "local" },
          { kind: "reminder", type: "once", in_seconds: 60, delivery: "both" },
          { kind: "reminder", type: "once", in_seconds: 60, delivery: "telegram" },
        ].map((args, i) =>
          FakeProvider.call(
            "schedule_task",
            { task_title: `Задача ${i}`, text: "Проверить", ...args },
            `create-${i}`,
          ),
        ),
        FakeProvider.text("Готово"),
      ],
      common: [
        FakeProvider.call("list_schedules", {}, "list"),
        FakeProvider.call(
          "schedule_task",
          {
            task_title: "Из общего хода",
            text: "Проверить даты",
            kind: "reminder",
            type: "once",
            in_minutes: 30,
          },
          "schedule",
        ),
        FakeProvider.text("Готово"),
      ],
    },
    default: [FakeProvider.text("Сводка готова")],
  });
  const { state } = app;
  routes = new ChannelRoutes(state);
  routes.init(binding);
  routes.configure(binding, [{ path: root, access: "edit", chats: true }]);
  routes.setControl(binding, "ask");
  routes.select(binding, "Project");
  state.planner.setDelivery({
    resolve: (id, dir, shared) => routes.destination(binding, id, dir, shared),
    historyVersion: (address) =>
      routes.grants(binding).find((g) => g.version === address.version)?.chatVersion,
    async send(target) {
      sent.push(target);
      return "sent";
    },
    async run() {
      return { status: "ok", detail: "Готово", text: "Готово" };
    },
  });
  const rt = await state.runtimes.get("shared", root);
  const scopeFor = (id: string) => {
    const info = state.log.info(id);
    return info ? routes.scope(binding, info) : null;
  };
  const scope = scopeFor(rt.id);
  if (!scope) throw Error("Нет доступа к чату");
  ctx = {
    state,
    binding,
    sessionId: rt.id,
    scope,
    scopeFor,
    routes,
    control: "ask",
    command: "",
    arg: "",
    allowed: () => allowed,
    reply(text, actions = []) {
      reply = text;
      buttons = actions;
    },
  };
});
afterEach(async () => {
  await shutdown(app);
  cleanup(tmp);
});

async function create(title: string, patch: Partial<ScheduleInput> = {}, id = ctx.sessionId) {
  const rt = await app.state.runtimes.get(id, root);
  return app.state.planner.create(app.state, rt, { ...input, title, ...patch }, "manual");
}
async function command(data: string, overrides: Partial<ChannelContext> = {}) {
  reply = "";
  buttons = [];
  const [command = "", arg = ""] = data.split(" ");
  const handled = await plannerCommand({ ...ctx, command, arg, ...overrides });
  expect(handled).toBe(true);
  return reply;
}
function button(label: string) {
  const found = buttons.find((b) => b.label.includes(label));
  if (!found) throw Error(`Нет кнопки ${label} в ${JSON.stringify(buttons)}`);
  expect(Buffer.byteLength(found.data)).toBeLessThanOrEqual(64);
  return found.data;
}
async function detail(title: string) {
  await command("/planner");
  return command(button(title));
}

for (const control of ["ask", "full"] as const) {
  test(`общий ход ${control} видит локальное расписание и создаёт одно напоминание в тему Telegram`, async () => {
    const { state } = app;
    routes.setControl(binding, control);
    const runtime = await state.runtimes.get("common", root);
    runtime.state.access = "full";
    state.runtimes.store.save(runtime.state);
    const scope = ctx.scopeFor(runtime.id);
    if (!scope) throw Error("Нет чата");
    ctx = { ...ctx, sessionId: runtime.id, scope, control, threadId: 77 };
    await create("Из Desktop");
    const result = await runtime.lock.run(() =>
      startChannelTurn({
        state,
        runtime,
        content: "Напомни",
        turnId: "phone-turn",
        access: control,
        threadId: 77,
        extraTools: [],
        materialIds: [],
        appendSystem: "",
        ...(control === "full" && { plannerContext: ctx }),
        allowed: ctx.allowed,
        onAccept: () => {},
        onEvent: () => {},
      }),
    );
    await state.manager.wait(runtime.id);
    await Promise.all(state.finishing);
    expect(result.status).toBe("done");
    expect(JSON.stringify(providers.get(runtime.id)?.requests[1]?.messages)).toContain(
      "Из Desktop",
    );
    expect(store().forSession(runtime.id)).toHaveLength(2);
    const task = store()
      .forSession(runtime.id)
      .find((t) => t.turnId === "phone-turn");
    expect(task).toMatchObject({
      origin: "telegram",
      delivery: "telegram",
      state: "active",
      binding: { id: binding, version: scope.version, threadId: 77 },
    });
    if (!task) throw Error("Нет задачи");
    expect(task.nextAt).toBeGreaterThan(Date.now());
    expect(task.draftDelayMs).toBeUndefined();
    expect(reminderReply([task], state.manager.events(runtime.id))).toBeUndefined();
    expect(await command(`/confirm ${task.id}.${task.revision}`)).toContain("устарел");
    await detail(task.title);
    await command(button("Запустить"));
    await command(button("Запустить"));
    await state.planner.settled();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.binding.threadId).toBe(77);
    expect(sent[0]?.text).toBe("Проверить даты");
    expect(state.manager.get(runtime.id)?.silent).toBe(true);
    expect(runtime.state.access).toBe("full");
    const release = state.planner.channelTurn(ctx);
    expect(() => state.planner.channelTurn(ctx)).toThrow();
    release();
  });
}

test("даже с полным доступом только разовое напоминание в эту тему сразу активно", async () => {
  const { state } = app;
  routes.setControl(binding, "full");
  const runtime = await state.runtimes.get("boundaries", root);
  runtime.setAccess("full");
  const scope = ctx.scopeFor(runtime.id);
  if (!scope) throw Error("Нет чата");
  const plannerContext = {
    ...ctx,
    sessionId: runtime.id,
    scope,
    control: "full" as const,
    threadId: 77,
  };
  const changes: Promise<unknown>[] = [];
  await runtime.lock.run(() =>
    startChannelTurn({
      state,
      runtime,
      content: "Создай расписания",
      turnId: "many",
      access: "full",
      threadId: 77,
      extraTools: [],
      materialIds: [],
      appendSystem: "",
      plannerContext,
      allowed: ctx.allowed,
      onAccept: () => {},
      onEvent: (event) => {
        if (event.event !== "tool_finished" || event.call_id !== "create-5") return;
        const task = store()
          .forSession(runtime.id)
          .find((t) => t.state === "active");
        if (!task) return;
        const { scheduleManagement } = state.planner.telegram(
          state,
          runtime.session,
          true,
          undefined,
          77,
        );
        for (const patch of [
          { kind: "agent" },
          { rule: input.rule },
          { delivery: "both" },
        ] as const) {
          const change = {
            action: "edit" as const,
            revision: task.revision,
            input: { ...input, rule: task.rule, delivery: "telegram" as const, ...patch },
          };
          changes.push(
            scheduleManagement.change(task.id, change, undefined).then(
              () => "changed",
              () => "blocked",
            ),
          );
        }
      },
    }),
  );
  await state.manager.wait(runtime.id);
  await Promise.all(state.finishing);
  expect(await Promise.all(changes)).toEqual(["blocked", "blocked", "blocked"]);
  const tasks = store().forSession(runtime.id);
  expect(tasks).toHaveLength(6);
  expect(tasks.filter((t) => t.state === "draft")).toHaveLength(5);
  expect(tasks.filter((t) => t.state === "active")).toMatchObject([
    {
      title: "Задача 5",
      delivery: "telegram",
      binding: { id: binding, threadId: 77 },
      kind: "reminder",
    },
  ]);
  expect(reminderReply(tasks, state.manager.events(runtime.id))).toBeUndefined();
});

test("расписания разрешённых чатов Desktop и бота, изоляция чужих чатов и тем", async () => {
  const local = await create("Локальное");
  const phone = routes.current(binding);
  if (!phone) throw Error("Нет чата");
  await create("Телефон", {}, phone);
  const other = await create("В другом чате", {}, "other");
  mkdirSync(join(tmp, "Hidden"));
  const hidden = await app.state.runtimes.get("hidden", toAbsPath(join(tmp, "Hidden")));
  app.state.planner.create(app.state, hidden, { ...input, title: "Скрытая задача" }, "manual");
  const list = await command("/planner");
  expect(list).toContain("Локальное");
  expect(list).toContain("Телефон");
  expect(list).toContain("В другом чате");
  expect(list).not.toContain("Скрытая задача");
  await command(button(other.title));
  const pause = button("Пауза");
  await command(pause, { threadId: 42 });
  expect(store().get(other.id)?.state).toBe("active");
  await detail(local.title);
  await command(button("Пауза"));
  expect(store().get(local.id)?.state).toBe("paused");
  await detail(local.title);
  await command(button("Возобновить"));
  expect(store().get(local.id)?.state).toBe("active");
});

test("устаревшая кнопка не меняет задачу, удаление требует отдельного подтверждения", async () => {
  const task = await create("Встреча");
  await detail(task.title);
  const pause = button("Пауза");
  await app.state.planner.change(app.state, task.id, { action: "pause", revision: 1 });
  await app.state.planner.change(app.state, task.id, { action: "resume", revision: 2 });
  await command(pause);
  expect(store().get(task.id)?.state).toBe("active");
  await detail(task.title);
  await command(button("Удалить"));
  expect(store().get(task.id)).not.toBeNull();
  const remove = button("Удалить");
  await command(remove);
  expect(store().get(task.id)).toBeNull();
  expect(await command(remove)).toContain("устарел");
});

test("D9.3 · длинные адреса не обрезают страницы и кнопки общего списка", async () => {
  const urls = [1, 2, 3].map((i) => `https://example.com/${"a".repeat(1750)}/${i}`);
  for (const [index, url] of urls.entries())
    await create(`Лента ${index + 1}`, {
      rule: {
        type: "event",
        source: { type: "web", url, mode: "posts" },
        intervalSeconds: 900,
        condition: { type: "always" },
      },
    });
  const seen = new Set<string>();
  let page = await command("/pause");
  for (let i = 1; i <= urls.length; i++) {
    expect(page.length).toBeLessThanOrEqual(3400);
    expect(page).toContain(`${i}/3`);
    const matches = urls.filter((url) => page.includes(url));
    expect(matches).toHaveLength(1);
    for (const url of matches) seen.add(url);
    const entries = buttons.filter((b) => b.row === "browse");
    expect(entries).toHaveLength(1);
    expect(page).toContain(entries[0]?.label ?? "");
    if (i < urls.length) page = await command(button("Далее"));
  }
  expect(seen.size).toBe(3);
  expect(await command(button("Назад"))).toContain("2/3");
  const detail = await command(button("Лента"));
  expect(detail).toContain("https://example.com/");
  expect(button("Пауза")).toBeTruthy();
});

test("D9.3 · нумерация страницы не меняет проверку закрытого заголовка события", async () => {
  await create("токен,пример", {
    rule: {
      type: "event",
      source: { type: "signal", name: "Сборка готова" },
      intervalSeconds: 60,
      condition: { type: "always" },
    },
  });
  const page = await command("/planner");
  expect(page).toContain("Откройте задачу в Luna");
  expect(page).not.toContain("пример");
  expect(buttons.some((button) => button.row === "browse")).toBe(false);
});

test("D9.3 · у смыслового поручения до подтверждения видна передача данных, секреты скрыты", async () => {
  const rule = {
    type: "event",
    source: { type: "signal", name: "Сборка" },
    intervalSeconds: 60,
    condition: { type: "semantic", text: "Пройдены все тесты" },
  } as const;
  const task = await create("Анализ", { kind: "agent", rule });
  store().update({ ...task, state: "draft" });
  for (const text of ["токен,пример", "пароль=пример", "пример\u202e", "/Users/пример/личное"]) {
    await create("Скрыто", { rule: { ...rule, condition: { type: "semantic", text } } });
  }
  const list = await command("/planner");
  expect(list).toContain("по смыслу");
  expect(list).toContain(rule.condition.text);
  expect(list).not.toMatch(/Скрыто|пример/);
  expect(list).toContain("без истории и инструментов");
  expect(buttons.filter((b) => b.row === "browse")).toHaveLength(1);
  const review = await command(button(task.title));
  expect(review.match(/Модель чата/g)).toHaveLength(1);
  for (const part of [
    "Модель чата",
    "фрагменты новых данных",
    "без истории и инструментов",
    "только при совпадении",
  ])
    expect(review).toContain(part);
  const approve = button("Подтвердить");
  expect(approve).not.toContain(rule.condition.text);
  allowed = false;
  await command(approve);
  expect(store().get(task.id)?.state).toBe("draft");
  expect(sent).toHaveLength(0);
});

test("D9.3 · скрытый ключ API не попадает в список и кнопки Telegram", async () => {
  for (const text of ["Ключ API: DEMO-VALUE", "API key: DEMO-VALUE"]) {
    await create("Скрыто", {
      rule: {
        type: "event",
        source: { type: "signal", name: "Build" },
        intervalSeconds: 60,
        condition: { type: "semantic", text },
      },
    });
  }
  const page = await command("/planner");
  expect(page.match(/Откройте задачу в Luna/g)).toHaveLength(2);
  expect(page).not.toMatch(/Скрыто|DEMO-VALUE/);
  expect(buttons.some((b) => b.row === "browse")).toBe(false);
});

test("D9.3 · Telegram учитывает заголовок карточки и не даёт подтвердить обрезанный текст", async () => {
  const task = await create("Сборка", {
    text: "x",
    rule: {
      type: "event",
      source: { type: "signal", name: "Build" },
      intervalSeconds: 60,
      condition: { type: "semantic", text: "Готов выпуск" },
    },
  });
  const draft = { ...task, state: "draft" as const };
  expect(store().update(draft)).toBe(true);
  const start = await detail(task.title);
  const text = "я".repeat(3400 - start.length + 1);
  expect(store().update({ ...draft, revision: 2, text })).toBe(true);
  const full = await detail(task.title);
  expect(full).toHaveLength(3400);
  expect(full).toContain(text);
  expect(button("Подтвердить")).toBeTruthy();
  expect(store().update({ ...draft, revision: 3, text: `${text}я` })).toBe(true);
  expect(await detail(task.title)).toContain("в Luna на компьютере");
  expect(buttons.map((b) => b.data)).toEqual(["/planner"]);
  expect(store().get(task.id)?.state).toBe("draft");
});

test("D9.3 · Telegram показывает фильтр файла, подтверждение привязано к теме и ревизии", async () => {
  const task = await create("Макеты", {
    rule: {
      type: "event",
      source: {
        type: "file",
        folder: "assets",
        pattern: "*.psd",
        event: "created",
        recursive: true,
      },
      intervalSeconds: 120,
      condition: { type: "any", text: "Обложка, титул" },
    },
  });
  store().update({ ...task, state: "draft", nextAt: null });
  const list = await command("/confirm");
  expect(list).toContain("assets/**/*.psd");
  expect(list).toContain("Обложка, титул");
  expect(await command(button(task.title))).toContain("120 с");
  const approve = button("Подтвердить");
  expect(approve).not.toContain("assets");
  expect(await command(approve, { threadId: 99 })).toContain("устарел");
  expect(store().get(task.id)?.state).toBe("draft");
  expect(await command(approve)).toContain("подтверждено");
  expect(await command(approve)).toContain("устарел");
  expect(store().get(task.id)).toMatchObject({ state: "active", revision: 3, rule: task.rule });
  expect(sent).toEqual([]);
});

test("выбор Telegram сохраняет время, ручной запуск доставляет один раз и не дублирует баннер", async () => {
  const task = await create("Поставка");
  await detail(task.title);
  await command(button("Куда"));
  await command(button("Telegram"));
  expect(store().get(task.id)).toMatchObject({
    origin: "local",
    delivery: "telegram",
    nextAt: task.nextAt,
    binding: { id: binding, historyVersion: ctx.scope.version },
  });
  await detail(task.title);
  await command(button("Запустить"));
  const run = button("Запустить");
  await Promise.all([command(run), command(run)]);
  await app.state.planner.settled();
  expect(sent).toHaveLength(1);
  expect(sent[0]?.text).toBe(input.text);
  expect(store().list().history).toHaveLength(1);
  expect(app.state.manager.get(task.sessionId)?.silent).toBe(true);
  expect(built).toEqual([]);
});

test("отзыв истории, смена версии, отключение доверия и закрытый контур отменяют управление", async () => {
  const task = await create("Защищённая");
  await detail(task.title);
  const pause = button("Пауза");
  routes.configure(binding, [{ path: root, access: "edit", chats: false }]);
  expect(await command("/planner")).not.toContain(task.title);
  routes.configure(binding, [{ path: root, access: "edit", chats: true }]);
  const scope = ctx.scopeFor(ctx.sessionId);
  if (!scope) throw Error("Нет нового доступа");
  ctx.scope = scope;
  await command(pause);
  expect(store().get(task.id)?.state).toBe("active");
  trusted = false;
  expect(await command("/planner")).not.toContain(task.title);
  trusted = true;
  app.state.env.LUNA_PLUGIN_MODE = "local";
  expect(await command("/planner")).not.toContain(task.title);
  expect(sent).toEqual([]);
});

test("отмена делает недействительной соседнюю кнопку, отзыв во время обработки отменяет паузу", async () => {
  const task = await create("Звонок");
  await detail(task.title);
  await command(button("Удалить"));
  const remove = button("Удалить");
  await command(button("Отмена"));
  expect(await command(remove)).toContain("устарел");
  await detail(task.title);
  const change = command(button("Пауза"));
  allowed = false;
  await change;
  expect(store().get(task.id)?.state).toBe("active");
});

test("отзыв истории после выбора Telegram не позволяет отправить локальное напоминание", async () => {
  const task = await create("Накладная");
  await detail(task.title);
  await command(button("Куда"));
  await command(button("Telegram"));
  expect(store().get(task.id)?.delivery).toBe("telegram");
  routes.configure(binding, [{ path: root, access: "edit", chats: false }]);
  app.state.planner.tick(app.state, task.nextAt ?? 0);
  await app.state.planner.settled();
  expect(sent).toEqual([]);
  expect(store().get(task.id)?.state).toBe("paused");
});

test("чтение без прав изменений, фильтр кнопок и закрытый текст", async () => {
  const task = await create("Проверка");
  await create("Закрытая", { text: "пароль=пример" });
  routes.configure(binding, [{ path: root, access: "read", chats: true }]);
  const scope = ctx.scopeFor(ctx.sessionId);
  if (!scope) throw Error("Нет чата");
  ctx.scope = scope;
  expect(await command("/pause")).toContain(task.title);
  expect(await command(button(task.title))).toContain("Только просмотр");
  expect(buttons.map((b) => b.data)).toEqual(["/planner"]);
  expect(await detail("Закрытая")).not.toContain("пароль");
  expect(await command("/resume")).not.toContain(task.title);
  expect(await command("/confirm")).not.toContain(task.title);
});

test("ask объясняет ограничение поручения full, оставляет паузу и скрывает запуск и возобновление", async () => {
  const rt = await app.state.runtimes.get(ctx.sessionId, root);
  rt.setAccess("full");
  const task = await create("Отчёт", { kind: "agent" });
  expect(task.access).toBe("full");
  expect(await detail(task.title)).toContain("на компьютере");
  expect(buttons.map((b) => b.label)).not.toContain("Запустить сейчас");
  await command(button("Пауза"));
  expect(store().get(task.id)?.state).toBe("paused");
  await command("/resume");
  expect(await command(button(task.title))).toContain("на компьютере");
  expect(buttons.some((b) => /Запустить|Возобновить/.test(b.label))).toBe(false);
  expect(button("Удалить")).toBeTruthy();
  routes.setControl(binding, "full");
  const scope = ctx.scopeFor(ctx.sessionId);
  if (!scope) throw Error("Нет чата");
  ctx = { ...ctx, control: "full", scope };
  await detail(task.title);
  expect(button("Запустить")).toBeTruthy();
  expect(button("Возобновить")).toBeTruthy();
});
