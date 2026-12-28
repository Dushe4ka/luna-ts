import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ACCESS_LEVELS, type ApprovalDecision, FakeProvider, type ScriptItem } from "@luna/core";
import {
  type ApprovalRequest,
  resultText,
  type ScheduledTask,
  type ScheduleInput,
} from "@luna/protocol";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import type { SessionRuntime } from "../src/server/runtime.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

let tmp: string;
let app: LunaApp;
let rt: SessionRuntime;
let provider: FakeProvider;
const store = () => app.state.log.planner();
const tasks = () => store().forSession(rt.id);
const reminder: ScheduleInput = {
  kind: "reminder",
  title: "Тренировка",
  text: "Пора на тренировку!",
  rule: { type: "repeat", days: [1, 3, 5], time: "18:00" },
  zone: "Europe/Moscow",
  miss: "once",
  notify: false,
};
function seed(over: Partial<ScheduleInput> = {}, runtime = rt) {
  return app.state.planner.create(app.state, runtime, { ...reminder, ...over }, "manual");
}

beforeEach(async () => {
  const root = makeEnv("agent-schedule-management-");
  tmp = root.tmp;
  const wd = join(tmp, "project");
  mkdirSync(join(wd, ".luna"), { recursive: true });
  app = makeApp(root.env, { wrap: () => provider });
  rt = await app.state.runtimes.get("chat", wd);
  rt.setAccess("full");
});
afterEach(async () => {
  await shutdown(app);
  cleanup(tmp);
});

const list = (id = "list", offset = 0) => FakeProvider.call("list_schedules", { offset }, id);
const change = (
  { id, revision }: ScheduledTask,
  action: string,
  patch: Record<string, unknown> = {},
  call = "change",
) => FakeProvider.call("change_schedule", { id, revision, action, ...patch }, call);

async function chat(
  calls: ScriptItem[],
  options: {
    decision?: ApprovalDecision;
    onReview?: (request: ApprovalRequest) => void;
    background?: boolean;
    prompt?: string;
  } = {},
) {
  provider = new FakeProvider([...calls, FakeProvider.text("готово")]);
  const { agent } = await rt.bundle();
  const approvals: ApprovalRequest[] = [];
  const { manager } = app.state;
  const unsubscribe = manager.subscribe(rt.id, (event) => {
    if (event.event !== "approval_needed") return;
    for (const request of event.value.action_requests) {
      approvals.push(request);
      options.onReview?.(request);
      rt.session.decide(request.call_id, options.decision ?? { type: "approve" });
    }
  });
  try {
    manager.start(agent, rt.session, options.prompt ?? "Не напоминай про тренировку", {
      origin: options.background ? "background" : "message",
    });
    await manager.wait(rt.id);
    await Promise.all(app.state.finishing);
  } finally {
    unsubscribe();
  }
  const results = rt.session
    .messages()
    .flatMap((m) => m.content.filter((b) => b.type === "tool_result"));
  expect(results).toHaveLength(calls.length);
  return {
    approvals,
    errors: results.map((r) => r.is_error),
    texts: results.map(resultText),
  };
}

for (const access of ACCESS_LEVELS) {
  test(`Не напоминай про тренировку · ${access} — одно удаление в текущем чате`, async () => {
    rt.setAccess(access);
    const workout = seed();
    const coffee = seed({ title: "Кофе", text: "Пора выпить кофе!" });
    const other = await app.state.runtimes.get("other", rt.workdir);
    const foreign = seed({}, other);
    const { approvals, errors, texts } = await chat([list(), change(workout, "delete")]);
    expect(errors).toEqual([false, false]);
    expect(approvals).toHaveLength(access === "full" ? 0 : 1);
    if (access !== "full") {
      expect(approvals[0]).toMatchObject({ name: "change_schedule", suggested_rule: "" });
      expect(approvals[0]?.description).toContain("Удалить");
      expect(approvals[0]?.description).toContain(workout.title);
    }
    expect(texts[0]).toContain(workout.id);
    expect(texts[0]).not.toContain(foreign.id);
    expect(texts[0]).not.toContain("reviewId");
    expect(JSON.parse(texts[1] ?? "")).toEqual({ id: workout.id, deleted: true });
    expect(tasks()).toEqual([coffee]);
    expect(store().get(foreign.id)).toEqual(foreign);
    expect(provider.requests[0]?.system).toContain("several plausible matches");
    expect(provider.requests[0]?.system).toContain("delete only the matching task");
  });
}

