import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { LunaClient, ServerError } from "@luna/client";
import {
  FakeProvider,
  type Provider,
  realpathLoose,
  type ScriptItem,
  toAbsPath,
  UndoJournal,
} from "@luna/core";
import { type EventRule, type ScheduleInput, scheduleOnceAt } from "@luna/protocol";
import { ChannelRoutes } from "../src/channels/routes.ts";
import { configPath } from "../src/config/config.ts";
import { builtins } from "../src/profiles/presets.ts";
import { resolveProfile } from "../src/profiles/resolve.ts";
import { shutdown } from "../src/server/app.ts";
import { cleanup, makeApp, makeEnv, seed } from "./support/server.ts";

const phrase = "По будням в 09:00 собери отчёт";
const zone = "Europe/Moscow";
const suggestion = {
  kind: "agent",
  title: "Отчёт",
  text: "Собери отчёт",
  rule: { type: "repeat", days: [1, 2, 3, 4, 5], time: "09:00" },
  delivery: "local",
} satisfies Pick<ScheduleInput, "kind" | "title" | "text" | "rule" | "delivery">;
const draft: ScheduleInput = { ...suggestion, zone, miss: "skip", notify: true };
const url = "https://example.org/news";
const web: EventRule = {
  type: "event",
  source: { type: "web", mode: "posts", url },
  intervalSeconds: 900,
  condition: { type: "semantic", text: "Вышла новая модель" },
};
const files: EventRule = {
  ...web,
  source: {
    type: "file",
    folder: "Входящие",
    pattern: "*.pdf",
    event: "created",
    recursive: false,
  },
};
const reply = (data: unknown) => FakeProvider.text(JSON.stringify(data));
let root: ReturnType<typeof makeEnv>, app: ReturnType<typeof makeApp>, client: LunaClient;
let id: string, trusted: boolean, fake: FakeProvider;
let provider: Provider;
const model = `[model]
provider="office"
[provider.custom.office]
base_url="http://localhost:1234/v1"
default_model="default"
[agent]
max_tokens=320
`;

function connect(token = "t") {
  return new LunaClient({
    baseUrl: "http://luna.invalid",
    token,
    fetch: async (url, init) => app.fetch(new Request(url, init)),
  });
}

beforeEach(() => {
  root = makeEnv("suggest-");
  root.tmp = realpathLoose(root.tmp);
  mkdirSync(dirname(configPath(root.env)), { recursive: true });
  writeFileSync(configPath(root.env), model);
  trusted = true;
  app = makeApp(root.env, { trustCheck: () => trusted, wrap: () => provider });
  client = connect();
  id = seed(app.state.log, root.tmp, "Не передавать из истории");
  app.state.runtimes.configure(id, root.tmp, { provider: null, model: "chosen", access: null });
  script(reply(suggestion));
});

function script(...items: ScriptItem[]) {
  fake = new FakeProvider(items);
  provider = fake;
}

afterEach(async () => {
  await client.close();
  await shutdown(app);
  cleanup(root.tmp);
});

const ask = (text = phrase, signal?: AbortSignal) => client.suggestSchedule(id, text, zone, signal);

test("LunaClient → сервер → выбранная модель. Только одно предложение и учёт расхода", async () => {
  const { log, runtimes, manager, planner } = app.state;
  let deliveries = 0;
  planner.setDelivery({
    resolve: () => {
      deliveries++;
      return null;
    },
    async send() {
      deliveries++;
      return "sent";
    },
  });
  writeFileSync(join(root.tmp, "AGENTS.md"), "Чужие инструкции");
  const activity = spyOn(log, "activity");
  const records = log.records(id);
  const tasks = log.planner().list();
  const chats = log.list().map((row) => row.id);
  const input: ScheduleInput = { ...draft, delivery: "telegram" };
  script(reply({ ...suggestion, delivery: "telegram" }));
  const text = `${phrase} и отправь в Telegram`;
  expect(await ask(text)).toEqual(input);
  expect(fake.requests).toHaveLength(1);
  const req = fake.requests[0];
  expect(req).toMatchObject({ model: "chosen", tools: [], cache: false, maxTokens: 320 });
  expect(req?.messages).toHaveLength(1);
  const sent = JSON.stringify(req);
  expect(sent).toContain(text);
  expect(sent).toContain(zone);
  for (const secret of [root.tmp, "Чужие инструкции", "Не передавать из истории"])
    expect(sent).not.toContain(secret);
  expect(log.records(id)).toEqual(records);
  expect(log.info(id)?.meta.semanticUsage).toMatchObject({ input: 10, output: 5 });
  expect(JSON.stringify(log.info(id))).not.toContain(text);
  expect(log.list().map((row) => row.id)).toEqual(chats);
  expect(log.planner().list()).toEqual(tasks);
  expect(runtimes.peek(id)).toBeNull();
  expect(activity).not.toHaveBeenCalled();
  activity.mockRestore();
  expect(manager.get(id)).toBeNull();
  expect(deliveries).toBe(0);
});

