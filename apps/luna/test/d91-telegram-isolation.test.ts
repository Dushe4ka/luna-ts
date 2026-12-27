import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  Agent,
  type AgentOptions,
  Compactor,
  FakeProvider,
  ok,
  Policy,
  ProviderError,
  RateGate,
  type RunnableAgent,
  type RunStartOptions,
  type Tool,
  Workspace,
  writeTodos,
} from "@luna/core";
import { assistantMessage, messageText, text, userMessage } from "@luna/protocol";
import { type ChatScope, remoteAgent } from "../src/channels/agent.ts";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import type { SessionRuntime } from "../src/server/runtime.ts";
import { cleanup, makeApp, makeEnv, settle } from "./support/server.ts";

let tmp: string;
let app: LunaApp;
let runtime: SessionRuntime;
let workspace: Workspace;
let built: string[];

beforeEach(async () => {
  const fixture = makeEnv("telegram-isolation-");
  tmp = fixture.tmp;
  built = [];
  app = makeApp(fixture.env, { built });
  const project = join(tmp, "project");
  mkdirSync(project);
  workspace = new Workspace(project);
  runtime = await app.state.runtimes.get("shared", project);
});

afterEach(async () => {
  await shutdown(app);
  cleanup(tmp);
});

function agent(provider: FakeProvider, options: Partial<AgentOptions> = {}) {
  return new Agent({
    provider,
    model: "fake",
    system: "test",
    workspace,
    tools: [],
    policy: new Policy({ workspace }),
    ...options,
  });
}

function tool(name: string, invoke: Tool["invoke"]): Tool {
  return {
    name,
    mutating: false,
    description: name,
    spec: { name, description: name, parameters: { type: "object" } },
    describe: () => name,
    invoke,
  };
}

async function run(target: RunnableAgent, text: string, options: RunStartOptions = {}) {
  const { manager } = app.state;
  const info = manager.start(target, runtime.session, text, options);
  await manager.wait(runtime.id);
  await settle(app);
  return info;
}