for (const [delivery, replacement] of [
  ["telegram", { id: "pair-B", version: 1 }],
  ["both", { id: "pair-A", version: 2 }],
  ["telegram", null],
] as const) {
  test(`правка local → ${delivery} учитывает привязку на момент запроса подтверждения (${replacement?.id ?? "без смены"})`, async () => {
    rt.setAccess("ask");
    const task = seed();
    const { state } = app;
    const original = { id: "pair-A", version: 1 };
    let current = original;
    const sent: string[] = [];
    state.planner.setDelivery({
      resolve: () => current,
      async send({ binding }) {
        sent.push(binding.id);
        return "sent";
      },
    });
    const { errors, approvals, texts } = await chat([list(), change(task, "edit", { delivery })], {
      onReview() {
        if (!replacement) return;
        state.planner.revoke(state, original);
        current = replacement;
      },
    });
    expect(approvals).toHaveLength(1);
    expect(JSON.stringify([texts, approvals])).not.toContain(original.id);
    expect(errors).toEqual([false, !!replacement]);
    if (replacement) expect(tasks()).toEqual([task]);
    else expect(tasks()).toMatchObject([{ delivery, binding: original }]);
    state.planner.tick(state, task.nextAt ?? 0);
    await state.planner.settled();
    expect(sent).toEqual(replacement ? [] : [original.id]);
  });
}

test("авто — всегда и allow не заменяют следующее разовое подтверждение", async () => {
  rt.setAccess("auto");
  writeFileSync(join(rt.workdir, ".luna", "permissions.toml"), 'allow = ["change_schedule:*"]');
  const a = seed();
  const b = seed({ title: "Кофе" });
  const { errors, approvals } = await chat(
    [list(), change(a, "pause"), change(b, "pause", {}, "second")],
    { decision: { type: "approve", always: "change_schedule:*" } },
  );
  expect(errors).toEqual([false, false, false]);
  expect(approvals).toHaveLength(2);
  expect(tasks().every((t) => t.state === "paused")).toBe(true);
});

test("отказ пользователя сохраняет напоминание", async () => {
  rt.setAccess("auto");
  const task = seed();
  const { errors, approvals } = await chat([list(), change(task, "delete")], {
    decision: { type: "reject" },
  });
  expect(approvals).toHaveLength(1);
  expect(errors).toEqual([false, true]);
  expect(tasks()).toEqual([task]);
});

test("устаревшее подтверждение не удаляет новую ревизию", async () => {
  rt.setAccess("ask");
  const task = seed();
  const { errors, approvals } = await chat([list(), change(task, "delete")], {
    onReview: () => {
      store().update({ ...task, title: "Новая версия" });
    },
  });
  expect(approvals).toHaveLength(1);
  expect(errors).toEqual([false, true]);
  expect(tasks()[0]).toMatchObject({ title: "Новая версия", revision: 2 });
});

test("требуются id и revision из списка, чужие задачи и немедленный запуск запрещены", async () => {
  const task = seed();
  const other = seed({}, await app.state.runtimes.get("other", rt.workdir));
  const { errors } = await chat([
    change(task, "delete"),
    list(),
    change(other, "delete", {}, "foreign"),
    change(task, "delete", { revision: 2 }, "stale"),
    change(task, "run", {}, "run"),
    change(task, "delete", { text: "неправильные поля" }, "mixed"),
  ]);
  expect(errors).toEqual([true, false, true, true, true, true]);
  expect(tasks()).toEqual([task]);
  expect(store().get(other.id)).toEqual(other);
});