test("авторизация, доверие и существование чата обязательны до обращения к модели", async () => {
  const wrong = connect("wrong");
  await expect(wrong.suggestSchedule(id, phrase, zone)).rejects.toMatchObject({ status: 401 });
  await wrong.close();
  await expect(client.suggestSchedule("missing", phrase, zone)).rejects.toMatchObject({
    status: 404,
  });
  expect(app.state.log.info("missing")).toBeNull();
  trusted = false;
  await expect(ask()).rejects.toMatchObject({ code: "not_found" });
  expect(app.state.runtimes.peek(id)).toBeNull();
  expect(fake.requests).toHaveLength(0);
});

test("сервер сам проверяет длину, схему, секреты и пояс до вызова модели", async () => {
  for (const extra of [
    { phrase: " " },
    { phrase: "я".repeat(1001) },
    { zone: "Mars/City" },
    { workdir: root.tmp },
    { expectedBinding: "user" },
  ]) {
    const res = await app.request(`/sessions/${id}/schedules/suggest`, {
      method: "POST",
      headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
      body: JSON.stringify({ phrase, zone, ...extra }),
    });
    expect(res.status).toBe(400);
  }
  await expect(ask("Напомни ключ API: TEST-VALUE")).rejects.toMatchObject({
    code: "schedule_sensitive",
  });
  expect(fake.requests).toHaveLength(0);
  expect(await ask("я".repeat(1000))).toEqual(draft);
});

test("правила времени, адреса и недоверенные поля проверяются независимо от модели", async () => {
  const once = { type: "once", date: "2099-01-01", time: "09:00" };
  const bad = [
    { expectedBinding: "owner" },
    { recipient: "owner" },
    { zone: "UTC" },
    { notify: false },
    { miss: "once" },
    { delivery: "journal" },
    { rule: { ...once, atMs: 1 } },
    { rule: { ...once, date: "2000-01-01" } },
    { rule: { ...once, date: "2099-02-30" } },
    { rule: { type: "cron", cron: "99 9 * * *" } },
    { rule: web },
    { rule: files },
    { text: "Читай ~/.config/luna" },
    { text: "Загрузи https://example.org" },
    { text: "Отправь @username" },
  ];
  script(
    ...bad.map((fields) => reply({ ...suggestion, ...fields })),
    reply({ ...suggestion, delivery: "both" }),
  );
  for (const _ of bad)
    await expect(ask()).rejects.toMatchObject({ status: 422, code: "schedule_unparsed" });
  expect(await ask()).toEqual(draft);
  expect(fake.requests).toHaveLength(bad.length + 1);
  expect(app.state.log.planner().list()).toEqual({ tasks: [], history: [] });
});

test("явный источник проверяется без чтения файлов или сайта, веб закрыт в офлайне", async () => {
  const site = { ...suggestion, rule: web };
  const file = { ...suggestion, rule: files };
  script(reply(site), reply(file), reply(site), reply(file), reply(site));
  await expect(ask(`Проверяй ${url}/archive`)).rejects.toMatchObject({ status: 422 });
  await expect(ask("Проверяй PDF в папке Входящие2")).rejects.toMatchObject({ status: 422 });
  expect(await ask(`Проверяй ${url} каждые 15 минут`)).toEqual({ ...draft, rule: web });
  expect(await ask("Проверяй PDF в папке Входящие")).toEqual({ ...draft, rule: files });
  writeFileSync(configPath(root.env), `${model}[network]\noffline=true\n`);
  await expect(ask(`Проверяй ${url}`)).rejects.toMatchObject({
    status: 403,
    code: "schedule_source",
  });
});