test("Telegram оставляет /steer и результат фоновой задачи следующему локальному ходу", async () => {
  const { session, background } = runtime;
  session.append("user", { message: userMessage("локальная история") });
  session.queue("локальное уточнение");
  const step = tool("step", async (ctx) => {
    if (ctx.session !== session) throw new Error("Подмена сессии");
    const id = background.start("local", async () => "фоновый результат", { session });
    await background.wait(id);
    return ok("шаг выполнен");
  });
  const remote = new FakeProvider([FakeProvider.call("step", {}), FakeProvider.text("ответ")]);
  const info = await run(agent(remote, { telegram: true, tools: [step] }), "вопрос", {
    telegram: true,
  });
  expect(info.status).toBe("done");
  expect(remote.requests[0]?.messages).toEqual([userMessage("вопрос")]);
  expect(remote.requests[1]?.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
  expect(JSON.stringify(remote.requests[1]?.messages)).toContain("шаг выполнен");
  expect(session.messages().map(messageText)).toEqual([
    "локальная история",
    "вопрос",
    "",
    "",
    "ответ",
  ]);
  expect(session.hasQueuedInput).toBe(true);
  expect(session.turnMessages()).toEqual([]);
  expect(session.state.has("tool_state")).toBe(false);

  const local = new FakeProvider([FakeProvider.text("ok")]);
  expect((await run(agent(local), "продолжить")).status).toBe("done");
  const messages = local.requests[0]?.messages.map(messageText);
  expect(messages?.slice(-3, -1)).toEqual(["продолжить", "локальное уточнение"]);
  expect(messages?.at(-1)).toContain("фоновый результат");
  expect(session.hasQueuedInput).toBe(false);
});

type HistoryOptions = Pick<ChatScope, "shared" | "history" | "onHistory">;

function phone(provider: FakeProvider, flags: HistoryOptions, scheduled = false) {
  const { session, workdir } = runtime;
  return remoteAgent(
    app.state,
    session,
    workdir,
    {
      binding: "test",
      version: "1",
      project: workdir,
      access: "read",
      ...flags,
      noFiles: true,
    },
    () => true,
    scheduled,
    new RateGate(null),
    { provider, model: "fake" },
  );
}

test("remoteAgent добавляет видимый диалог один раз и сохраняет новый ответ в общем чате", async () => {
  const { session } = runtime;
  session.appendSubmission(userMessage("Вопрос"), userMessage("Текст вложения"), [], () => {});
  session.append("assistant", { message: FakeProvider.text("project · №8\nЛичное · №3\nОтвет") });
  session.queue("уточнение с компьютера");
  const provider = new FakeProvider([
    [
      { type: "text_delta", text: "pro" },
      { type: "text_delta", text: "ject · №4\nЛичное · №5\nНовый ответ" },
      { type: "stop", reason: "end" },
    ],
  ]);
  const remote = phone(provider, { shared: true });
  const steering = { canSend: false, pending: true };
  let accepted = 0;
  const runner: RunnableAgent = {
    run(chat, input, signal) {
      const submission = {
        turnId: "telegram-message",
        originalText: input.text,
        materials: [],
        accept() {
          accepted++;
        },
      };
      return remote.run(chat, { ...input, steering, submission }, signal);
    },
  };
  const info = await run(runner, "С телефона", { telegram: true });
  expect(info.status).toBe("done");
  expect(info.text).toBe("Новый ответ");
  expect(accepted).toBe(1);
  expect(provider.requests).toHaveLength(1);
  expect(provider.requests[0]?.messages.map(messageText)).toEqual([
    "Вопрос",
    "Ответ",
    "С телефона",
  ]);
  expect(session.messages().map(messageText).slice(-2)).toEqual(["С телефона", "Новый ответ"]);
  expect(steering).toEqual({ canSend: false, pending: true });
  expect(session.drainQueue()).toEqual(["уточнение с компьютера"]);
});

async function prior(flags: HistoryOptions, scheduled = false) {
  const provider = new FakeProvider([FakeProvider.text("ok")]);
  const remote = phone(provider, flags, scheduled);
  await remote.sideQuestion(runtime.session, "сейчас");
  return provider.requests[0]?.messages.slice(0, -1).map(messageText);
}

test("история начатого на телефоне чата учитывает ответы с компьютера, undo и redo", async () => {
  const jobs = app.state.log.channels();
  jobs.enqueue("test", "job", runtime.id, Date.now(), "Из кэша");
  jobs.mark("test", "job", "sent", "project · №1\nСтарый ответ");
  await run(phone(new FakeProvider([FakeProvider.text("Один")]), { history: true }), "Телефон", {
    telegram: true,
  });
  await run(agent(new FakeProvider([FakeProvider.text("Два")])), "Компьютер");
  // Запись доставки без видимого хода с тем же id не заменяет историю.
  expect(await prior({})).toEqual([]);
  expect(await prior({ history: true }, true)).toEqual([]);
  expect(await prior({ history: true })).toEqual(["Телефон", "Один", "Компьютер", "Два"]);
  await runtime.session.undo();
  expect(await prior({ history: true })).toEqual(["Телефон", "Один"]);
  await runtime.session.undo();
  expect(await prior({ history: true })).toEqual([]);
  await runtime.session.redo();
  expect(await prior({ history: true })).toEqual(["Телефон", "Один"]);
});

function recorded(id: string, result = `Ответ ${id}`) {
  const { session } = runtime;
  session.append("turn_started", { turn_id: id });
  session.append("user", { message: userMessage(id) });
  session.append("assistant", { message: FakeProvider.text(result) });
  session.append("turn_done", { turn_id: id });
}

test("старые пары без turnId требуют разрешения на историю компьютера", async () => {
  const { session, id } = runtime;
  session.append("user", { message: userMessage("До обновления") });
  session.append("assistant", { message: FakeProvider.text("Ответ") });
  recorded("Позже");
  expect([...session.log.dialoguePairs(id)].map((p) => p.turnId)).toEqual(["Позже", null]);
  await session.undo();
  expect(await prior({})).toEqual([]);
  let calls = 0;
  expect(await prior({ history: true, onHistory: () => calls++ })).toEqual([
    "До обновления",
    "Ответ",
  ]);
  expect(calls).toBe(1);
  const provider = new FakeProvider([]);
  expect(() =>
    phone(provider, {
      history: true,
      onHistory() {
        throw Error("Доступ отозван");
      },
    }),
  ).toThrow("Доступ отозван");
  expect(provider.requests).toHaveLength(0);
});

test("без доступа к чатам видны только собственные ходы Telegram после undo и redo", async () => {
  const { session, id } = runtime;
  const jobs = session.log.channels();
  session.log.setMeta(id, { telegram: { binding: "test", version: "phone" } });
  session.append("user", { message: userMessage("Старый чат без id") });
  session.append("assistant", { message: FakeProvider.text("Локально") });
  recorded("Компьютер");
  for (const [event, binding, chat, version, state] of [
    ["Другая привязка", "other", id, "phone", "sent"],
    ["Другой чат", "test", "other", "phone", "sent"],
    ["Зависимый", "test", id, "desktop", "sent"],
    ["Отменённый", "test", id, "phone", "cancelled"],
    ["Старый", "test", id, undefined, "sent"],
    ["Новый", "test", id, "phone", "sent"],
  ] as const) {
    recorded(event, `project · №7\nОтвет ${event}`);
    jobs.enqueue(binding, event, chat, Date.now(), event, version);
    jobs.mark(binding, event, state, `project · №7\nОтвет ${event}`);
  }
  let calls = 0;
  const options = { onHistory: () => calls++ };
  expect(await prior(options)).toEqual(["Старый", "Ответ Старый", "Новый", "Ответ Новый"]);
  await session.undo();
  expect(await prior(options)).toEqual(["Старый", "Ответ Старый"]);
  await session.undo();
  expect(await prior(options)).toEqual([]);
  await session.redo();
  expect(await prior(options)).toEqual(["Старый", "Ответ Старый"]);
  expect(calls).toBe(0);
});

test("onHistory учитывает только отобранные пары и зависимость через ответ Telegram", async () => {
  const { session, id } = runtime;
  const jobs = session.log.channels();
  session.log.setMeta(id, { telegram: { binding: "test", version: "phone" } });
  recorded("Старый локальный");
  const native: string[] = [];
  for (let i = 1; i <= 4; i++) {
    const event = String(i);
    recorded(event);
    jobs.enqueue("test", event, id, Date.now(), event, "phone");
    jobs.mark("test", event, "sent", `Ответ ${event}`);
    native.push(event, `Ответ ${event}`);
  }
  recorded("Пропустить", "[background task bg-id · label · done]");
  recorded("Скрытый");
  await session.undo();
  let calls = 0;
  const options = { history: true, onHistory: () => calls++ };
  expect(await prior(options)).toEqual(native);
  expect(calls).toBe(0);
  recorded("Компьютер");
  recorded("Компьютер снова");
  expect(await prior({ ...options, shared: true })).toContain("Компьютер");
  expect(await prior(options, true)).toEqual([]);
  expect(calls).toBe(0);
  expect(await prior(options)).toContain("Компьютер");
  expect(calls).toBe(1);
  recorded("Продолжение");
  jobs.enqueue("test", "Продолжение", id, Date.now(), "Продолжение", "desktop");
  jobs.mark("test", "Продолжение", "sent", "Ответ Продолжение");
  session.append("rewound", { turn_id: "Компьютер" });
  session.append("rewound", { turn_id: "Компьютер снова" });
  expect(await prior(options)).toEqual([...native.slice(2), "Продолжение", "Ответ Продолжение"]);
  expect(calls).toBe(2);
  expect(await prior({})).toEqual(native);
  await session.undo();
  expect(await prior(options)).toEqual(native);
  expect(calls).toBe(2);
});

test("фоновый запуск, очередь, таймер, отмена и незаконченные ответы исключаются целиком", async () => {
  const { session } = runtime;
  const reply = () => agent(new FakeProvider([FakeProvider.text("Служебный ответ")]));
  await run(agent(new FakeProvider([FakeProvider.text("Да")])), "Можно?");
  await run(reply(), "Задача", { origin: "background" });
  session.queue("Локальное уточнение");
  await run(reply(), "С уточнением");
  session.queue("[background task bg-id · local · done]\nВнутренняя информация");
  await run(reply(), "Таймер", { scheduled: "agent", silent: true });
  // Старый ход таймера без scheduled_input. Реплика из очереди была единственной user.
  session.append("turn_started", { turn_id: "timer", scheduled: true });
  session.append("user", { message: userMessage("Только очередь") });
  session.append("assistant", { message: FakeProvider.text("Таймер") });
  session.append("turn_done", { turn_id: "timer" });
  for (const end of ["cancelled", "turn_error", "unfinished"] as const) {
    session.append("turn_started", { turn_id: end });
    session.append("user", { message: userMessage("Частичный") });
    session.append("assistant", { message: FakeProvider.text("Черновик") });
    if (end !== "unfinished") session.append(end, { turn_id: end });
  }
  expect(await prior({ shared: true })).toEqual(["Можно?", "Да"]);
});

test("последний шаг с инструментом, пустая подпись и скрытая реплика не образуют пару", async () => {
  const { session } = runtime;
  for (const id of ["hidden", "tool", "image"]) {
    const turn = { turn_id: id };
    session.append("turn_started", turn);
    session.append("user", {
      message:
        id === "image"
          ? userMessage("", [{ type: "image", media_type: "image/png", data: "image" }])
          : userMessage("Вопрос"),
    });
    session.append("assistant", { message: FakeProvider.text("Промежуточный") });
    session.append("assistant", {
      hidden: id === "hidden",
      message:
        id === "tool"
          ? assistantMessage([text("Заметка"), ...FakeProvider.call("step", {}).content])
          : FakeProvider.text("Ответ"),
    });
    session.append("turn_done", turn);
  }
  expect(await prior({ shared: true })).toEqual([]);
});

test("только четыре полные пары без вложений, скрытого контекста и результатов инструментов", async () => {
  const { session } = runtime;
  for (let i = 0; i < 6; i++) {
    const turn = { turn_id: String(i) };
    session.append("turn_started", turn);
    session.append("user", {
      message: { ...userMessage(""), content: [text(`Вопрос ${i}`), text("Хук")] },
      model_message: userMessage("Подготовленное сообщение", [
        { type: "image", media_type: "image/png", data: "x".repeat(128_000) },
      ]),
      materials: [{ displayName: "Приложение" }],
    });
    session.append("assistant", {
      message: assistantMessage([text("Промежуточный"), ...FakeProvider.call("step", {}).content]),
    });
    session.append("assistant", {
      message: assistantMessage([
        { type: "thinking", text: "Мысли", signature: null, provider: null },
        text("Ответ "),
        text(String(i)),
      ]),
    });
    session.append("turn_done", turn);
  }
  for (const body of [
    "",
    "[background task bg-id · local · done]\nДанные",
    "<diagnostics>log</diagnostics>",
    "Файл\n<attached: x>\nданные\n</attached>",
  ]) {
    await run(agent(new FakeProvider([FakeProvider.text("Пропустить")])), body);
  }
  const full = spyOn(app.state.log, "records");
  try {
    expect(await prior({ shared: true })).toEqual(
      [2, 3, 4, 5].flatMap((n) => [`Вопрос ${n}`, `Ответ ${n}`]),
    );
    session.append("rewound", { turn_id: "5" });
    expect(await prior({ history: true })).toEqual(
      [1, 2, 3, 4].flatMap((n) => [`Вопрос ${n}`, `Ответ ${n}`]),
    );
    expect(full).not.toHaveBeenCalled();
  } finally {
    full.mockRestore();
  }
});

test("повторное чтение истории до лимита, ровно на четырёх парах и после него", async () => {
  const { session } = runtime;
  const expected: string[] = [];
  for (let i = 1; i <= 5; i++) {
    const turn = { turn_id: String(i) };
    const question = `Вопрос ${i}`;
    const answer = `Ответ ${i}`;
    session.append("turn_started", turn);
    session.append("user", { message: userMessage(question) });
    session.append("assistant", { message: FakeProvider.text(answer) });
    session.append("turn_done", turn);
    expected.push(question, answer);
    if (i < 4 && i !== 1) continue;
    expect(await prior({ shared: true })).toEqual(expected.slice(-8));
    expect(await prior({ shared: true })).toEqual(expected.slice(-8));
    expect(await prior({ history: true })).toEqual(expected.slice(-8));
  }
});

test("состояние инструментов Telegram разделяют только шаги одного хода", async () => {
  const plans: string[] = [];
  const inspect = tool("inspect", async (ctx) => {
    plans.push(ctx.state.todos?.[0]?.content ?? "пусто");
    return ok("ok");
  });
  const tools = [writeTodos, inspect];
  const plan = (content: string) =>
    FakeProvider.call("write_todos", { todos: [{ content, status: "pending" }] });
  const check = () => FakeProvider.call("inspect", {});
  const done = FakeProvider.text("ok");
  const local = agent(new FakeProvider([plan("локальный"), done, check(), done]), { tools });
  const remote = agent(
    new FakeProvider([check(), plan("удалённый"), check(), done, check(), done]),
    {
      telegram: true,
      tools,
    },
  );
  await run(local, "план");
  await run(remote, "первый", { telegram: true });
  await run(remote, "второй", { telegram: true });
  await run(local, "проверить");
  expect(plans).toEqual(["пусто", "удалённый", "пусто", "локальный"]);
  expect(runtime.session.todos()).toEqual([{ content: "локальный", status: "pending" }]);
});

test("onDone Telegram не сохраняет устаревшие права и не загружает локального агента", async () => {
  const { store } = app.state.runtimes;
  const saved = store.load(runtime.id, runtime.workdir);
  saved.access = "ask";
  saved.plan = true;
  store.save(saved);
  runtime.state.access = "full";
  runtime.reloadAfterTurn = true;
  const provider = new FakeProvider([FakeProvider.text("готово")]);
  const info = await run(agent(provider, { telegram: true }), "запрос", { telegram: true });
  expect(store.load(runtime.id, runtime.workdir)).toMatchObject({ access: "ask", plan: true });
  expect(built).toEqual([]);
  expect(runtime.reloadAfterTurn).toBe(true);
  expect(info).toMatchObject({ telegram: true, status: "done", text: "готово" });

  runtime.reloadAfterTurn = false;
  runtime.state.access = "edits";
  const local = await run(agent(new FakeProvider([FakeProvider.text("ok")])), "локально");
  expect(local.telegram).toBeUndefined();
  expect(store.load(runtime.id, runtime.workdir).access).toBe("edits");
});

test("отмена Telegram не закрепляет разрешение и игнорирует запрос перезагрузки", async () => {
  const rules: string[] = [];
  const policy = new Policy({ workspace, access: "ask", persistRule: (rule) => rules.push(rule) });
  const step = tool("step", async (ctx) => {
    ctx.emit({ event: "reload_requested" });
    runtime.session.cancelTurn();
    return ok("ok");
  });
  const provider = new FakeProvider([FakeProvider.call("step", {})]);
  const remote = agent(provider, {
    telegram: true,
    tools: [{ ...step, requiresApproval: true }],
    policy,
    approver: async () => ({ type: "approve", always: "step:*" }),
  });
  const info = await run(remote, "запрос", { telegram: true });
  expect(info).toMatchObject({ telegram: true, status: "cancelled" });
  const events = app.state.manager.events(runtime.id).map((event) => event.event);
  expect(events).toContain("approval_needed");
  expect(events).toContain("reload_requested");
  expect(rules).toEqual([]);
  expect(policy.rules.allow).not.toContain("step:*");
  expect(runtime.reloadRequested).toBe(false);
  expect(built).toEqual([]);
});

test("переполнение контекста Telegram по расписанию не затрагивает общую историю", async () => {
  runtime.reloadAfterTurn = true;
  runtime.session.queue("локальное");
  runtime.session.append("user", { message: userMessage("локальная история") });
  const provider = new FakeProvider([[new ProviderError("переполнение", "context_length", 400)]]);
  const summary = new FakeProvider([FakeProvider.text("сводка")]);
  const compactor = new Compactor({ threshold: 0, keepTurns: 0, provider: summary });
  const remote = agent(provider, { telegram: true, compactor });
  expect(remote.request(runtime.session).messages).toEqual([]);
  const info = await run(remote, "таймер", {
    telegram: true,
    scheduled: "agent",
    silent: true,
  });
  expect(info).toMatchObject({ status: "failed", telegram: true, scheduled: "agent" });
  expect(summary.requests).toHaveLength(0);
  expect(provider.requests).toHaveLength(1);
  expect(provider.requests[0]?.messages.map(messageText)).toEqual([
    expect.stringContaining("таймер"),
  ]);
  expect(runtime.session.drainQueue()).toEqual(["локальное"]);
  expect(runtime.session.messages().map(messageText)).toEqual(["локальная история"]);
  expect(built).toEqual([]);
  expect(runtime.reloadAfterTurn).toBe(true);
});