test("частичная правка текста и дней сохраняет время, вид, уведомления и идентификатор", async () => {
  rt.setAccess("edits");
  const task = seed();
  const patch = { text: "Пора в бассейн!", days: [0, 6] };
  const { errors, approvals } = await chat([list(), change(task, "edit", patch)], {
    prompt: "Измени дни и текст",
  });
  expect(errors).toEqual([false, false]);
  expect(approvals).toHaveLength(1);
  expect(approvals[0]?.description).toContain("вс, сб 18:00");
  expect(approvals[0]?.description).toContain(patch.text);
  expect(tasks()).toHaveLength(1);
  expect(tasks()[0]).toMatchObject({
    id: task.id,
    revision: 2,
    title: task.title,
    kind: "reminder",
    text: patch.text,
    rule: { type: "repeat", days: patch.days, time: "18:00" },
    zone: task.zone,
    miss: "once",
    notify: false,
  });
});

test("правка из чата сохраняет прежнее правило пропуска", async () => {
  const task = seed({ miss: "skip" });
  const { errors } = await chat([list(), change(task, "edit", { text: "Пора в бассейн!" })]);
  expect(errors).toEqual([false, false]);
  expect(store().get(task.id)?.miss).toBe("skip");
});

test("D9.3 · правка страницы и фильтра черновика показывает оба адреса и сохраняет доставку", async () => {
  rt.setAccess("ask");
  const url = "https://example.com/posts";
  const replacement = "https://example.com/news";
  const current = seed({
    delivery: "local",
    rule: {
      type: "event",
      source: { type: "web", url, mode: "posts" },
      intervalSeconds: 900,
      condition: { type: "any", text: "Луна, Марс" },
    },
  });
  store().update({ ...current, state: "draft", nextAt: null });
  const task = { ...current, revision: 2 };
  const { errors, approvals, texts } = await chat(
    [
      list(),
      change(task, "edit", {
        url: replacement,
        condition_text: "Луна, Земля",
        interval_seconds: 600,
      }),
    ],
    { prompt: "Следи за Луной и Землёй в новостях каждые 10 минут" },
  );
  expect(errors).toEqual([false, false]);
  expect(approvals).toHaveLength(1);
  for (const item of [url, replacement, "600 с", "Луна, Земля"])
    expect(approvals[0]?.description).toContain(item);
  expect(JSON.parse(texts[0] ?? "").tasks[0].rule).toEqual(task.rule);
  expect(tasks()).toMatchObject([
    {
      id: task.id,
      state: "draft",
      nextAt: null,
      revision: 3,
      kind: "reminder",
      notify: false,
      delivery: "local",
      rule: {
        type: "event",
        source: { type: "web", url: replacement, mode: "posts" },
        intervalSeconds: 600,
        condition: { type: "any", text: "Луна, Земля" },
      },
    },
  ]);
});

