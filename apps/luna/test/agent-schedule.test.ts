import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ACCESS_LEVELS, FakeProvider, newToolState, sanitizeSchema } from "@luna/core";
import { resultText } from "@luna/protocol";
import { scheduleInput } from "../src/extensions/schedule.ts";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import { makeSessionBuild, type SessionRuntime } from "../src/server/runtime.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

const name = "schedule_task";
const base = { task_title: "Итоги", text: "Составь сводку." };
const repeat = { ...base, type: "repeat", days: [1, 2, 3, 4, 5], time: "09:00" };
let tmp: string;
let app: LunaApp;
let rt: SessionRuntime;
let provider: FakeProvider;
const tasks = () => app.state.log.planner().forSession(rt.id);

beforeEach(async () => {
  const root = makeEnv("agent-schedule-");
  tmp = root.tmp;
  const { env } = root;
  const wd = join(tmp, "project");
  mkdirSync(join(wd, ".luna"), { recursive: true });
  provider = new FakeProvider([]);
  app = makeApp(env, { wrap: () => provider });
  rt = await app.state.runtimes.get("chat", wd);
});

afterEach(async () => {
  await shutdown(app);
  cleanup(tmp);
});

async function turn(
  origin = "message",
  args: Record<string, unknown> = repeat,
  prompt = "По будням в 9 присылай сводку.",
) {
  provider = new FakeProvider([FakeProvider.call(name, args), FakeProvider.text("готово")]);
  const { agent } = await rt.bundle();
  const { manager } = app.state;
  const approvals: string[] = [];
  let turnId = "";
  const unsubscribe = manager.subscribe(rt.id, (event) => {
    if (event.event === "turn_started") turnId = event.turn_id;
    if (event.event === "approval_needed") {
      for (const request of event.value.action_requests) {
        approvals.push(request.call_id);
        rt.session.decide(request.call_id, { type: "reject" });
      }
    }
  });
  try {
    manager.start(agent, rt.session, prompt, { origin });
    await manager.wait(rt.id);
  } finally {
    unsubscribe();
  }
  expect(approvals).toEqual([]);
  const results = rt.session
    .messages()
    .flatMap(({ content }) => content.filter((b) => b.type === "tool_result"));
  expect(results).toHaveLength(1);
  const result = results[0];
  if (!result) throw new Error("missing tool result");
  return { turnId, error: result.is_error, text: resultText(result) };
}

test("D9.3 · по просьбе о новых публикациях в чате остаётся черновик без проверки сайта", async () => {
  rt.setAccess("ask");
  const url = "https://example.com/blog";
  const preview = spyOn(app.state.planner, "previewEvent").mockRejectedValue(
    new Error("unexpected preview"),
  );
  try {
    const { error, text, turnId } = await turn(
      "message",
      {
        ...base,
        kind: "reminder",
        text: "Новая публикация!",
        type: "event",
        source: "web",
        url,
        web_mode: "posts",
        interval_seconds: 300,
        condition: "contains",
        condition_text: "космос",
      },
      `Когда на сайте ${url} появится пост про космос, сообщи мне.`,
    );
    expect(error).toBe(false);
    const rule = {
      type: "event",
      source: { type: "web", url, mode: "posts" },
      intervalSeconds: 300,
      condition: { type: "contains", text: "космос" },
    };
    expect(JSON.parse(text)).toMatchObject({
      rule,
      kind: "reminder",
      state: "draft",
      nextAt: null,
    });
    expect(tasks()).toMatchObject([
      { rule, turnId, state: "draft", notify: true, delivery: "local" },
    ]);
    expect(preview).not.toHaveBeenCalled();
    const request = provider.requests[0];
    for (const hint of [
      "type=event",
      "web_mode=posts",
      "source=file",
      "source=signal",
      "condition=csv",
      "https://",
      "without a model",
    ])
      expect(request?.system).toContain(hint);
    expect(
      request?.tools
        .map((t) => t.name)
        .filter((name) => /schedule|event/.test(name))
        .sort(),
    ).toEqual(["change_schedule", "list_schedules", "schedule_task"]);
    for (const tool of ["schedule_task", "change_schedule"]) {
      const schema = request?.tools.find((t) => t.name === tool)?.parameters;
      expect(schema).toMatchObject({
        type: "object",
        additionalProperties: false,
        required:
          tool === "schedule_task" ? ["task_title", "text", "type"] : ["id", "revision", "action"],
      });
      expect(sanitizeSchema(schema)).toMatchObject({
        properties: {
          type: { enum: ["once", "repeat", "cron", "event"] },
          source: { enum: ["file", "web", "signal"] },
          condition: { enum: ["always", "contains", "any", "all", "csv", "semantic"] },
          interval_seconds: { type: "integer" },
          recursive: { type: "boolean" },
          signal_name: { type: "string" },
          threshold: { type: "number" },
        },
      });
      expect(JSON.stringify(schema)).not.toMatch(/oneOf|anyOf|\$ref|binding|preview|emitEvent/);
    }
  } finally {
    preview.mockRestore();
  }
});

