import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  AgentManager,
  EventLog,
  FakeProvider,
  type ModelEvent,
  type Provider,
  ProviderError,
  RateGate,
  realpathLoose,
  SlotGate,
} from "@luna/core";
import { emptyUsage, userMessage } from "@luna/protocol";
import { configPath } from "../src/config/config.ts";
import { setApiKey } from "../src/config/credentials.ts";
import { PROVIDERS } from "../src/config/providers.ts";
import { builtins } from "../src/profiles/presets.ts";
import { resolveProfile } from "../src/profiles/resolve.ts";
import { classifyText } from "../src/server/events/semantic-model.ts";
import { EventProblem } from "../src/server/events/types.ts";
import { makeSessionBuild, RuntimeRegistry, type SessionRuntime } from "../src/server/runtime.ts";
import { cleanup, type Env, makeEnv } from "./support/server.ts";

let tmp: string, env: Env, log: EventLog, registry: RuntimeRegistry;
const system = "Проверь только условие.";
const prompt = "Фрагмент документа";
const answer = "[[0,false]]";

beforeEach(() => {
  ({ tmp, env } = makeEnv("semantic-model-"));
  mkdirSync(dirname(configPath(env)), { recursive: true });
  log = new EventLog(join(tmp, "events.db"));
});

afterEach(async () => {
  await registry.aclose();
  log.close();
  cleanup(tmp);
});

function open(provider?: Provider, slots = new SlotGate(2), gate = new RateGate(null)) {
  const build = makeSessionBuild({
    env,
    slots,
    gate,
    ...(provider ? { providerFactory: () => provider } : {}),
  });
  registry = new RuntimeRegistry(build, { log, env, manager: new AgentManager() });
  return registry.get("chat", tmp);
}

function check(
  runtime: SessionRuntime,
  signal = new AbortController().signal,
  verify?: () => void,
) {
  return classifyText(runtime, system, prompt, signal, verify);
}

test("D9.3 · одна изолированная проверка через makeSessionBuild без истории, инструментов и сборки", async () => {
  const fake = new FakeProvider([
    [
      { type: "thinking_delta", text: "Внутренний текст" },
      { type: "text_delta", text: "[[0," },
      { type: "text_delta", text: "false]]" },
      { type: "stop", reason: "end" },
    ],
  ]);
  const rt = await open(fake);
  rt.state.model = "chat-model";
  rt.state.pinned.add("private.txt");
  rt.session.append("user", { message: userMessage("Прошлое сообщение") });
  writeFileSync(join(tmp, "AGENTS.md"), "Скрытые инструкции");
  writeFileSync(join(tmp, ".luna.toml"), '[agent]\nmax_tokens=8192\nreasoning="high"');
  rt.beginTurn();
  const history = rt.session.records();
  const signal = new AbortController().signal;
  expect(await check(rt, signal)).toBe(answer);
  expect(fake.requests).toEqual([
    {
      model: "chat-model",
      system,
      messages: [userMessage(prompt)],
      tools: [],
      signal,
      cache: false,
      maxTokens: 640,
    },
  ]);
  expect(fake.requests[0]?.signal).toBe(signal);
  expect(rt.session.records()).toEqual(history);
  expect(rt.currentBundle).toBeNull();
  expect(rt.cancelPreparation()).toBe(true);
});

test("D9.3 · профиль выбирает модель, но не передаёт инструкции. Изменение адресата блокирует запрос", async () => {
  const fake = new FakeProvider([FakeProvider.text(answer)]);
  env.LUNA_PLUGIN_MODE = "local";
  const rt = await open(fake);
  const record = builtins()[1];
  if (!record) throw new Error();
  const write = (port: number) =>
    writeFileSync(
      configPath(env),
      `[provider.custom.office]\nbase_url="http://localhost:${port}/v1"\ndefault_model="selected"\n[agent]\nmax_tokens=128`,
    );
  write(8000);
  record.spec.target = { provider: "office", model: "selected" };
  const { card } = resolveProfile(record, rt.profileContext());
  expect(card.blocked).toEqual([]);
  await rt.bindProfile({ version: 1, record, reviewId: card.reviewId });
  expect(await check(rt)).toBe(answer);
  expect(fake.requests[0]).toMatchObject({ model: "selected", system, maxTokens: 128 });
  write(8001);
  await expect(check(rt)).rejects.toBeInstanceOf(EventProblem);
  expect(fake.requests).toHaveLength(1);
  expect(rt.currentBundle).toBeNull();
});