test("D9.3 · переход на смысл, правка критерия, подтверждение и возврат к обычному фильтру", async () => {
  rt.setAccess("ask");
  const initial = seed({
    rule: {
      type: "event",
      source: { type: "signal", name: "Релиз" },
      intervalSeconds: 60,
      condition: { type: "contains", text: "stable" },
    },
  });
  store().update({ ...initial, state: "draft" });
  const first = "Вышла версия, исключи слухи";
  const second = "Вышла стабильная версия без регрессий";
  const { errors, approvals, texts } = await chat([
    list(),
    change({ ...initial, revision: 2 }, "edit", { condition: "semantic", condition_text: first }),
    list("again"),
    change({ ...initial, revision: 3 }, "edit", { condition_text: second }, "criteria"),
    list("updated"),
    change({ ...initial, revision: 4 }, "approve", {}, "approve"),
    list("active"),
    change({ ...initial, revision: 5 }, "edit", { condition: "always" }, "remove"),
  ]);
  expect(errors).toEqual(Array(8).fill(false));
  expect(approvals).toHaveLength(4);
  for (const request of approvals.slice(0, 3)) {
    expect(request.description).toContain("Модель чата");
    expect(request.description).toContain("без истории и инструментов");
    expect(request.description).toContain("сводку");
    expect(request.description).toContain("Релиз");
  }
  expect(approvals[1]?.description).toContain(first);
  expect(approvals[1]?.description).toContain(second);
  expect(approvals[3]?.description).not.toContain("Модель чата");
  expect(JSON.parse(texts[4] ?? "").tasks[0].rule.condition).toEqual({
    type: "semantic",
    text: second,
  });
  expect(tasks()).toMatchObject([
    {
      id: initial.id,
      state: "active",
      revision: 6,
      kind: "reminder",
      delivery: "local",
      rule: { ...initial.rule, condition: { type: "always" } },
    },
  ]);
});

test("D9.3 · чувствительный критерий скрыт от модели, отказ от правки не меняет правило", async () => {
  rt.setAccess("ask");
  const task = seed({
    kind: "agent",
    rule: {
      type: "event",
      source: { type: "signal", name: "Ошибки" },
      intervalSeconds: 60,
      condition: { type: "semantic", text: "токен=пример" },
    },
  });
  const { texts, approvals } = await chat(
    [list(), change(task, "edit", { text: "Собери отчёт" })],
    {
      decision: { type: "reject" },
    },
  );
  expect(texts.join("")).not.toContain("токен=пример");
  expect(JSON.parse(texts[0] ?? "").tasks[0].rule.condition).toEqual({
    type: "semantic",
    hidden: true,
  });
  expect(approvals[0]?.description).toContain("только при совпадении");
  expect(store().get(task.id)).toEqual(task);
});

test("D9.3 · полный доступ сохраняет правку без вопроса и показывает предупреждение", async () => {
  const task = seed({
    kind: "agent",
    rule: {
      type: "event",
      source: { type: "signal", name: "Build" },
      intervalSeconds: 60,
      condition: { type: "always" },
    },
  });
  const { texts, errors, approvals } = await chat(
    [
      list(),
      change(task, "edit", { condition: "semantic", condition_text: "Вышла версия" }),
      list("again"),
      change({ ...task, revision: 2 }, "edit", { text: "Проверь сборку" }, "edit-text"),
    ],
    { prompt: "Проверяй сборку при выходе новой версии" },
  );
  expect(errors).toEqual([false, false, false, false]);
  expect(approvals).toEqual([]);
  expect(provider.requests).toHaveLength(5);
  expect(tasks()).toMatchObject([{ state: "active", revision: 3, text: "Проверь сборку" }]);
  const details = app.state.manager
    .events(rt.id)
    .flatMap((e) =>
      e.event === "tool_finished" && e.name === "change_schedule" ? [e.detail] : [],
    );
  const messages = [texts[1], texts[3]].map((text) => JSON.parse(text ?? "").message);
  for (const message of messages) {
    expect(message).toContain("фрагменты новых данных без истории и инструментов");
    expect(message).toContain("только при совпадении");
  }
  expect(details).toEqual(messages);
});