test("D9.3 · пример OpenAI есть в промпте, адрес и смысловой критерий задаёт сама модель", async () => {
  rt.setAccess("ask");
  const url = "https://openai.com/news/rss.xml";
  const criterion = "Вышла новая модель OpenAI, исключи слухи";
  const prompt = "Когда выйдет новая модель OpenAI, сообщи в Telegram";
  const args = {
    task_title: "Модели OpenAI",
    text: "Новый релиз",
    type: "event",
    source: "web",
    kind: "reminder",
    delivery: "telegram",
    condition: "semantic",
    condition_text: criterion,
  };
  expect(() => scheduleInput(args, Date.now())).toThrow("public https://");
  app.state.planner.setDelivery({
    resolve: () => ({ id: "pair", version: 1 }),
    async send() {
      throw Error("unexpected delivery");
    },
  });
  const { error, text } = await turn("message", { ...args, url }, prompt);
  expect(error).toBe(false);
  const system = provider.requests[0]?.system;
  for (const hint of [
    url,
    "condition=semantic",
    "kind=reminder",
    "delivery=telegram",
    "never invent sources",
    "no chat history or tools",
  ])
    expect(system).toContain(hint);
  expect(provider.requests).toHaveLength(2);
  const rule = {
    type: "event",
    source: { type: "web", url, mode: "posts" },
    intervalSeconds: 900,
    condition: { type: "semantic", text: criterion },
  };
  expect(tasks()).toMatchObject([{ state: "draft", kind: "reminder", delivery: "telegram", rule }]);
  expect(JSON.parse(text).rule).toEqual(rule);
  expect(JSON.parse(text).message).toContain("без истории и инструментов");
  expect(text).not.toContain("pair");
});

test("D9.3 · полный доступ сразу включает смысловое напоминание и сообщает о модели", async () => {
  rt.setAccess("full");
  const { text, error } = await turn(
    "message",
    {
      task_title: "Сборка",
      text: "Готов выпуск",
      kind: "reminder",
      type: "event",
      source: "signal",
      signal_name: "Build",
      condition: "semantic",
      condition_text: "Готов стабильный выпуск",
    },
    "Сообщи о стабильном выпуске по сигналу Build",
  );
  expect(error).toBe(false);
  expect(tasks()).toMatchObject([{ state: "active", kind: "reminder", delivery: "local" }]);
  expect(provider.requests).toHaveLength(2);
  expect(provider.requests[0]?.system).toContain("no chat history or tools");
  const message = JSON.parse(text).message;
  expect(message).toContain("фрагменты новых данных без истории и инструментов");
  expect(message).toContain("Один запрос на проверку и сводку");
  const finish = app.state.manager.events(rt.id).find((e) => e.event === "tool_finished");
  expect(finish?.detail).toBe(message);
});

test("D9.3 · смысловое условие сохраняется одной фразой на всех источниках", () => {
  const semantic = { ...base, type: "event", condition: "semantic", kind: "agent" };
  const criterion = "Я".repeat(512);
  for (const source of [
    { source: "web", url: "https://example.com/releases", web_mode: "change" },
    { source: "web", url: "https://example.com/feed", web_mode: "posts" },
    { source: "file", folder: ".", file_event: "written" },
    { source: "signal", signal_name: "Сборка" },
  ]) {
    const input = (condition_text?: string) =>
      scheduleInput({ ...semantic, ...source, condition_text }, Date.now());
    expect(input(`  ${criterion}  `).rule).toMatchObject({
      source: { type: source.source },
      condition: { type: "semantic", text: criterion },
    });
    for (const invalid of [undefined, "", "  ", "а\nб", `${criterion}я`])
      expect(() => input(invalid)).toThrow();
  }
});