test("повреждённый ответ, вызов инструмента и сбой адаптера не раскрывают исходные данные", async () => {
  const secret = "private-marker";
  script(FakeProvider.text(secret), FakeProvider.call("schedule", { secret }), [new Error(secret)]);
  const records = app.state.log.records(id);
  for (const code of ["schedule_unparsed", "schedule_model", "schedule_model"]) {
    const error = await ask().catch((error: unknown) => error);
    expect(error).toBeInstanceOf(ServerError);
    expect(error).toMatchObject({ code });
    expect(String(error) + JSON.stringify(error)).not.toContain(secret);
  }
  expect(fake.requests).toHaveLength(3);
  expect(app.state.log.records(id)).toEqual(records);
  expect(app.state.log.planner().list().tasks).toHaveLength(0);
});

test("повторный клик не входит в очередь. Отмена доходит до потока и освобождает чат", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  provider = {
    name: "fake",
    async *stream(request) {
      started.resolve(request.signal);
      await new Promise<void>((resolve) =>
        request.signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      yield* fake.stream(request);
    },
  };
  const controller = new AbortController();
  const pending = ask(phrase, controller.signal);
  const signal = await started.promise;
  await expect(ask()).rejects.toMatchObject({ code: "schedule_busy", status: 409 });
  controller.abort("private-marker");
  await expect(pending).rejects.toMatchObject({ code: "schedule_cancelled" });
  expect(signal.aborted).toBeTrue();
  script(reply(suggestion));
  expect(await ask()).toEqual(draft);
});

test("после ожидания модели сервер заново проверяет доверие", async () => {
  const runtime = await app.state.runtimes.get(id, root.tmp);
  const gate = runtime.modelAccess?.gate;
  if (!gate) throw Error();
  const acquire = spyOn(gate, "acquire").mockImplementation(async () => {
    trusted = false;
  });
  try {
    await expect(ask()).rejects.toMatchObject({ code: "not_found" });
    expect(fake.requests).toHaveLength(0);
  } finally {
    acquire.mockRestore();
  }
});

test("чат, открытый во время разбора, учитывает его расход до следующего запроса", async () => {
  writeFileSync(
    configPath(root.env),
    `${model}max_cost=15
[model.pricing.chosen]
input=1000000
output=1000000
`,
  );
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  provider = {
    name: "fake",
    async *stream(request) {
      started.resolve();
      await finish.promise;
      yield* fake.stream(request);
    },
  };
  const pending = ask();
  await Promise.race([pending, started.promise]);
  const opening = app.state.runtimes.get(id, root.tmp);
  finish.resolve();
  expect(await pending).toEqual(draft);
  const runtime = await opening;
  expect(runtime.session.cost()).toBe(15);
  await expect(ask()).rejects.toThrow(/лимит расходов/);
  expect(fake.requests).toHaveLength(1);
  expect(runtime.currentBundle).toBeNull();
});

test("модель профиля в локальном контуре без инструкций чата. Замена сервера требует проверки", async () => {
  root.env.LUNA_PLUGIN_MODE = "local";
  const runtime = await app.state.runtimes.get(id, root.tmp);
  const record = builtins()[1];
  if (!record) throw Error();
  record.spec.target = { provider: "office", model: "default" };
  const { card } = resolveProfile(record, runtime.profileContext());
  expect(card.blocked).toEqual([]);
  await runtime.bindProfile({ version: 1, record, reviewId: card.reviewId });
  expect(await ask()).toEqual(draft);
  expect(fake.requests[0]?.model).toBe("default");
  expect(JSON.stringify(fake.requests)).not.toContain("Сравни данные");
  writeFileSync(configPath(root.env), model.replace("1234", "5678"));
  await expect(ask()).rejects.toMatchObject({ code: "schedule_model" });
  expect(fake.requests).toHaveLength(1);
});