for (const [type, text] of [
  ["contains", "токен,пример"],
  ["any", "Ключ API: DEMO-VALUE"],
  ["all", "API key: DEMO-VALUE"],
] as const) {
  test(`D9.3 · скрытый критерий не переносится в ${type} без нового текста`, async () => {
    const task = seed({
      rule: {
        type: "event",
        source: { type: "signal", name: "Build" },
        intervalSeconds: 60,
        condition: { type: "semantic", text },
      },
    });
    const { texts, errors } = await chat([
      list(),
      change(task, "edit", { condition: type }),
      list("again"),
      change(task, "edit", { condition: type, condition_text: "релиз" }, "replace"),
    ]);
    expect(texts.join("")).not.toContain(text);
    expect(JSON.parse(texts[0] ?? "").tasks[0].rule.condition).toEqual({
      type: "semantic",
      hidden: true,
    });
    expect(errors).toEqual([false, true, false, false]);
    expect(store().get(task.id)).toMatchObject({
      revision: 2,
      rule: { condition: { type, text: "релиз" } },
    });
  });
}

test("D9.3 · скрытый текст буквального фильтра не возвращается при включении баннера", async () => {
  const task = seed({
    rule: {
      type: "event",
      source: { type: "signal", name: "Build" },
      intervalSeconds: 60,
      condition: { type: "contains", text: "API key: DEMO-VALUE" },
    },
  });
  const { texts, errors } = await chat([list(), change(task, "edit", { notify: true })]);
  expect(errors).toEqual([false, false]);
  expect(texts.join("")).not.toContain("DEMO-VALUE");
  expect(JSON.parse(texts[1] ?? "").rule.condition).toEqual({ type: "contains", hidden: true });
  expect(store().get(task.id)).toMatchObject({ notify: true, rule: task.rule });
});

test("D9.3 · правки CSV, смена источника на сигнал и возврат к расписанию по дням", async () => {
  const task = seed({
    rule: {
      type: "event",
      source: { type: "file", folder: ".", event: "written", pattern: "*.csv", recursive: true },
      intervalSeconds: 10,
      condition: { type: "csv", threshold: 25 },
    },
  });
  const { errors, texts } = await chat([
    list(),
    change(task, "edit", { threshold: 0 }),
    list("files"),
    change({ ...task, revision: 2 }, "edit", { recursive: false }, "folder"),
    list("again"),
    change(
      { ...task, revision: 3 },
      "edit",
      {
        source: "signal",
        signal_name: "Продажи",
        condition: "always",
      },
      "signal",
    ),
    list("last"),
    change({ ...task, revision: 4 }, "edit", { type: "repeat", time: "09:30", days: [1] }, "back"),
  ]);
  expect(errors).toEqual(Array(8).fill(false));
  expect(JSON.parse(texts[3] ?? "").rule).toMatchObject({
    source: { recursive: false, pattern: "*.csv" },
    condition: { type: "csv", threshold: 0 },
  });
  expect(JSON.parse(texts[5] ?? "").rule).toEqual({
    type: "event",
    source: { type: "signal", name: "Продажи" },
    intervalSeconds: 60,
    condition: { type: "always" },
  });
  expect(tasks()).toMatchObject([
    { id: task.id, revision: 5, rule: { type: "repeat", time: "09:30", days: [1] } },
  ]);
});

test("D9.3 · пустые поля события не мешают паузе и не превращают пустую правку в действие", async () => {
  rt.setAccess("ask");
  const task = seed();
  const empty = { folder: "", url: "", condition_text: "" };
  const { errors, approvals } = await chat([
    list(),
    change(task, "edit", empty, "empty"),
    change(task, "pause", empty, "pause"),
  ]);
  expect(errors).toEqual([false, true, false]);
  expect(approvals).toHaveLength(1);
  expect(tasks()).toMatchObject([{ state: "paused", revision: 2, rule: task.rule }]);
});

test("D9.3 · для события нет настройки пропусков, при возврате к календарю она доступна", async () => {
  rt.setAccess("ask");
  const task = seed({
    rule: {
      type: "event",
      source: { type: "signal", name: "Сборка" },
      intervalSeconds: 60,
      condition: { type: "always" },
    },
  });
  const { errors, approvals, texts } = await chat([
    list(),
    change(task, "edit", { miss: "skip" }, "skip"),
    change(task, "edit", { type: "repeat", days: [1], time: "09:00", miss: "skip" }, "timed"),
  ]);
  expect(errors).toEqual([false, true, false]);
  expect(JSON.parse(texts[0] ?? "").tasks[0].miss).toBeUndefined();
  expect(approvals).toHaveLength(1);
  expect(approvals[0]?.description).toContain("Пропускать при опоздании");
  expect(tasks()).toMatchObject([{ revision: 2, rule: { type: "repeat" }, miss: "skip" }]);
});