test("D9.3 · произвольное расширение, все файлы и CSV с порогом 0", async () => {
  const invoke = await direct();
  const args = { type: "event", kind: "agent", source: "file", folder: ".", interval_seconds: 10 };
  for (const event of ["created", "changed", "deleted", "written"] as const) {
    expect((await invoke({ ...args, file_event: event })).isError).toBe(false);
    expect(tasks()[0]?.rule).toEqual({
      type: "event",
      intervalSeconds: 10,
      condition: { type: "always" },
      source: { type: "file", folder: ".", pattern: "*", event, recursive: false },
    });
  }
  expect(
    (await invoke({ ...args, folder: "models", pattern: "*.blend", recursive: true })).isError,
  ).toBe(false);
  expect(tasks()[0]).toMatchObject({
    kind: "agent",
    rule: { source: { folder: "models", pattern: "*.blend", event: "written", recursive: true } },
  });
  expect(
    (await invoke({ ...args, pattern: "*.csv", condition: "csv", threshold: 0 })).isError,
  ).toBe(false);
  expect(tasks()[0]?.rule).toMatchObject({ condition: { type: "csv", threshold: 0 } });
  expect(provider.requests).toHaveLength(0);
});

test("D9.3 · созданное в чате поручение получает имя нового файла только после подтверждения", async () => {
  rt.setAccess("ask");
  const text = "Проверь имя макета по правилам проекта.";
  provider = new FakeProvider([
    FakeProvider.call(name, {
      task_title: "Макет",
      text,
      type: "event",
      kind: "agent",
      source: "file",
      folder: ".",
      pattern: "*.blend",
      file_event: "created",
      interval_seconds: 10,
    }),
    FakeProvider.text("Подтвердите правило."),
    FakeProvider.text("Имя проверено."),
  ]);
  const { state } = app;
  const { agent } = await rt.bundle();
  state.manager.start(agent, rt.session, "Когда появится файл .blend, проверь имя.", {
    origin: "message",
  });
  await state.manager.wait(rt.id);
  await Promise.all(state.finishing);
  const [draft] = tasks();
  if (!draft) throw Error("Нет черновика");
  const tick = async (now: number) => {
    state.planner.tick(state, now);
    await state.planner.settled();
  };
  await tick(Date.now());
  expect(draft.state).toBe("draft");
  expect(state.log.planner().list().history).toHaveLength(0);
  await state.planner.change(state, draft.id, { action: "approve", revision: draft.revision });
  const start = Date.now();
  await tick(start);
  expect(provider.requests).toHaveLength(2);
  writeFileSync(join(rt.workdir, "moon.blend"), new Uint8Array([0, 1, 255]));
  await tick(start + 10000);
  await tick(start + 20000);
  expect(provider.requests).toHaveLength(3);
  const request = JSON.stringify(provider.requests[2]?.messages.at(-1));
  expect(request).toContain("moon.blend");
  expect(request).toContain(text);
  expect(tasks()[0]?.text).toBe(text);
});

test("D9.3 · пустые строки в неиспользуемых полях не меняют тип расписания", async () => {
  const invoke = await direct();
  const empty = { folder: "", pattern: "", url: "", signal_name: "", condition_text: "" };
  expect((await invoke({ ...repeat, ...empty })).isError).toBe(false);
  expect(tasks()[0]?.rule.type).toBe("repeat");
  expect((await invoke({ ...empty, type: "event", source: "file", folder: "." })).isError).toBe(
    false,
  );
  expect(tasks()[0]?.rule).toMatchObject({
    source: { type: "file", folder: ".", pattern: "*" },
    condition: { type: "always" },
  });
});