test("серверный таймаут прерывает запрос без повтора и не оставляет блокировку", async () => {
  const deadline = new AbortController();
  const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  provider = {
    name: "fake",
    async *stream(request) {
      deadline.abort();
      yield* fake.stream(request);
    },
  };
  try {
    await expect(ask()).rejects.toMatchObject({ code: "schedule_timeout", status: 504 });
    expect(timeout).toHaveBeenCalledWith(60_000);
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]?.signal.aborted).toBeTrue();
  } finally {
    timeout.mockRestore();
  }
  script(reply(suggestion));
  expect(await ask()).toEqual(draft);
});

test("клиент отклоняет чужую привязку, другой пояс и сырой ответ без цитирования", async () => {
  const marker = "private-marker";
  for (const body of [
    marker,
    JSON.stringify({ ...draft, expectedBinding: marker }),
    JSON.stringify({ ...draft, zone: "UTC" }),
  ]) {
    const stub = new LunaClient({
      token: "t",
      baseUrl: "http://luna.invalid",
      fetch: async () => new Response(body),
    });
    const error = await stub.suggestSchedule(id, phrase, zone).catch((error: unknown) => error);
    expect(error).toMatchObject({ code: "schedule_unavailable" });
    expect(String(error) + JSON.stringify(error)).not.toContain(marker);
    await stub.close();
  }
});

function limitedTelegram() {
  const routes = new ChannelRoutes(app.state);
  const owner = "owner";
  routes.init(owner, "selected");
  routes.configure(owner, [{ path: toAbsPath(root.tmp), access: "edit", chats: true }]);
  routes.select(owner, "1");
  routes.setControl(owner, "limited");
  const current = routes.current(owner);
  if (!current) throw Error("Нет чата Telegram");
  id = current;
  app.state.planner.setDelivery({
    resolve: (session, path, shared) => routes.destination(owner, session, path, shared),
    async send() {
      throw Error("Доставка не запрошена");
    },
  });
}

test("ограниченный Telegram сверяет модель и бюджет до очереди и после ожидания", async () => {
  limitedTelegram();
  const runtime = await app.state.runtimes.get(id, root.tmp);
  const gate = runtime.modelAccess?.gate;
  if (!gate) throw Error();
  const acquire = spyOn(gate, "acquire");
  const project = join(root.tmp, ".luna.toml");
  const zeroBudget = () => writeFileSync(configPath(root.env), `${model}max_cost=0\n`);
  try {
    writeFileSync(project, '[model]\nname="project"');
    await expect(ask()).rejects.toMatchObject({ code: "schedule_changed" });
    zeroBudget();
    writeFileSync(project, "[agent]\nmax_cost=100");
    await expect(ask()).rejects.toMatchObject({ code: "schedule_changed" });
    expect(acquire).not.toHaveBeenCalled();
    writeFileSync(configPath(root.env), `${model}max_cost=100\n`);
    acquire.mockImplementationOnce(async () => zeroBudget());
    await expect(ask()).rejects.toMatchObject({ code: "schedule_changed" });
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(fake.requests).toHaveLength(0);
    writeFileSync(configPath(root.env), `${model}max_cost=100\n`);
    expect(await ask()).toEqual(draft);
    expect(fake.requests).toHaveLength(1);
  } finally {
    acquire.mockRestore();
  }
});

test("открытие /state без лимита расходов сохраняет ответ, смена модели отменяет его", async () => {
  for (const change of [false, true]) {
    await app.state.runtimes.drop(id);
    script(reply(suggestion));
    provider = {
      name: "fake",
      async *stream(request) {
        yield* fake.stream(request);
        await client.state(id, root.tmp);
        if (change)
          app.state.runtimes.configure(id, root.tmp, {
            provider: null,
            model: "other",
            access: null,
          });
      },
    };
    if (change) await expect(ask()).rejects.toMatchObject({ code: "schedule_changed" });
    else expect(await ask()).toEqual(draft);
    expect(fake.requests).toHaveLength(1);
  }
});