test("D9.3 · подтверждение, пауза и возобновление сигнала требуют отдельных решений", async () => {
  rt.setAccess("ask");
  const task = seed({
    kind: "agent",
    text: "Подготовь отчёт",
    rule: {
      type: "event",
      source: { type: "signal", name: "SalesDone" },
      intervalSeconds: 60,
      condition: { type: "all", text: "Рынок, ЮГ" },
    },
  });
  store().update({ ...task, state: "draft" });
  const draft = { ...task, revision: 2 };
  const { errors, approvals } = await chat(
    [
      list(),
      change(draft, "approve", { threshold: 0 }, "mixed"),
      change(draft, "edit", { interval_seconds: 59 }, "bad"),
      change(draft, "approve"),
      list("active"),
      change({ ...task, revision: 3 }, "pause", {}, "stop"),
      list("paused"),
      change({ ...task, revision: 4 }, "resume", {}, "continue"),
    ],
    { prompt: "Подтверди, приостанови и снова включи отслеживание SalesDone" },
  );
  expect(errors).toEqual([false, true, true, false, false, false, false, false]);
  expect(approvals).toHaveLength(3);
  for (const request of approvals) {
    expect(request.description).toContain("SalesDone");
    expect(request.description).toContain("Рынок, ЮГ");
    expect(request.description).not.toContain("60 с");
  }
  expect(approvals[0]?.description).toContain(task.text);
  expect(tasks()).toMatchObject([
    { id: task.id, state: "active", revision: 5, nextAt: null, rule: task.rule },
  ]);
});

test("D9.3 · нельзя подтвердить только что созданное событие в том же ходе", async () => {
  rt.setAccess("ask");
  // FakeProvider сериализует аргументы на шаге вызова, уже после списка.
  const approval = {
    get id() {
      return tasks()[0]?.id;
    },
    revision: 1,
    action: "approve",
  };
  const { errors, approvals } = await chat([
    FakeProvider.call("schedule_task", {
      type: "event",
      source: "signal",
      signal_name: "Поставка",
      kind: "reminder",
      task_title: "Поставка",
      text: "Пришёл товар",
    }),
    list(),
    FakeProvider.call("change_schedule", approval),
  ]);
  expect(approval.id).toBeTruthy();
  expect(errors).toEqual([false, false, true]);
  expect(approvals).toEqual([]);
  expect(tasks()).toMatchObject([{ id: approval.id, state: "draft", nextAt: null }]);
});

test("смена периода на cron и вида на agent без второго расписания", async () => {
  const task = seed();
  const patch = {
    kind: "agent",
    text: "Собери отчёт",
    type: "cron",
    cron: "0 17 * * 5",
    notify: true,
    miss: "skip",
    zone: "UTC",
  };
  const { errors } = await chat([list(), change(task, "edit", patch)]);
  expect(errors).toEqual([false, false]);
  expect(tasks()).toHaveLength(1);
  expect(tasks()[0]).toMatchObject({
    id: task.id,
    kind: "agent",
    text: patch.text,
    rule: { type: "cron", cron: patch.cron },
    notify: true,
    miss: "skip",
    zone: "UTC",
  });
});