test("D9.3 · не смешивает источники, фильтры и время, не принимает служебные поля", async () => {
  const invoke = await direct();
  const signal = { type: "event", source: "signal", signal_name: "релиз" };
  const file = { type: "event", source: "file", folder: "." };
  const web = { type: "event", source: "web", url: "https://example.com" };
  for (const args of [
    { type: "event" },
    { ...signal, signal_name: "" },
    { ...signal, interval_seconds: 61 },
    { ...signal, interval_seconds: 0 },
    { ...signal, folder: "." },
    { ...signal, time: "12:00" },
    { ...signal, in_seconds: 5 },
    { ...signal, miss: "skip" },
    { ...signal, condition: "any", condition_text: "луна, ,марс" },
    { ...signal, condition: "all" },
    { ...signal, condition_text: "x" },
    { ...signal, condition: "csv", threshold: 10 },
    { ...signal, binding: "x" },
    { ...signal, preview: true },
    { ...signal, expectedBinding: "x" },
    { ...file, url: web.url },
    { ...file, folder: "../inbox" },
    { ...file, pattern: "dir/*.csv" },
    { ...file, interval_seconds: 9 },
    { ...file, interval_seconds: 86401 },
    { ...file, threshold: 0 },
    { ...file, condition: "csv", threshold: 10, file_event: "deleted" },
    { ...web, interval_seconds: 59 },
    { ...web, interval_seconds: 604801 },
    { ...web, interval_seconds: 60.5 },
    { ...web, recursive: true },
    { ...repeat, source: "web" },
    { ...repeat, threshold: 0 },
  ])
    expect((await invoke(args)).isError).toBe(true);
  expect(tasks()).toEqual([]);
});

test("D9.3 · только публичный https:// без учётных данных и секретных параметров", () => {
  const rule = (url: string) =>
    scheduleInput({ ...base, type: "event", source: "web", url }, Date.now()).rule;
  for (const url of [
    "http://example.com",
    "https://user:pass@example.com",
    "https://localhost/feed",
    "https://127.0.0.1",
    "https://[::1]/",
    "https://192.168.0.1",
    "https://host.local/",
    "https://example.com/feed?token=private",
    "https://example.com/feed?api_key=private",
    "https://example.com/feed?session=private",
  ])
    expect(() => rule(url)).toThrow("public https://");
  const url = "https://example.com/feed?topic=music";
  expect(rule(url)).toMatchObject({ source: { type: "web", mode: "posts", url } });
});

for (const access of ACCESS_LEVELS) {
  test(`schedule_task · ${access} — один вызов без второго подтверждения, карточка привязана к ходу`, async () => {
    rt.setAccess(access);
    const { turnId, error, text } = await turn();
    expect(error).toBe(false);
    expect(turnId).toBeTruthy();
    const saved = tasks();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      kind: "agent",
      title: base.task_title,
      text: base.text,
      turnId,
      rule: { type: "repeat", days: repeat.days, time: repeat.time },
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      miss: "once",
      notify: true,
    });
    const active = access === "full";
    expect(JSON.parse(text)).toMatchObject({
      id: saved[0]?.id,
      state: active ? "active" : "draft",
      nextAt: saved[0]?.nextAt,
    });
    expect(text).toContain(active ? "Запланировано" : "Черновик");
    if (!active) expect(text).not.toContain("Запланировано");
    const request = provider.requests[0];
    expect(request?.system).toContain(name);
    expect(request?.system).toContain("Only active");
    const schema = request?.tools.find((t) => t.name === name)?.parameters;
    expect(sanitizeSchema(schema)).toMatchObject({
      type: "object",
      required: ["task_title", "text", "type"],
      properties: { task_title: { type: "string" }, days: { items: { type: "integer" } } },
    });
    expect(JSON.stringify(schema)).not.toMatch(/oneOf|anyOf|\$ref/);
  });
}

async function direct() {
  const { agent } = await rt.bundle();
  const tool = agent.tool(name);
  if (!tool) throw new Error("missing schedule_task");
  // Вне AgentManager нет пользовательского хода. Подставляем запись в тестовую БД
  // через ручной вход планировщика, сам инструмент и его схема остаются штатными.
  rt.scheduleTask = (input, turnId) =>
    app.state.planner.create(app.state, rt, input, "manual", turnId);
  return (args: Record<string, unknown>) =>
    tool.invoke(
      {
        agent,
        session: rt.session,
        sessionId: rt.id,
        turnId: "direct",
        callId: "call",
        signal: new AbortController().signal,
        workspace: agent.workspace,
        sandbox: agent.sandbox,
        state: newToolState(),
        emit: () => {},
      },
      { ...base, ...args },
    );
}

