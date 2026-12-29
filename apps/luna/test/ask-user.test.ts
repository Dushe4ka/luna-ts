import { afterEach, expect, test } from "bun:test";
import { LunaClient } from "@luna/client";
import { FakeProvider } from "@luna/core";
import type { Message, TurnEvent } from "@luna/protocol";
import { SessionStore } from "@luna/react";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import { cleanup, makeApp, makeEnv, until } from "./support/server.ts";

let app: LunaApp;
let client: LunaClient;
let tmp: string;

async function setup(
  interactive: boolean,
  script: Message[] = [FakeProvider.call("ask_user", { question: "В какое время?" }, "time")],
) {
  const fixture = makeEnv("question-");
  tmp = fixture.tmp;
  const provider = new FakeProvider([...script, FakeProvider.text("done")]);
  app = makeApp(fixture.env, { wrap: () => provider });
  client = new LunaClient({
    baseUrl: "http://localhost",
    token: "t",
    fetch: async (url, init) => {
      const headers = new Headers(init.headers);
      if (!interactive) headers.set("X-Luna-Interactive", "false");
      return app.request(url, { ...init, headers });
    },
  });
  const id = await client.createSession(tmp, { access: "full", confirmFull: true });
  return { id, provider };
}

afterEach(async () => {
  await client.close();
  await shutdown(app);
  cleanup(tmp);
});

test("основной агент в full задаёт вопрос об автоматизации через SSE и получает свой ответ", async () => {
  const { id, provider } = await setup(true);
  const events: TurnEvent[] = [];
  for await (const event of client.send(id, "Настрой отчёт", { workdir: tmp })) {
    events.push(event);
    if (event.event !== "approval_needed") continue;
    const callId = event.value.action_requests[0]?.call_id;
    if (!callId) throw Error("Нет идентификатора вопроса");
    expect(event.value.action_requests).toEqual([
      {
        call_id: callId,
        name: "ask_user",
        args: { question: "В какое время?", multiple: false, options: [] },
        description: "В какое время?",
        suggested_rule: "",
      },
    ]);
    await client.decide(id, callId, { type: "edit", args: { answers: ["в полдень"] } });
  }
  expect(events.at(-1)?.event).toBe("turn_done");
  expect(provider.requests[0]?.system).toContain("automations, use ask_user");
  expect(provider.requests[0]?.tools.find((t) => t.name === "ask_user")?.parameters).toMatchObject({
    required: ["question"],
    properties: { options: { maxItems: 6 } },
  });
  expect(provider.requests[1]?.messages.at(-1)?.content[0]).toMatchObject({
    type: "tool_result",
    call_id: "time",
    is_error: false,
    content: [{ type: "text", text: JSON.stringify({ answers: ["в полдень"] }) }],
  });
});