test("пауза, возобновление и подтверждение черновика используют свежие ревизии", async () => {
  rt.setAccess("auto");
  const task = seed();
  const draft = seed({ title: "Черновик" });
  store().update({ ...draft, state: "draft" });
  const { errors, approvals } = await chat([
    list(),
    change(task, "pause"),
    list("again"),
    change({ ...task, revision: 2 }, "resume", {}, "resume"),
    change({ ...draft, revision: 2 }, "approve", {}, "approve"),
  ]);
  expect(errors).toEqual([false, false, false, false, false]);
  expect(approvals).toHaveLength(3);
  expect(tasks()).toHaveLength(2);
  expect(tasks().every((t) => t.revision === 3 && t.state === "active")).toBe(true);
});

test("создание простого напоминания сохраняет готовую реплику без исполнения", async () => {
  const { errors } = await chat(
    [
      FakeProvider.call("schedule_task", {
        task_title: "Кофе",
        kind: "reminder",
        text: "Пора выпить кофе!",
        type: "once",
        in_minutes: 2,
      }),
    ],
    { prompt: "Напомни выпить кофе через 2 минуты" },
  );
  expect(errors).toEqual([false]);
  expect(tasks()[0]).toMatchObject({ kind: "reminder", text: "Пора выпить кофе!" });
  expect(provider.requests[0]?.system).toContain("kind=reminder");
});

for (const mode of ["plan", "background", "deny"]) {
  test(`${mode} — список не раскрывает данные и изменения запрещены`, async () => {
    if (mode === "plan") {
      rt.state.plan = true;
      rt.save();
    }
    if (mode === "deny")
      writeFileSync(
        join(rt.workdir, ".luna", "permissions.toml"),
        'deny = ["list_schedules:*","change_schedule:*"]',
      );
    const task = seed();
    const { approvals, errors, texts } = await chat([list(), change(task, "delete")], {
      background: mode === "background",
    });
    expect(errors).toEqual([true, true]);
    expect(approvals).toHaveLength(0);
    expect(texts[0]).not.toContain(task.text);
    expect(tasks()).toEqual([task]);
  });
}

for (const scenario of ["scheduled", "failed", "ordinary"]) {
  test(`уведомление фонового хода · ${scenario}`, async () => {
    provider = new FakeProvider([
      scenario === "failed" ? [new Error("test failure")] : FakeProvider.text("готово"),
    ]);
    const { agent } = await rt.bundle();
    const { manager } = app.state;
    const run = manager.start(agent, rt.session, "тест", {
      origin: "background",
      ...(scenario !== "ordinary" ? { scheduled: "agent" } : {}),
    });
    await manager.wait(rt.id);
    await Promise.all(app.state.finishing);
    expect(run.status).toBe(scenario === "failed" ? "failed" : "done");
    const notices = rt.session.records().filter((r) => r.type === "run_done");
    expect(notices).toHaveLength(scenario === "scheduled" ? 0 : 1);
  });
}

test("подмена аргументов, отсутствие и повторное использование operationRevision не дают согласия", async () => {
  rt.setAccess("auto");
  const target = seed();
  const other = seed({ title: "Кофе" });
  const rejected: boolean[] = [];
  const { errors, approvals } = await chat([list(), change(target, "delete")], {
    onReview: () => {
      const tool = rt.currentBundle?.agent.tool("change_schedule");
      if (!tool) return;
      const invoke = tool.invoke.bind(tool);
      tool.invoke = async (ctx, args) => {
        const missing = await invoke({ ...ctx, operationRevision: undefined }, args);
        const wrong = await invoke({ ...ctx, operationRevision: "wrong" }, args);
        const tampered = await invoke(ctx, { ...args, id: other.id });
        rejected.push(missing.isError, wrong.isError, tampered.isError);
        return invoke(ctx, args);
      };
    },
  });
  expect(approvals).toHaveLength(1);
  expect(rejected).toEqual([true, true, true]);
  expect(errors).toEqual([false, true]);
  expect(tasks()).toHaveLength(2);
});