test("D9.3 · смена учётной записи неявного Основного в очереди отменяет передачу данных", async () => {
  const slots = new SlotGate(1);
  const fake = new FakeProvider([FakeProvider.text(answer)]);
  const rt = await open(fake, slots);
  env.LUNA_PROVIDER = "anthropic";
  const opts = { env, registry: PROVIDERS };
  setApiKey("anthropic", "test-account-a", opts);
  const release = await slots.acquire();
  const pending = check(rt);
  try {
    expect(slots.waiting).toBe(1);
    setApiKey("anthropic", "test-account-b", opts);
  } finally {
    release();
  }
  await expect(pending).rejects.toThrow(/Настройки чата изменились/);
  expect(fake.requests).toHaveLength(0);
  expect(slots.active).toBe(0);
  expect(await check(rt)).toBe(answer);
  expect(JSON.stringify(log.info(rt.id)?.meta)).not.toContain("test-account");
});

function setBudget(limit: number) {
  writeFileSync(
    configPath(env),
    `[model]
name="priced"
[model.pricing.priced]
input=1000000
output=1000000
[agent]
max_cost=${limit}`,
  );
}

test("D9.3 · общие токены и max_cost для проверок и обычного хода без двойного списания", async () => {
  setBudget(45);
  const fake = new FakeProvider([
    FakeProvider.text(answer),
    FakeProvider.text("Ответ чата"),
    FakeProvider.text(answer),
  ]);
  const rt = await open(fake);
  const { session } = rt;
  expect(await check(rt)).toBe(answer);
  expect(session.records()).toEqual([]);
  expect(log.info(rt.id)?.meta.semanticUsage).toEqual({
    ...emptyUsage(),
    input: 10,
    output: 5,
    cost: 15,
  });
  const { agent } = await rt.bundle();
  const turn = async () => {
    const events = [];
    for await (const e of agent.run(session, { text: "Обычный ход" })) events.push(e);
    return events.at(-1);
  };
  expect(await turn()).toMatchObject({ event: "turn_done", cost: 15 });
  const history = session.records();
  expect(await check(rt)).toBe(answer);
  expect(session.usage()).toEqual({ ...emptyUsage(), input: 30, output: 15 });
  expect(session.cost()).toBe(45);
  await expect(check(rt)).rejects.toThrow(/лимит расходов/);
  expect(session.records()).toEqual(history);
  expect(await turn()).toMatchObject({ event: "error", kind: "budget" });
  expect(fake.requests).toHaveLength(3);
});

async function pendingFilter(slots: SlotGate, signal?: AbortSignal) {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const fake = new FakeProvider([FakeProvider.text(answer), FakeProvider.text("Ответ чата")]);
  const rt = await open(
    {
      name: "fake",
      async *stream(request): AsyncGenerator<ModelEvent> {
        for await (const event of fake.stream(request)) {
          yield event;
          if (request.system === system && event.type === "usage") {
            entered.resolve();
            await finish.promise;
          }
        }
      },
    },
    slots,
  );
  const { agent } = await rt.bundle();
  const filter = check(rt, signal);
  await Promise.race([entered.promise, filter]);
  return { rt, agent, fake, filter, finish };
}

test("D9.3 · ход ждёт учёта уже начатой проверки до проверки бюджета и занятия слота", async () => {
  setBudget(15);
  const slots = new SlotGate(1);
  const { rt, agent, fake, filter, finish } = await pendingFilter(slots);
  const run = registry.manager.start(agent, rt.session, "Начни работу");
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(run.status).toBe("running");
    expect(rt.session.busy).toBe(false);
    expect(slots.waiting).toBe(0);
  } finally {
    finish.resolve();
    await filter;
    await registry.manager.wait(rt.id);
  }
  expect(run.status).toBe("failed");
  expect(run.error).toContain("budget");
  expect(fake.requests).toHaveLength(1);
  expect(rt.session.cost()).toBe(15);
  expect(slots.active).toBe(0);
});

