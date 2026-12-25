import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ACCESS_LEVELS, FakeProvider, newToolState, sanitizeSchema } from "@luna/core";
import { resultText } from "@luna/protocol";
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

async function turn(origin = "message") {
  provider = new FakeProvider([FakeProvider.call(name, repeat), FakeProvider.text("готово")]);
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
    manager.start(agent, rt.session, "По будням в 9 присылай сводку.", { origin });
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
