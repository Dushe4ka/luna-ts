import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { LunaClient } from "@luna/client";
import { FakeProvider, makeSpec, type Provider, Session, toAbsPath } from "@luna/core";
import { assistantMessage, messageText, userMessage } from "@luna/protocol";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

let tmp: string;
let app: LunaApp;
let client: LunaClient;
let trusted: boolean;

async function setup(provider: Provider) {
  const fixture = makeEnv();
  tmp = fixture.tmp;
  trusted = true;
  app = makeApp(fixture.env, { wrap: () => provider, trustCheck: () => trusted });
  client = new LunaClient({
    baseUrl: "http://localhost",
    token: "t",
    fetch: async (url, init) => app.request(url, init),
  });
  const id = Session.create(app.state.log, toAbsPath(tmp)).id;
  const rt = await app.state.runtimes.get(id, tmp);
  const { runner, agent } = await rt.bundle();
  return { id, session: rt.session, runner, agent };
}

afterEach(async () => {
  await client.close();
  await shutdown(app);
  cleanup(tmp);
});

test("опрос видит публичный поток, уточнение получает только выбранный запуск на следующем шаге", async () => {
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const target = new FakeProvider([
    assistantMessage([
      { type: "thinking", text: "secret", signature: "internal", provider: "fake" },
      { type: "text", text: "Читаю" },
      { type: "text", text: " файл" },
      ...FakeProvider.call("read_file", { file_path: "private.txt" }).content,
    ]),
    FakeProvider.text("Готово"),
    FakeProvider.text("Новый ответ"),
  ]);
  const sibling = new FakeProvider([FakeProvider.text("Другой ответ")]);
  const { id, session, runner, agent } = await setup({
    name: "fake",
    async *stream(request) {
      const fake = request.messages.some((m) => messageText(m) === "Другая задача")
        ? sibling
        : target;
      for await (const event of fake.stream(request)) {
        yield event;
        if (event.type === "text_delta" && event.text === "Читаю") {
          ready.resolve();
          await release.promise;
        }
      }
    },
  });
  writeFileSync(join(tmp, "private.txt"), "secret tool output");
  const other = Session.create(app.state.log, toAbsPath(tmp));
  const first = runner.run(agent, session, "researcher", "Задача", { runId: "one" });
  await ready.promise;
  try {
    const partial = await client.agentChat(id, "one");
    expect(partial).toEqual({
      messages: [
        { role: "task", text: "Задача" },
        { role: "assistant", text: "Читаю" },
      ],
      canSend: true,
    });
    await expect(client.agentChat(other.id, "one")).rejects.toMatchObject({ status: 404 });
    await expect(client.sendAgentMessage(other.id, "one", "чужое")).rejects.toMatchObject({
      status: 404,
    });
    await expect(client.sendAgentMessage(id, "one", "  ")).rejects.toMatchObject({ status: 400 });
    trusted = false;
    await expect(client.agentChat(id, "one")).rejects.toMatchObject({ status: 403 });
    await expect(client.sendAgentMessage(id, "one", "тест")).rejects.toMatchObject({ status: 403 });
    trusted = true;
    const sent = await client.sendAgentMessage(id, "one", "Проверь ещё");
    expect(sent.messages).toEqual([...partial.messages, { role: "user", text: "Проверь ещё" }]);
    expect(await client.agentChat(id, "one")).toEqual(sent);
    await runner.run(agent, session, "researcher", "Другая задача", { runId: "two" });
    expect(sibling.requests[0]?.messages).toEqual([userMessage("Другая задача")]);
    expect(session.drainQueue()).toEqual([]);
    expect(target.requests).toHaveLength(1);
  } finally {
    release.resolve();
    await first;
  }
  const result = await first;
  expect(result.ok).toBe(true);
  expect(target.requests[0]?.messages).toEqual([userMessage("Задача")]);
  expect(target.requests[1]?.messages.map((m) => m.role)).toEqual([
    "user",
    "assistant",
    "tool",
    "user",
  ]);
  expect(target.requests[1]?.messages.at(-1)).toEqual(userMessage("Проверь ещё"));
  const done = await client.agentChat(id, "one");
  expect(done).toEqual({
    messages: [
      { role: "task", text: "Задача" },
      { role: "assistant", text: "Читаю файл" },
      { role: "user", text: "Проверь ещё" },
      { role: "activity", text: "read_file" },
      { role: "assistant", text: "Готово" },
    ],
    canSend: false,
  });
  await runner.run(agent, session, "researcher", "Продолжение", {
    runId: "again",
    resume: result.sessionId,
  });
  await app.state.runtimes.drop(id);
  expect(await client.agentChat(id, "one")).toEqual(done);
  expect(await client.agentChat(id, "again")).toEqual({
    messages: [
      { role: "task", text: "Продолжение" },
      { role: "assistant", text: "Новый ответ" },
    ],
    canSend: false,
  });
  await expect(client.sendAgentMessage(id, "one", "поздно")).rejects.toMatchObject({ status: 409 });
  expect(target.requests).toHaveLength(3);
  await app.state.runtimes.drop(id);
  expect(app.state.log.delete(id)).toBe(true);
  expect(app.state.log.agentMessages(id, "one")).toEqual([]);
});

test("уточнения во время текстового ответа не теряются, лимит шагов соблюдается", async () => {
  const fake = new FakeProvider([FakeProvider.text("Ответ"), FakeProvider.text("Уточнение")]);
  const { id, runner, agent, session } = await setup({
    name: "fake",
    async *stream(request) {
      yield* fake.stream(request);
      if (fake.requests.length === 1) {
        await client.sendAgentMessage(id, "run", "первое");
        await client.sendAgentMessage(id, "run", "второе");
      } else {
        await expect(client.sendAgentMessage(id, "run", "третье")).rejects.toMatchObject({
          status: 409,
        });
      }
    },
  });
  const spec = makeSpec("test", "d", "p", { maxSteps: 2 });
  const result = await runner.run(agent, session, spec, "Задача", { runId: "run" });
  expect(result.ok).toBe(true);
  expect(fake.requests).toHaveLength(2);
  expect(fake.requests[1]?.messages.slice(-2)).toEqual([
    userMessage("первое"),
    userMessage("второе"),
  ]);
  expect((await client.agentChat(id, "run")).messages.map((m) => m.text)).toEqual([
    "Задача",
    "Ответ",
    "первое",
    "второе",
    "Уточнение",
  ]);
});

test("stop сразу закрывает ввод, даже пока провайдер ещё не вернул управление", async () => {
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { id, runner, agent, session } = await setup({
    name: "fake",
    async *stream(request) {
      ready.resolve();
      await release.promise;
      yield* new FakeProvider([FakeProvider.text("поздно")]).stream(request);
    },
  });
  const running = runner.run(agent, session, "researcher", "Стоп", { runId: "stop" });
  await ready.promise;
  try {
    expect((await client.agentChat(id, "stop")).canSend).toBe(true);
    await client.stopAgent(id, "stop");
    expect((await client.agentChat(id, "stop")).canSend).toBe(false);
    await expect(client.sendAgentMessage(id, "stop", "ещё")).rejects.toMatchObject({ status: 409 });
  } finally {
    release.resolve();
    await running;
  }
  expect((await running).cancelled).toBe(true);
});