test("смена уровня доступа действует между вызовами без пересборки", async () => {
  rt.setAccess("auto");
  const a = seed();
  const b = seed({ title: "Кофе" });
  const { approvals, errors } = await chat(
    [list(), change(a, "delete"), change(b, "delete", {}, "second")],
    {
      onReview: () => rt.setAccess("full"),
    },
  );
  expect(approvals).toHaveLength(1);
  expect(errors).toEqual([false, false, false]);
  expect(tasks()).toHaveLength(0);
});

test("правка разового напоминания сохраняет точный момент, до явного переноса", async () => {
  const atMs = Date.UTC(2090, 0, 15, 8, 10, 15, 123);
  const task = seed({
    zone: "UTC",
    rule: { type: "once", date: "2090-01-15", time: "08:10", atMs },
  });
  const { errors, texts } = await chat([
    list(),
    change(task, "edit", { text: "Уже пора!" }),
    list("relist"),
    change({ ...task, revision: 2 }, "edit", { time: "09:30" }, "move"),
  ]);
  expect(errors).toEqual([false, false, false, false]);
  expect(JSON.parse(texts[1] ?? "").rule).toEqual(task.rule);
  expect(tasks()[0]?.rule).toEqual({ type: "once", date: "2090-01-15", time: "09:30" });
  expect(tasks()[0]?.nextAt).toBe(Date.UTC(2090, 0, 15, 9, 30));
});

test("смена периода на разовый с задержкой использует точный момент вызова", async () => {
  const task = seed();
  const before = Date.now();
  const { errors } = await chat([list(), change(task, "edit", { type: "once", in_minutes: 10 })]);
  expect(errors).toEqual([false, false]);
  const saved = tasks()[0];
  expect(saved?.rule).toMatchObject({ type: "once", atMs: saved?.nextAt });
  expect(saved?.nextAt).toBeGreaterThanOrEqual(before + 600000);
  expect(saved?.nextAt).toBeLessThanOrEqual(Date.now() + 600000);
});

test("переносим напоминание на несколько секунд через change_schedule", async () => {
  const task = seed();
  const before = Date.now();
  const { errors } = await chat([list(), change(task, "edit", { in_seconds: 15 })]);
  expect(errors).toEqual([false, false]);
  expect(tasks()[0]?.nextAt).toBeGreaterThanOrEqual(before + 15000);
  expect(tasks()[0]?.nextAt).toBeLessThanOrEqual(Date.now() + 15000);
});

test("правка относительного черновика не запускает его до подтверждения", async () => {
  const task = seed();
  store().update({ ...task, state: "draft" });
  const { errors } = await chat([
    list(),
    change({ ...task, revision: 2 }, "edit", { in_seconds: 5 }),
  ]);
  expect(errors).toEqual([false, false]);
  expect(tasks()[0]).toMatchObject({ draftDelayMs: 5000, nextAt: null, state: "draft" });
});

test("неверное время и несовместимые поля отклоняются до подтверждения", async () => {
  rt.setAccess("ask");
  const task = seed();
  const { errors, approvals } = await chat([
    list(),
    change(task, "edit", { time: "25:00" }),
    change(task, "edit", { type: "cron", days: [1], cron: "0 8 * * *" }, "mixed"),
    change(task, "edit", { in_minutes: -1 }, "negative"),
    change(task, "edit", { days: [] }, "empty"),
  ]);
  expect(approvals).toEqual([]);
  expect(errors).toEqual([false, true, true, true, true]);
  expect(tasks()).toEqual([task]);
});

test("повтор вызова с тем же интервалом не создаёт второе напоминание", async () => {
  const args = {
    task_title: "Кофе",
    kind: "reminder",
    text: "Пора выпить кофе!",
    type: "once",
    in_minutes: 2,
  };
  const { errors } = await chat([
    FakeProvider.call("schedule_task", args, "first"),
    FakeProvider.call("schedule_task", args, "retry"),
  ]);
  expect(errors).toEqual([false, true]);
  expect(tasks()).toHaveLength(1);
});