test("открытие /state в очереди с max_cost сохраняет общий резерв и не повторяет запрос", async () => {
  writeFileSync(configPath(root.env), `${model}max_cost=100\n`);
  const { runtimes } = app.state;
  const gate = (await runtimes.get(id, root.tmp)).modelAccess?.gate;
  if (!gate) throw Error();
  let release: (() => void) | undefined;
  const acquire = spyOn(gate, "acquire").mockImplementation(async () => {
    await client.state(id, root.tmp);
    if (fake.requests.length) release = runtimes.peek(id)?.reserveSemanticCost();
  });
  let reserved = false;
  provider = {
    name: "fake",
    async *stream(request) {
      reserved = runtimes.peek(id)?.accountingSemanticCost === true;
      yield* fake.stream(request);
    },
  };
  try {
    await runtimes.drop(id);
    expect(await ask()).toEqual(draft);
    expect(reserved).toBeTrue();
    expect(runtimes.peek(id)?.accountingSemanticCost).toBeFalse();
    expect(runtimes.peek(id)?.session.usage().input).toBe(10);

    await runtimes.drop(id);
    await expect(ask()).rejects.toMatchObject({ status: 409, code: "schedule_changed" });
    expect(runtimes.peek(id)?.accountingSemanticCost).toBeTrue();
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(fake.requests).toHaveLength(1);
  } finally {
    release?.();
    acquire.mockRestore();
  }
});

test("отмена при открытии /undo освобождает разбор, общая загрузка продолжается", async () => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const open = UndoJournal.open;
  const delayed = spyOn(UndoJournal, "open").mockImplementation(async (...args) => {
    entered.resolve();
    await finish.promise;
    return open(...args);
  });
  const loading = client.state(id, root.tmp);
  const ctl = new AbortController();
  try {
    await entered.promise;
    const pending = ask(phrase, ctl.signal).catch((e: unknown) => e);
    await Bun.sleep(0);
    ctl.abort();
    await Bun.sleep(0);
    expect(await Promise.race([pending, Promise.resolve(null)])).toMatchObject({
      code: "schedule_cancelled",
    });
    const retry = ask();
    await Bun.sleep(0);
    finish.resolve();
    expect(await retry).toEqual(draft);
    expect(fake.requests).toHaveLength(1);
  } finally {
    finish.resolve();
    delayed.mockRestore();
    await loading;
  }
});

test("отрицание содержания напоминания не отменяет явно выбранную доставку", async () => {
  const telegram = reply({ ...suggestion, kind: "reminder", delivery: "telegram" });
  const negatives = [
    "не в Telegram",
    "не отправляй в Telegram",
    "в Telegram не отправляй",
    "не надо отправлять в Telegram",
    "в ТГ отправлять не нужно",
    "в Telegram не отправлять",
    "в ТГ не надо присылать отчёт",
    "не надо ничего присылать через Телеграм",
    "отправь в Telegram, в Telegram не надо",
    "do not send to Telegram",
  ];
  script(...Array(4 + negatives.length).fill(telegram));
  expect((await ask("В Telegram ничего не отправляй")).delivery).toBe("local");
  for (const text of [
    "Напомни в Telegram не отправлять отчёт без подписи",
    "По понедельникам в 9 утра напомни в Telegram не забыть отчёт",
    "Сводку без таблиц пришли в Telegram",
  ])
    expect((await ask(text)).delivery).toBe("telegram");
  for (const text of negatives) expect((await ask(`${phrase}, ${text}`)).delivery).toBe("local");
});

test("недоступные имена папок отбрасываются без пробы", async () => {
  for (const folder of ["node_modules", "docs/.git", "docs\\secrets"]) {
    script(reply({ ...suggestion, rule: { ...files, source: { ...files.source, folder } } }));
    await expect(ask(`Проверяй PDF в папке ${folder}`)).rejects.toMatchObject({
      code: "schedule_unparsed",
    });
  }
});

test("разовый ответ модели требует однозначного местного времени, обычный once сохраняет первое вхождение", async () => {
  const ny = "America/New_York";
  const once = (date: string, time: string) =>
    reply({ ...suggestion, rule: { type: "once", date, time } });
  script(once("2040-11-04", "01:30"), once("2040-03-11", "02:30"), once("2040-11-04", "02:30"));
  const parse = () => client.suggestSchedule(id, phrase, ny);
  await expect(parse()).rejects.toMatchObject({ code: "schedule_unparsed" });
  await expect(parse()).rejects.toMatchObject({ code: "schedule_unparsed" });
  expect((await parse()).rule).toMatchObject({ time: "02:30" });
  expect(scheduleOnceAt("2040-11-04", "01:30", ny)).toBe(Date.parse("2040-11-04T05:30Z"));
});