test("reconnect повторяет только открытый вопрос, ID событий не подменяет ID модели", async () => {
  const { id, provider } = await setup(
    true,
    ["Имя?", "Город?"].map((question) => FakeProvider.call("ask_user", { question }, "call_0")),
  );
  const answer = (value: string) => ({ type: "edit" as const, args: { answers: [value] } });
  const ids: string[] = [];
  for await (const event of client.send(id, "Анкета", { workdir: tmp })) {
    if (event.event !== "approval_needed") continue;
    const request = event.value.action_requests[0];
    if (!request) throw Error("Нет вопроса");
    ids.push(request.call_id);
    if (ids.length === 2) break;
    await client.decide(id, request.call_id, answer("Анна"));
  }
  const [first, second] = ids;
  if (!first || !second) throw Error("Ожидались два вопроса");
  const started: string[] = [];
  const finished: string[] = [];
  const replay: string[] = [];
  for await (const event of client.attach(id)) {
    if (event.event === "tool_started") started.push(event.call_id);
    if (event.event === "tool_finished") finished.push(event.call_id);
    if (event.event !== "approval_needed") continue;
    expect(event.value.action_requests).toMatchObject([
      { call_id: second, args: { question: "Город?" } },
    ]);
    replay.push(...event.value.action_requests.map((request) => request.call_id));
    expect(first).not.toBe(second);
    for (const stale of [first, "call_0"]) {
      await expect(client.decide(id, stale, answer("Анна"))).rejects.toMatchObject({ status: 404 });
    }
    const replies = await Promise.allSettled([
      client.decide(id, second, answer("Омск")),
      client.decide(id, second, answer("Омск")),
    ]);
    expect(replies.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(replies.find((result) => result.status === "rejected")).toMatchObject({
      reason: { status: 404 },
    });
  }
  expect(replay).toEqual([second]);
  expect(started).toEqual(ids);
  expect(finished).toEqual(ids);
  for (const [i, value] of ["Анна", "Омск"].entries()) {
    expect(provider.requests[i + 1]?.messages.at(-1)?.content[0]).toMatchObject({
      type: "tool_result",
      call_id: "call_0",
      content: [{ type: "text", text: JSON.stringify({ answers: [value] }) }],
    });
  }
  for await (const event of client.attach(id)) expect(event.event).not.toBe("approval_needed");
});

test("история Desktop сохраняет вопрос, длинный ответ и пропуск с повторным call_id", async () => {
  const question = `Уточните детали\n${"пример ".repeat(100)}?`;
  const reply = `Текст\n${"Я".repeat(3994)}`;
  const { id } = await setup(true, [
    FakeProvider.call("ask_user", { question }, "same"),
    FakeProvider.call("ask_user", { question: "Ещё?" }, "same"),
  ]);
  for await (const event of client.send(id, "Анкета", { workdir: tmp })) {
    if (event.event !== "approval_needed") continue;
    for (const request of event.value.action_requests) {
      await client.decide(
        id,
        request.call_id,
        request.args.question === question
          ? { type: "edit", args: { answers: [reply] } }
          : { type: "reject" },
      );
    }
  }
  const history = (await client.history(id, tmp)).filter((m) => m.role === "tool");
  expect(history).toMatchObject([
    { question, detail: JSON.stringify({ answers: [reply] }) },
    { question: "Ещё?", detail: '{"skipped":true}' },
  ]);
  const store = new SessionStore({ client, sessionId: id, workdir: tmp });
  try {
    await store.loadHistory();
    expect(store.getSnapshot().items.filter((item) => item.kind === "tool")).toMatchObject([
      { preview: question, answers: [reply] },
      { preview: "Ещё?", answers: [] },
    ]);
  } finally {
    store.dispose();
  }
});

test("неинтерактивный клиент не получает вопрос даже при прямом вызове модели", async () => {
  const { id, provider } = await setup(false);
  for await (const event of client.send(id, "Отчёт", { workdir: tmp })) {
    expect(event.event).not.toBe("approval_needed");
  }
  expect(provider.requests[0]?.tools.map((t) => t.name)).not.toContain("ask_user");
  expect(provider.requests[1]?.messages.at(-1)?.content[0]).toMatchObject({ is_error: true });
});

for (const source of ["desktop", "tui"] as const) {
  test(`уточнение для отложенного сообщения из ${source} доступно через повторное подключение`, async () => {
    const { id, provider } = await setup(true);
    // Подписка приложения на общий поток остаётся между соседними ходами.
    app.state.manager.setWatchers(1);
    await client.queueAction(id, {
      action: "send",
      source,
      requestId: crypto.randomUUID(),
      body: { workdir: tmp, content: "Подготовь отчёт" },
      now: false,
    });
    await until(() => app.state.manager.get(id)?.status === "waiting");
    for await (const event of client.attach(id)) {
      if (event.event !== "approval_needed") continue;
      const question = event.value.action_requests[0];
      if (!question) throw Error("Нет вопроса");
      expect(question.name).toBe("ask_user");
      await client.decide(id, question.call_id, { type: "edit", args: { answers: ["вечером"] } });
    }
    expect(provider.requests[1]?.messages.at(-1)?.content[0]).toMatchObject({
      type: "tool_result",
      is_error: false,
      content: [{ type: "text", text: JSON.stringify({ answers: ["вечером"] }) }],
    });
  });
}