test("D9.3 · отмена ожидающего хода не снимает резерв, после учёта остатка хватает на ход", async () => {
  setBudget(30);
  const { rt, agent, fake, filter, finish } = await pendingFilter(new SlotGate(2));
  const manager = registry.manager;
  try {
    manager.start(agent, rt.session, "Отмени");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(manager.cancel(rt.id)).toBe(true);
    expect((await manager.wait(rt.id)).status).toBe("cancelled");
    expect(fake.requests).toHaveLength(1);
    expect(rt.session.cost()).toBe(0);
  } finally {
    finish.resolve();
    await filter;
  }
  expect(rt.session.cost()).toBe(15);
  manager.start(agent, rt.session, "Продолжай");
  expect((await manager.wait(rt.id)).status).toBe("done");
  expect(rt.session.cost()).toBe(30);
});

test("D9.3 · отменённая проверка учитывает usage до продолжения работы сессии", async () => {
  setBudget(30);
  const controller = new AbortController();
  const { rt, filter, finish } = await pendingFilter(new SlotGate(1), controller.signal);
  const cost = rt.lock.run(async () => rt.session.cost());
  await new Promise<void>((resolve) => setImmediate(resolve));
  controller.abort();
  finish.resolve();
  await expect(filter).rejects.toThrow(/отменена/);
  expect(await cost).toBe(15);
  expect(rt.lock.locked).toBe(false);
});

test("D9.3 · без max_cost ход отвечает до завершения проверки", async () => {
  const { rt, agent, fake, filter, finish } = await pendingFilter(new SlotGate(2));
  try {
    registry.manager.start(agent, rt.session, "Начни работу");
    expect((await registry.manager.wait(rt.id)).status).toBe("done");
    expect(fake.requests).toHaveLength(2);
  } finally {
    finish.resolve();
    await filter;
  }
});

test("D9.3 · при max_cost проба уступает место ходу в очереди менеджера", async () => {
  setBudget(30);
  const fake = new FakeProvider([FakeProvider.text("Ответ чата"), FakeProvider.text(answer)]);
  const slots = new SlotGate(1);
  const rt = await open(fake, slots);
  const { agent } = await rt.bundle();
  registry.manager.start(agent, rt.session, "Начни работу");
  try {
    expect(rt.session.busy).toBe(false);
    const pending = check(rt);
    expect(slots.active).toBe(0);
    await expect(pending).rejects.toThrow(/завершения/);
  } finally {
    await registry.manager.wait(rt.id);
  }
  expect(fake.requests).toHaveLength(1);
  expect(await check(rt)).toBe(answer);
});

test("D9.3 · при max_cost проба откладывается, пока ход ждёт подтверждения", async () => {
  setBudget(15);
  const fake = new FakeProvider([
    FakeProvider.call("write_file", { file_path: "a.txt", content: "x" }, "write"),
    FakeProvider.text(answer),
  ]);
  const slots = new SlotGate(1);
  const gate = new RateGate(null);
  const rt = await open(fake, slots, gate);
  const { agent } = await rt.bundle();
  const acquire = spyOn(gate, "acquire");
  let waiting = false;
  for await (const e of agent.run(rt.session, { text: "Запиши файл" })) {
    if (e.event !== "approval_needed") continue;
    waiting = true;
    expect(rt.session.usage()).toMatchObject({ input: 10, output: 5 });
    expect(rt.session.cost()).toBe(0);
    await expect(check(rt)).rejects.toThrow(/завершения/);
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(rt.session.pendingApprovals()).toEqual(["write"]);
    rt.session.decide("write", { type: "reject" });
  }
  expect(waiting).toBe(true);
  expect(fake.requests).toHaveLength(1);
  expect(slots.active).toBe(0);
  expect(log.info(rt.id)?.meta.semanticUsage).toBeUndefined();
});

test("D9.3 · при max_cost проверяем занятость повторно после очереди за слотом", async () => {
  setBudget(30);
  const slots = new SlotGate(1);
  const fake = new FakeProvider([FakeProvider.text("Ответ чата"), FakeProvider.text(answer)]);
  const rt = await open(fake, slots);
  const { agent } = await rt.bundle();
  const release = await slots.acquire();
  const pending = check(rt);
  expect(slots.waiting).toBe(1);
  try {
    for await (const e of agent.run(rt.session, { text: "Начни работу" })) {
      if (e.event !== "turn_started") continue;
      release();
      await expect(pending).rejects.toThrow(/завершения/);
      expect(slots.active).toBe(0);
      expect(fake.requests).toHaveLength(0);
    }
  } finally {
    release();
  }
  expect(rt.session.cost()).toBe(15);
  expect(await check(rt)).toBe(answer);
  expect(rt.session.cost()).toBe(30);
});

