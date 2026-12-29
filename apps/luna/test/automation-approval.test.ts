import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { LunaClient } from "@luna/client";
import { toAbsPath } from "@luna/core";
import { AutomationVersion, stepApprovalTicket, userMessage } from "@luna/protocol";
import { plannerCommand } from "../src/channels/channel-planner.ts";
import type { ChannelOptions } from "../src/channels/gateway.ts";
import type { Button } from "../src/channels/menu.ts";
import { ChannelRoutes } from "../src/channels/routes.ts";
import { TelegramStore } from "../src/channels/telegram-store.ts";
import { configPath } from "../src/config/config.ts";
import { createApp, shutdown } from "../src/server/app.ts";
import { checkApproval } from "../src/server/automation/approval.ts";
import { reviewOf } from "../src/server/automation/suggestions.ts";
import { makeSessionBuild } from "../src/server/runtime.ts";
import { cleanup, makeApp, makeEnv, until } from "./support/server.ts";

const dispose: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of dispose.splice(0)) await close();
});

function content(seconds: number, telegram: boolean) {
  const ports = ["approved", "rejected", "timeout"];
  return AutomationVersion.parse({
    schemaVersion: 1,
    settings: { history: "full" },
    permissions: [],
    dependencies: [],
    graph: {
      nodes: [
        { nodeId: "start", type: "manual", version: 1, config: {}, inputs: {} },
        {
          nodeId: "ask",
          type: "approval",
          version: 1,
          config: {
            prompt: "Согласовать счёт?",
            seconds,
            telegram,
            preview: "rejected",
            fields: [
              { name: "order", type: "auto", editable: false },
              { name: "comment", type: "string" },
            ],
          },
          inputs: {
            amount: { kind: "field", nodeId: "start", field: "amount", default: 120 },
            order: { kind: "field", nodeId: "start", field: "order", default: "A-7" },
          },
        },
        ...ports.map((port) => ({
          nodeId: port,
          type: "notify",
          version: 1,
          config: { text: port },
          inputs:
            port === "approved" ? { text: { kind: "field", nodeId: "ask", field: "comment" } } : {},
        })),
      ],
      edges: [
        { from: { nodeId: "start" }, to: { nodeId: "ask" } },
        ...ports.map((port) => ({ from: { nodeId: "ask", port }, to: { nodeId: port } })),
      ],
    },
  });
}