test("прямой вызов без модели — задержка с переходом через полночь, разовая и cron", async () => {
  const invoke = await direct();
  const clock = spyOn(Date, "now").mockReturnValue(Date.UTC(2030, 0, 1, 20, 57, 12, 345));
  try {
    expect(
      (
        await invoke({
          type: "once",
          in_minutes: 5,
          zone: "Europe/Moscow",
          miss: "once",
          notify: false,
        })
      ).isError,
    ).toBe(false);
    expect(tasks()[0]).toMatchObject({
      rule: {
        type: "once",
        date: "2030-01-02",
        time: "00:02",
        atMs: Date.UTC(2030, 0, 1, 21, 2, 12, 345),
      },
      zone: "Europe/Moscow",
      nextAt: Date.UTC(2030, 0, 1, 21, 2, 12, 345),
      miss: "once",
      notify: false,
    });
    const once = { type: "once", date: "2030-01-03", time: "12:00" } as const;
    expect(
      (await invoke({ ...once, zone: "UTC", days: [], cron: "", in_minutes: 0 })).isError,
    ).toBe(false);
    expect(tasks()[0]?.rule).toEqual(once);
    const cron = { type: "cron", cron: "*/15 * * * *" } as const;
    expect((await invoke({ ...cron, date: null, time: "", days: [], zone: "UTC" })).isError).toBe(
      false,
    );
    expect(tasks()[0]?.rule).toEqual(cron);
    expect(provider.requests).toHaveLength(0);
  } finally {
    clock.mockRestore();
  }
});

test("короткие напоминания — точная задержка, дробные минуты и защита от повторов", async () => {
  const invoke = await direct();
  const now = Date.UTC(2030, 0, 1, 23, 59, 58, 125);
  const clock = spyOn(Date, "now").mockReturnValue(now);
  const reminder = { type: "once", kind: "reminder", zone: "UTC", text: "Пора!" };
  try {
    expect((await invoke({ ...reminder, in_seconds: 5 })).isError).toBe(false);
    expect(tasks()[0]?.nextAt).toBe(now + 5000);
    clock.mockReturnValue(now + 250);
    expect((await invoke({ ...reminder, in_seconds: 5 })).isError).toBe(true);
    expect((await invoke({ ...reminder, in_minutes: 0.5 })).isError).toBe(false);
    expect((await invoke({ ...reminder, in_seconds: 30 })).isError).toBe(true);
    expect((await invoke({ ...reminder, in_seconds: 0.5 })).isError).toBe(false);
    expect(
      tasks()
        .map((t) => t.nextAt)
        .sort(),
    ).toEqual([now + 750, now + 5000, now + 30250]);
    expect(provider.requests).toHaveLength(0);
  } finally {
    clock.mockRestore();
  }
});

test("явное решение пропускать запуски сохраняется при создании из чата", async () => {
  const invoke = await direct();
  expect((await invoke({ ...repeat, miss: "skip" })).isError).toBe(false);
  expect(tasks()[0]?.miss).toBe("skip");
});

test("при переводе часов задержка не превращается в запуск на час раньше", async () => {
  const invoke = await direct();
  const args = { type: "once", in_minutes: 60, zone: "America/New_York" };
  const clock = spyOn(Date, "now").mockReturnValue(Date.UTC(2030, 2, 10, 6, 30));
  try {
    expect((await invoke(args)).isError).toBe(false);
    expect(tasks()[0]?.rule).toEqual({
      type: "once",
      date: "2030-03-10",
      time: "03:30",
      atMs: Date.UTC(2030, 2, 10, 7, 30),
    });
    // При осеннем переходе 01:30 встречается дважды. atMs сохраняет второе вхождение.
    clock.mockReturnValue(Date.UTC(2030, 10, 3, 4, 30));
    expect((await invoke({ ...args, in_minutes: 120 })).isError).toBe(false);
    expect(tasks()[0]?.rule).toEqual({
      type: "once",
      date: "2030-11-03",
      time: "01:30",
      atMs: Date.UTC(2030, 10, 3, 6, 30),
    });
    expect(tasks()[0]?.nextAt).toBe(Date.UTC(2030, 10, 3, 6, 30));
  } finally {
    clock.mockRestore();
  }
});