test("D9.3 · закрытый контур учитывает точный путь, локальный режим и отзыв разрешения до транспорта", async () => {
  const base = "https://internal.test/proxy/v1";
  env.LUNA_PLUGIN_POLICY_FILE = join(tmp, "policy.json");
  const allow = (url: string) =>
    writeFileSync(
      join(tmp, "policy.json"),
      JSON.stringify({ mode: "intranet", targets: { model: [url] } }),
    );
  writeFileSync(
    configPath(env),
    `[model]\nprovider="office"\n[provider.custom.office]\nbase_url="${base}"`,
  );
  const transport = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(
      'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    ),
  );
  try {
    const rt = await open();
    allow(`${base}/other`);
    await expect(check(rt)).rejects.toBeInstanceOf(EventProblem);
    expect(transport).not.toHaveBeenCalled();
    allow(base);
    expect(await check(rt)).toBe("ok");
    expect(transport.mock.calls[0]?.[0]).toBe(`${base}/chat/completions`);
    expect(transport.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual", proxy: false });
    await expect(check(rt, undefined, () => allow(`${base}2`))).rejects.toBeInstanceOf(
      EventProblem,
    );
    allow(base);
    env.LUNA_PLUGIN_MODE = "local";
    await expect(check(rt)).rejects.toBeInstanceOf(EventProblem);
    expect(transport).toHaveBeenCalledTimes(1);
  } finally {
    transport.mockRestore();
  }
});

test("D9.3 · закрытый контур действует и для подмены, локальная модель доступна в офлайне", async () => {
  const fake = new FakeProvider([FakeProvider.text(answer)]);
  const rt = await open(fake);
  env.LUNA_PLUGIN_MODE = "local";
  await expect(check(rt)).rejects.toBeInstanceOf(EventProblem);
  delete env.LUNA_PLUGIN_MODE;
  writeFileSync(configPath(env), "[network]\noffline=true");
  await expect(check(rt)).rejects.toBeInstanceOf(EventProblem);
  env.LUNA_PROVIDER = "ollama";
  expect(await check(rt)).toBe(answer);
  expect(fake.requests).toHaveLength(1);
});

test("D9.3 · лимиты окна и ответа из каталога, отмена во время потока", async () => {
  const controller = new AbortController();
  const slots = new SlotGate(1);
  const calls: number[] = [];
  const rt = await open(
    {
      name: "fake",
      async *stream(request): AsyncGenerator<ModelEvent> {
        calls.push(request.maxTokens ?? 0);
        yield {
          type: "usage",
          usage: { ...emptyUsage(), input: 9, cache_write: 3, output: 4, reasoning: 2 },
        };
        controller.abort(new Error(prompt));
        yield { type: "text_delta", text: answer };
        yield { type: "stop", reason: "end" };
      },
    },
    slots,
  );
  const configure = (size: number) =>
    writeFileSync(
      configPath(env),
      `[model]\nname="small"\n[model.pricing.small]\nmax_output=64\nwindow=${size}`,
    );
  configure(64);
  await expect(check(rt)).rejects.toThrow(/контекст/);
  expect(calls).toEqual([]);
  configure(2048);
  await expect(check(rt, controller.signal)).rejects.toThrow(/отменена/);
  await expect(check(rt, controller.signal)).rejects.toThrow(/отменена/);
  expect(calls).toEqual([64]);
  expect(rt.session.usage()).toEqual({
    ...emptyUsage(),
    input: 9,
    cache_write: 3,
    output: 4,
    reasoning: 2,
  });
  expect(slots.active).toBe(0);
});

test("D9.3 · перепроверка прав после слота проекта и rate gate, отмена и смена модели в очереди", async () => {
  writeFileSync(join(tmp, ".luna.toml"), "[model]\nmax_concurrent=1");
  const slots = new SlotGate(2);
  const gate = new RateGate(null);
  const fake = new FakeProvider([]);
  const rt = await open(fake, slots, gate);
  const release = await slots.acquire(undefined, undefined, {
    project: realpathLoose(tmp),
    limit: 1,
  });
  const ctl = new AbortController();
  const cancelled = check(rt, ctl.signal);
  expect(slots.waiting).toBe(1);
  expect(rt.modelWaiting).toBe(false);
  ctl.abort(new Error(prompt));
  await expect(cancelled).rejects.toThrow(/отменена/);
  const changed = check(rt);
  env.LUNA_MODEL = "different";
  release();
  await expect(changed).rejects.toBeInstanceOf(EventProblem);
  const permit = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  spyOn(gate, "acquire").mockImplementation(async () => {
    waiting.resolve();
    await permit.promise;
  });
  let checks = 0;
  const denied = check(rt, undefined, () => {
    checks++;
    throw new Error(prompt);
  });
  await waiting.promise;
  expect(slots.active).toBe(1);
  expect(checks).toBe(0);
  permit.resolve();
  await expect(denied).rejects.toThrow(/доступ/);
  expect(checks).toBe(1);
  expect([slots.active, slots.waiting]).toEqual([0, 0]);
  expect(fake.requests).toEqual([]);
});

test("D9.3 · отказ провайдера, вызов инструмента и обрыв потока не раскрывают исходные данные", async () => {
  const secret = "test-api-key";
  const fake = new FakeProvider([
    FakeProvider.call("execute", { text: prompt }),
    [
      { type: "text_delta", text: prompt },
      { type: "stop", reason: "max_tokens" },
    ],
    [{ type: "text_delta", text: prompt }],
    [new EventProblem(secret)],
    [
      { type: "usage", usage: { ...emptyUsage(), input: 4, cache_read: 2 } },
      new ProviderError(secret + prompt, "rate_limit", 429, 1),
    ],
  ]);
  const gate = new RateGate(100);
  const slots = new SlotGate(1);
  const rt = await open(fake, slots, gate);
  for (let i = 0; i < 5; i++) {
    const error = await check(rt).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(EventProblem);
    expect(String(error)).not.toContain(secret);
    expect(String(error)).not.toContain(prompt);
  }
  expect(gate.rpm).toBe(50);
  expect(slots.active).toBe(0);
  expect(fake.requests).toHaveLength(5);
  expect(rt.session.records()).toEqual([]);
  expect(log.info(rt.id)?.meta.semanticUsage).toMatchObject({ input: 14, cache_read: 2 });
});

test("D9.3 · отмена при 429 сохраняет общую паузу Retry-After и учёт токенов", async () => {
  const controller = new AbortController();
  const slots = new SlotGate(1);
  let now = 0;
  const gate = new RateGate(100, {
    clock: () => now,
    sleep: async (ms) => {
      now += ms / 1000;
    },
  });
  const rt = await open(
    {
      name: "fake",
      async *stream(): AsyncGenerator<ModelEvent> {
        yield { type: "usage", usage: { ...emptyUsage(), input: 7 } };
        controller.abort(new Error(prompt));
        throw new ProviderError(prompt, "rate_limit", 429, 23);
      },
    },
    slots,
    gate,
  );
  await expect(check(rt, controller.signal)).rejects.toThrow(/^Проверка по смыслу отменена\.$/);
  expect(rt.session.usage().input).toBe(7);
  expect(slots.active).toBe(0);
  expect(gate.rpm).toBe(50);
  await gate.acquire();
  expect(now).toBe(23);
});

test("D9.3 · проба не меняет уже идущий ход", async () => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const fake = new FakeProvider([FakeProvider.text(answer), FakeProvider.text("Готово")]);
  const rt = await open({
    name: "fake",
    async *stream(request): AsyncGenerator<ModelEvent> {
      if (request.system !== system) {
        entered.resolve();
        await finish.promise;
      }
      yield* fake.stream(request);
    },
  });
  const bundle = await rt.bundle();
  registry.manager.start(bundle.agent, rt.session, "Начни работу");
  await entered.promise;
  try {
    const history = rt.session.records();
    expect(await check(rt)).toBe(answer);
    expect(rt.session.busy).toBe(true);
    expect(rt.session.records()).toEqual(history);
    expect(rt.currentBundle).toBe(bundle);
  } finally {
    finish.resolve();
    await registry.manager.wait(rt.id);
  }
  expect(rt.session.busy).toBe(false);
  expect(fake.requests).toHaveLength(2);
});