async function fixture({
  seconds = 300,
  telegram = false,
  project = false,
  http = false,
  channels,
}: {
  seconds?: number;
  telegram?: boolean;
  project?: boolean;
  http?: boolean;
  channels?: ChannelOptions;
} = {}) {
  const { tmp, env } = makeEnv("approval-");
  if (!telegram) {
    mkdirSync(dirname(configPath(env)), { recursive: true });
    writeFileSync(configPath(env), "[network]\noffline=true\n");
  }
  let trusted = true;
  const start = () => {
    const isolated = { ...env, LUNA_AUTOMATIONS_V1: "1" };
    const trustCheck = () => trusted;
    const server = channels
      ? createApp({
          token: "t",
          env: isolated,
          trustCheck,
          channels,
          build: makeSessionBuild({
            env: isolated,
            providerFactory: () => {
              throw Error("Unexpected model call");
            },
          }),
        })
      : makeApp(isolated, { trustCheck });
    server.state.planner.start(server.state);
    return server;
  };
  let app = start();
  const listener =
    http &&
    Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => app.fetch(request),
    });
  const client = listener
    ? new LunaClient({ baseUrl: listener.url.origin, token: "t" })
    : new LunaClient({
        baseUrl: "http://local",
        token: "t",
        fetch: async (url, init) => app.fetch(new Request(url, init)),
      });
  dispose.push(async () => {
    client.close();
    if (listener) await listener.stop(true);
    await shutdown(app);
    cleanup(tmp);
  });
  const chat = await client.createSession(tmp);
  const otherChat = project ? await client.createSession(tmp) : chat;
  const sessionId = project
    ? (await client.automationScope({ kind: "project", workdir: tmp })).sessionId
    : chat;
  const api = client.automations(sessionId);
  const plan = content(seconds, telegram);
  if (project) {
    app.state.log.append(chat, "user", { message: userMessage("Счета") });
    app.state.log.append(otherChat, "user", { message: userMessage("Уведомления") });
    const { items } = await client.automationRecipients(sessionId);
    const target = items.find((item) => item.recipient.ref.endsWith(`_${chat}`));
    const other = items.find((item) => item.recipient.ref.endsWith(`_${otherChat}`));
    if (!target || !other) throw Error("recipient");
    for (const node of plan.graph.nodes) {
      if (node.type === "notify") node.config.recipient = other.recipient;
      if (node.type === "approval" && telegram) node.config.recipient = target.recipient;
    }
  }
  const draft = await api.createDraft({
    title: "Счета",
    requestId: "create",
    baseVersion: 0,
    expectedRevision: 0,
    expectedDraftRevision: 0,
    content: plan,
  });
  const { draftId, automationId: id } = draft;
  const review = reviewOf(draft);
  expect(await api.validate(draftId, review)).toMatchObject({ valid: true });
  expect(await api.preview(draftId, review)).toMatchObject({ executedSteps: 3, simulatedSteps: 2 });
  expect(await api.runs(id)).toEqual([]);
  const version = await api.publish(draftId, { ...review, requestId: "publish", confirmed: true });
  const requests = api.stepApprovals(id);
  const post = async (body: unknown, sid = sessionId) =>
    app.fetch(
      new Request(`http://local/sessions/${sid}/automations/${id}/step-approvals`, {
        method: "POST",
        headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  const notices = () =>
    app.state.log.automationStore((db) =>
      db
        .query<{ payload: string }, []>("SELECT payload FROM events WHERE type='luna_notice'")
        .all()
        .map((r) => JSON.parse(r.payload).text),
    );
  const run = async (order: string | number = "A-7") => {
    const command = {
      action: "run" as const,
      requestId: "run",
      expectedRevision: version.revision,
      items: [{ id: "row", fields: { amount: 750, order, privateNote: "лишние данные" } }],
    };
    const result = await api.action(id, command);
    expect(await api.action(id, command)).toEqual(result);
    const runId = result.runId;
    if (!runId) throw Error("run");
    await until(() => app.state.automations?.execution.runs.run(runId)?.status === "waiting");
    const [request] = await requests.list();
    if (!request) throw Error("no approval");
    expect(request.runId).toBe(runId);
    expect(request.fields.find((f) => f.name === "amount")?.value).toBe(750);
    expect(request.fields.find((f) => f.name === "order")).toMatchObject({
      editable: false,
      value: order,
      type: typeof order,
    });
    expect(JSON.stringify(request)).not.toContain("лишние данные");
    expect(app.state.automations?.execution.runs.wait(runId, request.stepId)).toMatchObject({
      reason: "step_approval",
      wakeAt: request.expiresAt,
    });
    expect(notices()).toEqual([]);
    return request;
  };
  return {
    tmp,
    client,
    sessionId,
    chat,
    otherChat,
    api,
    id,
    requests,
    run,
    post,
    notices,
    get state() {
      return app.state;
    },
    revokeTrust() {
      trusted = false;
    },
    async restart() {
      await shutdown(app);
      app = start();
    },
  };
}

test("Offline HTTP · persistent request, typed edits, one winner and exactly one downstream notice", async () => {
  const f = await fixture({ http: true });
  expect(f.state.environment.telegram).toBeFalse();
  const request = await f.run();
  await f.restart();
  expect(await f.requests.list()).toEqual([request]);
  const ticket = stepApprovalTicket(request);
  const answer = {
    ...ticket,
    decision: "approve" as const,
    edits: { amount: 735.5, comment: "Исправлено" },
  };
  const results = await Promise.allSettled([f.requests.decide(answer), f.requests.decide(answer)]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect((await f.post(answer)).status).toBe(409);
  await until(() => f.notices().length > 0);
  expect(f.notices()).toEqual(["Исправлено"]);
  expect(await f.requests.list()).toEqual([]);
  const history = await f.api.history(f.id, { runId: request.runId });
  expect(
    history.items.find((step) => step.nodeId === "ask" && step.status === "succeeded")?.output,
  ).toEqual({ decision: "approved", amount: 735.5, order: "A-7", comment: "Исправлено" });
  expect(await f.api.runs(f.id)).toMatchObject([{ status: "ok" }]);
});

test("API · owner, revision, field allowlist, reject without entering required data", async () => {
  const f = await fixture();
  const ticket = stepApprovalTicket(await f.run());
  const decision = { ...ticket, decision: "reject" as const };
  const other = await f.client.createSession(f.tmp);
  expect((await f.post(decision, other)).status).toBe(404);
  for (const invalid of [
    { ownerId: "local" },
    { decision: "timeout" },
    { edits: { amount: 1 } },
    { decision: "approve" },
    { decision: "approve", edits: { comment: " " } },
    { decision: "approve", edits: { order: "B", comment: "ok" } },
    { decision: "approve", edits: { extra: true, comment: "ok" } },
    { decision: "approve", edits: { amount: "3", comment: "ok" } },
    { decision: "approve", edits: { comment: { kind: "recipient", ref: "chat" } } },
    { decision: "approve", edits: { comment: "password=fake" } },
  ])
    expect((await f.post({ ...decision, ...invalid })).status).toBe(422);
  for (const stale of [
    { revision: 90 },
    { version: 3 },
    { requestId: crypto.randomUUID() },
    { stepId: "another" },
  ])
    expect((await f.post({ ...decision, ...stale })).status).toBe(409);
  await f.requests.decide(decision);
  await until(() => !!f.notices().length);
  expect(f.notices()).toEqual(["rejected"]);
  expect((await f.post(decision)).status).toBe(409);
});

test("API · two items on the same node have independent forms and cannot exchange tickets", async () => {
  const f = await fixture({ http: true });
  const definition = (await f.api.details(f.id)).definition;
  const { runId } = await f.api.action(f.id, {
    action: "run",
    requestId: "pair",
    expectedRevision: definition.revision,
    items: [
      { id: "a", fields: { order: "A", amount: 10 } },
      { id: "b", fields: { order: "B", amount: 20 } },
    ],
  });
  if (!runId) throw Error("run");
  await until(() => f.state.automations?.execution.runs.run(runId)?.status === "waiting");
  const requests = await f.requests.list();
  expect(requests).toHaveLength(2);
  const [first, second] = requests;
  if (!first || !second) throw Error("requests");
  expect(first.stepId).not.toBe(second.stepId);
  expect(first.requestId).not.toBe(second.requestId);
  expect(
    (
      await f.post({
        ...stepApprovalTicket(first),
        requestId: second.requestId,
        decision: "reject",
      })
    ).status,
  ).toBe(409);
  await f.requests.decide({ ...stepApprovalTicket(second), decision: "reject" });
  await until(() => f.notices().length === 1);
  expect(await f.requests.list()).toEqual([first]);
  await f.requests.decide({
    ...stepApprovalTicket(first),
    decision: "approve",
    edits: { comment: "Принято" },
  });
  await until(() => f.notices().length === 2);
  expect(f.notices()).toEqual(["rejected", "Принято"]);
});

test("API · pause invalidates old controls and the resumed request keeps its deadline", async () => {
  const f = await fixture();
  const before = await f.run(77);
  const stale = { ...stepApprovalTicket(before), decision: "reject" };
  await f.api.action(f.id, {
    action: "pause",
    requestId: "pause",
    expectedRevision: before.revision,
  });
  expect(await f.requests.list()).toEqual([]);
  expect((await f.post(stale)).status).toBe(409);
  const paused = (await f.api.details(f.id)).definition;
  await f.api.action(f.id, {
    action: "resume",
    requestId: "resume",
    expectedRevision: paused.revision,
  });
  const [current] = await f.requests.list();
  if (!current) throw Error("request lost after resume");
  expect(current.revision).toBeGreaterThan(before.revision);
  expect(current).toEqual({ ...before, revision: current.revision });
  expect((await f.post(stale)).status).toBe(409);
  await f.requests.decide({ ...stepApprovalTicket(current), decision: "reject" });
  await until(() => !!f.notices().length);
  expect(f.notices()).toEqual(["rejected"]);
});

test("API · a recorded decision survives a restart before execution continues", async () => {
  const f = await fixture();
  const request = await f.run();
  const answer = {
    ...stepApprovalTicket(request),
    decision: "approve" as const,
    edits: { comment: "После перезапуска" },
  };
  await f.requests.decide(answer);
  expect(f.notices()).toEqual([]);
  await f.restart();
  expect((await f.post(answer)).status).toBe(409);
  await until(() => !!f.notices().length);
  expect(f.notices()).toEqual(["После перезапуска"]);
});

test("API · revoking trust after accepting a decision prevents the next step", async () => {
  const f = await fixture();
  const request = await f.run();
  await f.requests.decide({
    ...stepApprovalTicket(request),
    decision: "approve",
    edits: { comment: "Не отправлять" },
  });
  f.revokeTrust();
  await until(() => f.state.automations?.execution.runs.run(request.runId)?.status === "paused");
  expect(f.notices()).toEqual([]);
});

test("API · the planner wakes an unanswered request after restart and never accepts a late decision", async () => {
  const f = await fixture({ seconds: 1, http: true });
  const request = await f.run();
  await f.restart();
  await until(() => f.notices().length > 0, 4000);
  expect(Date.now()).toBeGreaterThanOrEqual(request.expiresAt);
  expect(f.notices()).toEqual(["timeout"]);
  expect((await f.post({ ...stepApprovalTicket(request), decision: "reject" })).status).toBe(409);
});

test("API · an expired request cannot be answered even before the planner wakes it", async () => {
  const f = await fixture({ seconds: 1 });
  const request = await f.run();
  f.state.planner.stop();
  await until(() => Date.now() >= request.expiresAt);
  expect(f.state.automations?.execution.runs.wait(request.runId, request.stepId)?.reason).toBe(
    "step_approval",
  );
  expect(await f.requests.list()).toEqual([]);
  expect((await f.post({ ...stepApprovalTicket(request), decision: "reject" })).status).toBe(409);
  expect(f.notices()).toEqual([]);
  await f.restart();
  await until(() => !!f.notices().length);
  expect(f.notices()).toEqual(["timeout"]);
});

for (const reason of ["grant", "cancel", "trust"] as const)
  test(`API · invalidate a pending request on ${reason}`, async () => {
    const f = await fixture();
    const request = await f.run();
    if (reason === "grant")
      f.state.log.automationStore((db) =>
        db.run("DELETE FROM automation_grants WHERE sessionId=? AND automationId=?", [
          f.sessionId,
          f.id,
        ]),
      );
    if (reason === "cancel")
      await f.api.control(f.id, request.runId, { version: 1, action: "cancel" });
    if (reason === "trust") f.revokeTrust();
    const response = await f.post({ ...stepApprovalTicket(request), decision: "reject" });
    expect(response.status).toBe(reason === "trust" ? 404 : 409);
    if (reason !== "trust") expect(await f.requests.list()).toEqual([]);
    expect(f.notices()).toEqual([]);
  });

async function phone(project: boolean) {
  const f = await fixture({ telegram: true, project });
  const { state } = f;
  const binding = "b".repeat(48);
  const routes = new ChannelRoutes(state);
  routes.init(binding);
  const root = toAbsPath(f.tmp);
  routes.configure(binding, [{ path: root, access: "edit", chats: true }]);
  routes.setControl(binding, "ask");
  Object.assign(state.channels.delivery, {
    resolve: (id: string, dir: string, shared = false) =>
      routes.destination(binding, id, dir, shared),
    historyVersion: ({ version }: { version: string }) =>
      routes.grants(binding).find((g) => g.version === version)?.chatVersion,
  });
  const scopeFor = (id: string) => {
    const info = state.log.info(id);
    return info && routes.scope(binding, info);
  };
  const request = await f.run();
  let buttons: Button[] = [];
  let text = "";
  async function send(command: string, threadId?: number, sessionId = f.chat) {
    const scope = scopeFor(sessionId);
    if (!scope) throw Error("scope");
    buttons = [];
    text = "";
    await plannerCommand({
      state,
      binding,
      routes,
      scope,
      sessionId,
      scopeFor,
      threadId,
      control: "ask",
      allowed: () => true,
      command: "/automations",
      arg: command.slice("/automations".length).trim(),
      reply: (s, b = []) => {
        text = s;
        buttons = b;
      },
    });
    return text;
  }
  function button(label: string) {
    const match = buttons.find((b) => b.label.includes(label));
    if (!match) throw Error(text + JSON.stringify(buttons));
    return match.data;
  }
  async function edit(name: string, value: string) {
    const message = await send(button(`Изменить · ${name}`));
    const command = message.match(/\/automations fill-[a-f0-9-]{36}/)?.[0];
    if (!command) throw Error(message);
    return send(`${command} ${value}`);
  }
  await send("/automations");
  await send(button("На согласовании"));
  expect(await send(button("Счета"))).toContain("amount · 750");
  return { f, routes, binding, send, button, request, edit };
}

for (const project of [false, true])
  test(`Telegram · edit and confirm on a separate keyboard, shared with Desktop (project=${project})`, async () => {
    const { f, send, button, request, edit } = await phone(project);
    expect(await edit("amount", "725,5")).toContain("725.5");
    expect(await edit("comment", "Подтверждаю")).toContain("Подтверждаю");
    const approve = button("Одобрить");
    expect(await send(approve, 14)).toContain("устарел");
    expect(await send(`${approve.replace("/automations ", "/automations fill-")} 100`)).toContain(
      "устарел",
    );
    expect(await f.requests.list()).toEqual([request]);
    expect(await send(approve)).toContain("одобрены");
    expect(await send(approve)).toContain("устарел");
    expect((await f.post({ ...stepApprovalTicket(request), decision: "reject" })).status).toBe(409);
    await until(() => !!f.notices().length);
    expect(f.notices()).toEqual(["Подтверждаю"]);
    const history = await f.api.history(f.id, { runId: request.runId });
    expect(
      history.items.find((step) => step.nodeId === "ask" && step.status === "succeeded")?.output,
    ).toMatchObject({ amount: 725.5 });
  });

test("Telegram · auto_ uses the selected approval chat even when notify targets a different chat in the same project", async () => {
  const { f, send, button, request } = await phone(true);
  expect(f.sessionId).toStartWith("auto_");
  expect(f.chat).not.toBe(f.otherChat);
  const reject = button("Отклонить");
  await send("/automations", undefined, f.otherChat);
  expect(() => button("На согласовании")).toThrow();
  expect(await send(reject, undefined, f.otherChat)).toContain("устарел");
  expect(await f.requests.list()).toEqual([request]);
  expect(await send(reject)).toContain("отклонён");
  await until(() => !!f.notices().length);
  expect(f.notices()).toEqual(["rejected"]);
});

test("Telegram · auto_ rejects missing or stale recipients and Desktop can still answer after chat deletion", async () => {
  const { f, send, button, request } = await phone(true);
  const node = (await f.api.details(f.id)).published?.graph.nodes.find(
    (n) => n.type === "approval",
  );
  if (!node) throw Error("approval");
  const validate = () => checkApproval(node, f.state, f.sessionId);
  expect(validate).not.toThrow();
  const saved = node.config.recipient;
  if (!saved) throw Error("recipient");
  delete node.config.recipient;
  expect(validate).toThrow();
  const otherRoot = dirname(configPath(f.state.env));
  mkdirSync(otherRoot, { recursive: true });
  const outside = await f.client.createSession(otherRoot);
  f.state.log.append(outside, "user", { message: userMessage("Другой проект") });
  const otherScope = await f.client.automationScope({ kind: "project", workdir: otherRoot });
  const [foreign] = (await f.client.automationRecipients(otherScope.sessionId)).items;
  if (!foreign) throw Error("foreign recipient");
  node.config.recipient = foreign.recipient;
  expect(validate).toThrow();
  node.config.recipient = saved;
  expect((await f.client.deleteSession(f.chat)).deleted).toBeTrue();
  expect(validate).toThrow();
  await send("/automations", undefined, f.otherChat);
  expect(() => button("На согласовании")).toThrow();
  expect(await f.requests.list()).toEqual([request]);
  await f.requests.decide({
    ...stepApprovalTicket(request),
    decision: "approve",
    edits: { comment: "Desktop" },
  });
  await until(() => !!f.notices().length);
  expect(f.notices()).toEqual(["Desktop"]);
});

test("Telegram · rotation of permissions invalidates the old menu and hides the original data", async () => {
  const { f, send, button, routes, binding, request } = await phone(false);
  const reject = button("Отклонить");
  routes.setControl(binding, "full");
  routes.setControl(binding, "ask");
  expect(await send(reject)).toContain("устарел");
  await send("/automations");
  expect(() => button("На согласовании")).toThrow();
  await f.requests.decide({ ...stepApprovalTicket(request), decision: "reject" });
  await until(() => !!f.notices().length);
  expect(f.notices()).toEqual(["rejected"]);
});

for (const project of [false, true])
  test(`Telegram gateway · typed commands can stage a field but only a real menu can decide (auto_=${project})`, async () => {
    type Card = {
      text: string;
      reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] };
    };
    const cards: Card[] = [];
    const ok = (result: unknown) => Response.json({ ok: true, result });
    let clock = 0;
    let started = false;
    const f = await fixture({
      telegram: true,
      project,
      channels: {
        sendClock: () => (clock += 2000),
        fetch: async (url, init) => {
          switch (url.split("/").at(-1)) {
            case "getMe":
              return ok({ id: 123, is_bot: true, username: "fixture_bot" });
            case "getWebhookInfo":
              return ok({ url: "" });
            case "getUpdates":
              started = true;
              return new Promise<Response>((_, reject) =>
                init.signal?.addEventListener("abort", () => reject(Error("stop")), { once: true }),
              );
            case "sendMessage":
            case "editMessageText":
              cards.push(JSON.parse(String(init.body)));
              return ok({ message_id: 10 });
            default:
              return ok(true);
          }
        },
      },
    });
    const { state, chat } = f;
    const binding = "b".repeat(48);
    const store = TelegramStore.open(state.env, true);
    if (!store) throw Error("No test store");
    try {
      store.save({
        id: 123,
        bot: "fixture_bot",
        token: "123:fake_only_for_approval_tests",
        enabled: true,
        owner: { id: 777, binding, account: "777", startMessage: 1 },
      });
    } finally {
      store.close();
    }
    const routes = new ChannelRoutes(state);
    routes.init(binding);
    routes.configure(binding, [{ path: toAbsPath(f.tmp), access: "edit", chats: true }]);
    routes.setControl(binding, "ask");
    const info = state.log.info(chat);
    const scope = info && routes.scope(binding, info);
    if (!scope || !routes.chooseTask(binding, chat, scope.version)) throw Error("No selected chat");
    state.channels.start();
    await until(() => started);
    const request = await f.run();
    async function send(text: string, callback = false) {
      const before = cards.length;
      await state.channels.receive({
        binding,
        id: crypto.randomUUID(),
        at: Date.now() + 1000,
        text,
        ...(callback && { callback: true, menuMessage: 10 }),
      });
      await until(() => cards.length > before);
      return cards[before]?.text ?? "";
    }
    function button(name: string) {
      const card = cards.at(-1);
      const item = card?.reply_markup?.inline_keyboard.flat().find((b) => b.text.includes(name));
      if (!item) throw Error(JSON.stringify(card));
      return item.callback_data;
    }
    await send("/automations");
    await send(button("На согласовании"), true);
    await send(button("Счета"), true);
    const instruction = await send(button("Изменить · comment"), true);
    const fill = instruction.match(/\/automations fill-[a-f0-9-]{36}/)?.[0];
    if (!fill) throw Error(instruction);
    expect(await send(`${fill} Один  два`)).toContain("Один  два");
    const approve = button("Одобрить");
    expect(await send(approve)).toContain("кнопкой");
    expect(await f.requests.list()).toEqual([request]);
    expect(await send(approve, true)).toContain("одобрены");
    await until(() => !!f.notices().length);
    expect(f.notices()).toEqual(["Один  два"]);
  });