test("ошибочные, неоднозначные расписания и служебные поля не передаются на сохранение", async () => {
  const invoke = await direct();
  for (const args of [
    { type: "once", date: "2020-02-20", time: "12:00" },
    { type: "once", in_minutes: 0 },
    { type: "once", in_minutes: -1 },
    { type: "once", in_minutes: Number.MAX_SAFE_INTEGER },
    { type: "once", in_minutes: 1, zone: "Not/A_Zone" },
    { type: "once", in_minutes: 1, atMs: 1 },
    { type: "once", in_seconds: -1 },
    { type: "once", in_seconds: 0 },
    { type: "once", in_seconds: 3, in_minutes: 1 },
    { type: "once", in_seconds: 3, time: "10:00" },
    { type: "once", in_seconds: 3, date: "2090-01-01" },
    { ...repeat, in_seconds: 10 },
    { type: "once", in_minutes: 5, time: "09:00" },
    { ...repeat, days: [7] },
    { ...repeat, days: [] },
    { ...repeat, days: ["1"] },
    { ...repeat, zone: "Not/A_Zone" },
    { ...repeat, time: "25:00" },
    { ...repeat, text: "  " },
    { ...repeat, access: "full" },
    { ...repeat, state: "active" },
    { type: "cron", cron: "70 * * * *" },
    { type: "cron", cron: "0 9 * * *", days: [1] },
  ])
    expect((await invoke(args)).isError).toBe(true);
  expect(tasks()).toEqual([]);
});

test("без серверного обработчика нет ни схемы, ни инструкции", async () => {
  rt.scheduleTask = undefined;
  const bundle = await makeSessionBuild({ env: rt.env, providerFactory: () => provider })(rt);
  try {
    expect(bundle.agent.toolNames).not.toContain(name);
    expect(bundle.agent.systemPrompt(rt.session)).not.toContain(name);
  } finally {
    await bundle.close();
  }
});

test("автоматический ход не создаёт расписание даже при полном доступе", async () => {
  rt.setAccess("full");
  const result = await turn("background");
  expect(result.error).toBe(true);
  expect(tasks()).toEqual([]);
});

test("отзыв или замена обработчика действует без пересборки", async () => {
  const invoke = await direct();
  const create = rt.scheduleTask;
  rt.scheduleTask = undefined;
  expect((await invoke(repeat)).isError).toBe(true);
  expect(tasks()).toEqual([]);
  rt.scheduleTask = create;
  expect((await invoke(repeat)).isError).toBe(false);
  expect(tasks()).toHaveLength(1);
});

test("/plan запрещает создание даже при полном доступе", async () => {
  rt.setAccess("full");
  rt.state.plan = true;
  expect((await turn()).text).toContain("plan mode");
  expect(tasks()).toEqual([]);
});

test("явный запрет сохраняется даже при полном доступе", async () => {
  rt.setAccess("full");
  writeFileSync(join(rt.workdir, ".luna", "permissions.toml"), 'deny = ["schedule_task:*"]');
  expect((await turn()).text).toContain("permission rule");
  expect(tasks()).toEqual([]);
});

test.skipIf(Bun.which("git") === null)(
  "даже unsafe-субагент не наследует инструмент и промпт",
  async () => {
    writeFileSync(
      join(rt.workdir, ".luna", "subagents.toml"),
      '[subagent.worker]\ndescription="worker"\nprompt="work"\nunsafe=true\ntools=["schedule_task","change_schedule","list_schedules"]\n',
    );
    provider = new FakeProvider([FakeProvider.call(name, repeat), FakeProvider.text("готово")]);
    const { agent, runner } = await rt.bundle();
    expect(agent.toolNames).toContain(name);
    const result = await runner.run(agent, rt.session, "worker", "work");
    expect(result.ok).toBe(false);
    expect(result.error).toContain(name);
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]?.tools.map((t) => t.name)).not.toContain(name);
    expect(provider.requests[0]?.system).not.toContain(name);
    for (const key of ["change_schedule", "list_schedules"]) {
      expect(provider.requests[0]?.tools.map((t) => t.name)).not.toContain(key);
      expect(provider.requests[0]?.system).not.toContain(key);
    }
    expect(tasks()).toEqual([]);
  },
);
