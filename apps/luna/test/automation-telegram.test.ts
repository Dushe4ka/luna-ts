import { afterAll, expect, test } from "bun:test";
import { toAbsPath } from "@luna/core";
import { AutomationVersion } from "@luna/protocol";
import { renderMap } from "../src/channels/automation-map.ts";
import { plannerCommand } from "../src/channels/channel-planner.ts";
import { Inbox } from "../src/channels/inbox.ts";
import type { Button } from "../src/channels/menu.ts";
import { ChannelRoutes } from "../src/channels/routes.ts";
import { privateMessage } from "../src/channels/telegram-api.ts";
import { TelegramStore } from "../src/channels/telegram-store.ts";
import { createApp, shutdown } from "../src/server/app.ts";
import { channelAccess, reviewOf } from "../src/server/automation/suggestions.ts";
import { makeSessionBuild } from "../src/server/runtime.ts";
import { cleanup, makeApp, makeEnv, until } from "./support/server.ts";

const { tmp, env } = makeEnv();
const app = makeApp({ ...env, LUNA_AUTOMATIONS_V1: "1" });
afterAll(async () => {
  await shutdown(app);
  cleanup(tmp);
});
async function channelFixture(binding: string, name: string) {
  const { state } = app;
  const root = toAbsPath(tmp);
  const routes = new ChannelRoutes(state);
  routes.init(binding);
  routes.configure(binding, [{ path: root, access: "edit", chats: true }]);
  routes.setControl(binding, "ask");
  Object.assign(state.channels.delivery, {
    resolve: (id: string, dir: string, shared: boolean) =>
      routes.destination(binding, id, dir, shared),
    historyVersion: (address: { version: string }) =>
      routes.grants(binding).find((g) => g.version === address.version)?.chatVersion,
  });
  const { id: sessionId } = await state.runtimes.get(name, root);
  const scopeFor = (id: string) => {
    const info = state.log.info(id);
    return info ? routes.scope(binding, info) : null;
  };
  const selected = scopeFor(sessionId);
  const api = state.automations;
  if (!selected || !api) throw Error("fixture");
  const scope = selected;
  const content = AutomationVersion.parse({
    schemaVersion: 1,
    settings: {},
    permissions: [],
    dependencies: [],
    graph: {
      nodes: [
        { nodeId: "start", type: "manual", version: 1, config: {}, inputs: {} },
        {
          nodeId: "out",
          type: "notify",
          version: 1,
          config: { target: "chat", text: "private" },
          inputs: {},
        },
      ],
      edges: [{ from: { nodeId: "start" }, to: { nodeId: "out" } }],
    },
  });
  return { state, binding, routes, scope, scopeFor, sessionId, api, content };
}

for (const stage of ["recovery", "download", "chat", "only"] as const) {
  test(`Telegram album keeps independent recipients during ${stage}`, async () => {
    const fixture = await channelFixture(
      { recovery: "c", download: "d", chat: "e", only: "f" }[stage].repeat(48),
      stage,
    );
    const { state, binding, scope, sessionId, api, content } = fixture;
    const channel = { ...fixture, control: "ask" as const, allowed: () => true };
    const access = channelAccess(channel);
    if (!access?.editable) throw Error("fixture");
    const owner = JSON.stringify([sessionId, binding, access.key, null]);
    const store = state.log.channels();
    content.graph.nodes[0] = {
      nodeId: "start",
      type: "signal",
      version: 1,
      config: { name: "telegram" },
      inputs: {},
    };
    function publish(title: string) {
      const d = api.save(sessionId, {
        title,
        content,
        expectedRevision: 0,
        baseVersion: 0,
        expectedDraftRevision: 0,
        requestId: crypto.randomUUID(),
      });
      api.publish(sessionId, d.draftId, {
        ...reviewOf(d),
        confirmed: true,
        requestId: crypto.randomUUID(),
      });
      return d.automationId;
    }
    const first = publish("Первая"),
      other = publish("Вторая"),
      later = publish("Новая");
    const subscribe = (id: string, mode: "chat" | "only" | "off") =>
      store.setWorkflowSubscription(owner, sessionId, id, 1, mode);
    const last = stage === "chat" || stage === "only";
    subscribe(first, stage === "only" ? "only" : "chat");
    if (!last) subscribe(other, "only");
    const change = () => {
      subscribe(first, "off");
      if (stage === "download") subscribe(first, "chat");
      subscribe(later, "only");
    };
    const chat: string[][] = [];
    const target = {
      sessionId,
      scope,
      channel,
      allowed: channel.allowed,
      reply: (s: string) => {
        throw Error(s);
      },
      submit: (e: { id: string }, ids: string[]) => {
        const accepted = store.enqueue(binding, e.id, sessionId, Date.now(), "chat");
        if (accepted) chat.push(ids);
        return accepted;
      },
    };
    let downloads = 0;
    const bot = {
      verifiedBinding: () => binding,
      download: async () => {
        if (++downloads === 1 && stage === "download") change();
        return Buffer.from("abc");
      },
    };
    const parts = ["11", "12"].map((fileId) => ({
      binding,
      id: `41:${fileId}`,
      text: "Документ",
      at: Date.now(),
      attachment: {
        kind: "document" as const,
        fileId,
        albumId: "album",
        name: "data.txt",
        size: 3,
      },
    }));
    let inbox = new Inbox(state, bot);
    for (const [index, part] of parts.entries()) {
      if (last && index === 1) subscribe(first, "off");
      expect(inbox.handle(part, target)).toBe(true);
    }
    if (stage === "recovery") {
      inbox.suspend();
      change();
      inbox = new Inbox(state, bot);
      inbox.recover(binding, () => target);
    }
    await inbox.settled();
    for (const part of parts) expect(inbox.handle(part, target)).toBe(true);
    await inbox.settled();
    expect([first, other, later].map((id) => api.execution.history(sessionId, id).length)).toEqual([
      0,
      last ? 0 : 1,
      0,
    ]);
    expect(chat.map((ids) => ids.length)).toEqual(stage === "only" ? [] : [2]);
    expect(downloads).toBe(stage === "only" ? 0 : 2);
    expect(store.pendingBatches(binding)).toHaveLength(0);
  });
}

test("fake Telegram channel uses shared service and rejects stale and revoked buttons", async () => {
  const { state, binding, routes, scope, scopeFor, sessionId, api, content } = await channelFixture(
    "a".repeat(48),
    "shared",
  );
  const d = api.save(sessionId, {
    content,
    title: "Сводка",
    baseVersion: 0,
    expectedDraftRevision: 0,
    expectedRevision: 0,
    requestId: "a",
  });
  let buttons: Button[] = [],
    reply = "",
    allowed = true;
  async function send(data: string, owner = binding) {
    const [command = "", arg = ""] = data.split(" ");
    buttons = [];
    reply = "";
    expect(
      await plannerCommand({
        state,
        binding: owner,
        sessionId,
        scope,
        scopeFor,
        routes,
        control: "ask",
        command,
        arg,
        allowed: () => allowed,
        reply: (s, b = []) => {
          reply = s;
          buttons = b;
        },
      }),
    ).toBe(true);
  }
  function button(label: string) {
    const b = buttons.find((x) => x.label.includes(label));
    if (!b) throw Error(reply + JSON.stringify(buttons));
    return b.data;
  }
  await send("/automations");
  await send(button("Сводка"));
  await send(button("Проверить"));
  expect(reply).toContain("Проба");
  expect(api.execution.history(sessionId, d.automationId)).toHaveLength(0);
  await send(button("К схеме"));
  const publish = button("Включить");
  const bot = { id: 41, bot: "fake", enabled: true, token: "fixture" };
  const callback = (data: string) =>
    privateMessage(
      {
        callback_query: {
          id: "cb",
          from: { id: 2 },
          data,
          message: {
            message_id: 1,
            from: { id: 41, is_bot: true },
            chat: { type: "private", id: 2 },
            reply_markup: { inline_keyboard: [[{ callback_data: publish }]] },
          },
        },
      },
      bot,
    );
  expect(callback(publish)?.callback?.keyboard).toBe("menu");
  expect(callback(`${publish}x`)).toBeNull();
  api.publish(sessionId, d.draftId, {
    automationId: d.automationId,
    baseVersion: 0,
    expectedRevision: d.definitionRevision,
    expectedDraftRevision: d.revision,
    confirmed: true,
    requestId: "desktop",
  });
  await send(publish);
  expect(reply).toContain("устарел");
  await send("/automations");
  await send(button("Сводка"));
  const pause = button("Пауза");
  await send(pause, "b".repeat(48));
  expect(reply).not.toContain("Сводка");
  await send(pause);
  const current = () => api.get(sessionId, d.automationId).definition;
  expect(current().state).toBe("paused");
  const revision = current().revision;
  await send(pause);
  expect(current().revision).toBe(revision);
  const signal = structuredClone(content);
  signal.graph.nodes[0] = {
    nodeId: "start",
    type: "signal",
    version: 1,
    config: { name: "telegram" },
    inputs: {},
  };
  const sub = api.save(sessionId, {
    title: "Приём",
    content: signal,
    baseVersion: 0,
    expectedDraftRevision: 0,
    expectedRevision: 0,
    requestId: "sub",
  });
  api.publish(sessionId, sub.draftId, {
    automationId: sub.automationId,
    baseVersion: 0,
    expectedRevision: sub.definitionRevision,
    expectedDraftRevision: sub.revision,
    confirmed: true,
    requestId: "sub-publish",
  });
  await send("/automations");
  await send(button("Приём"));
  await send(button("В чат и схему"));
  const ctx = {
    state,
    binding,
    sessionId,
    scope,
    scopeFor,
    routes,
    control: "ask" as const,
    allowed: () => allowed,
  };
  const received: string[][] = [];
  const target = {
    sessionId,
    scope,
    channel: ctx,
    allowed: ctx.allowed,
    reply: (s: string) => {
      throw Error(s);
    },
    submit: (e: { id: string }, ids: string[]) => {
      const accepted = state.log.channels().enqueue(binding, e.id, sessionId, Date.now(), "chat");
      if (accepted) received.push(ids);
      return accepted;
    },
  };
  let downloads = 0;
  const fake = {
    verifiedBinding: () => binding,
    download: async () => {
      downloads++;
      return Buffer.from("abc");
    },
  };
  const part = (id: string) => ({
    id: `41:${id}`,
    binding,
    at: Date.now(),
    text: "Файл",
    attachment: {
      kind: "document" as const,
      fileId: id,
      albumId: "group",
      name: "data.txt",
      size: 3,
    },
  });
  const first = new Inbox(state, fake);
  expect(first.handle(part("1"), target)).toBe(true);
  first.suspend();
  const second = new Inbox(state, fake);
  second.recover(binding, () => target);
  second.handle(part("1"), target);
  second.handle(part("2"), target);
  await second.settled();
  expect(received.map((a) => a.length)).toEqual([2]);
  expect(downloads).toBe(2);
  expect(api.execution.history(sessionId, sub.automationId)).toHaveLength(1);
  second.handle(part("3"), target);
  await second.settled();
  expect(received.map((a) => a.length)).toEqual([2, 1]);
  expect(api.execution.history(sessionId, sub.automationId)).toHaveLength(2);
  const text = { id: "41:4", binding, text: "Проверка", at: Date.now() };
  expect(second.handle(text, target)).toBe(true);
  await second.settled();
  second.handle(text, target);
  await second.settled();
  expect(received).toHaveLength(3);
  expect(api.execution.history(sessionId, sub.automationId)).toHaveLength(3);
  expect(second.handle({ ...text, id: "41:5", text: "/yes" }, target)).toBe(false);
  expect(second.handle({ ...text, id: "41:6", callback: true }, target)).toBe(false);
  const journal = state.log.channels();
  const bad = { ...text, id: "41:8" };
  expect(() =>
    state.log.transaction(() => {
      second.handle(bad, target);
      throw Error("before commit");
    }),
  ).toThrow("before commit");
  expect(journal.receivedPart(binding, bad.id)).toBe(false);
  second.suspend();
  const afterCrash = new Inbox(state, fake);
  afterCrash.handle(bad, target);
  expect(journal.receivedPart(binding, bad.id)).toBe(true);
  afterCrash.suspend();
  const retry = new Inbox(state, fake);
  retry.recover(binding, () => target);
  retry.handle(bad, target);
  await retry.settled();
  expect(journal.pendingBatches(binding)).toHaveLength(0);
  expect(api.execution.history(sessionId, sub.automationId)).toHaveLength(4);
  expect(received).toHaveLength(4);
  const failures: string[] = [];
  const broken = new Inbox(state, {
    ...fake,
    download: async () => {
      throw Error("private");
    },
  });
  const unavailable = part("9");
  const { albumId: _, ...single } = unavailable.attachment;
  broken.handle(
    { ...unavailable, attachment: single },
    { ...target, reply: (m) => failures.push(m) },
  );
  await broken.settled();
  expect(failures).toHaveLength(1);
  expect(failures.join("")).not.toContain("private");
  expect(received).toHaveLength(4);
  expect(api.execution.history(sessionId, sub.automationId)).toHaveLength(4);
  await send("/automations");
  await send(button("Приём"));
  await send(button("История"));
  await send(button("Запуск 1"));
  expect(reply).toContain("Шагов");
  const third = new Inbox(state, fake);
  third.handle(part("7"), target);
  allowed = false;
  await third.settled();
  expect(downloads).toBe(3);
  expect(received).toHaveLength(4);
  await send("/automations");
  expect(reply).toBe("");
  allowed = true;
  routes.configure(binding, []);
  await send("/automations");
  expect(reply).toBe("");
  expect(new TextDecoder().decode(await renderMap(content.graph))).not.toContain("private");
}, 15000);

test("gateway routes a verified update and keyboard to publication without a provider", async () => {
  const fixture = makeEnv("tg-workflow-");
  const env = { ...fixture.env, LUNA_AUTOMATIONS_V1: "1" };
  const binding = "b".repeat(48);
  const store = TelegramStore.open(env, true);
  if (!store) throw Error("fixture");
  store.save({
    id: 123,
    bot: "fixture_bot",
    token: "123:fake_only_for_inbox_tests",
    enabled: true,
    owner: { id: 777, binding, account: "777", startMessage: 1 },
  });
  store.close();
  type Card = {
    text: string;
    reply_markup: { inline_keyboard: { text: string; callback_data: string }[][] };
  };
  const sent: Card[] = [];
  const ok = (result: unknown) => Response.json({ ok: true, result });
  let update: ((v: Response) => void) | undefined;
  let clock = 0;
  const app = createApp({
    token: "t",
    env,
    trustCheck: () => true,
    build: makeSessionBuild({
      env,
      providerFactory: () => {
        throw Error("unexpected provider");
      },
    }),
    channels: {
      sendClock: () => (clock += 2000),
      fetch: async (url, init) => {
        switch (url.split("/").at(-1)) {
          case "getMe":
            return ok({ id: 123, is_bot: true, username: "fixture_bot" });
          case "getWebhookInfo":
            return ok({ url: "" });
          case "getUpdates":
            return new Promise<Response>((resolve, reject) => {
              update = resolve;
              init.signal?.addEventListener("abort", () => reject(Error("stop")), { once: true });
            });
          case "sendMessage":
          case "editMessageText":
            sent.push(JSON.parse(String(init.body)));
            return ok({ message_id: 10 });
          default:
            return ok(true);
        }
      },
    },
  });
  try {
    const { state } = app;
    const root = toAbsPath(fixture.tmp);
    const routes = new ChannelRoutes(state);
    routes.init(binding);
    routes.configure(binding, [{ path: root, access: "edit", chats: true }]);
    const { id } = await state.runtimes.get("gateway", root);
    const info = state.log.info(id);
    const scope = info && routes.scope(binding, info);
    if (!scope || !state.automations || !routes.chooseTask(binding, id, scope.version))
      throw Error("scope");
    const api = state.automations;
    const draft = api.save(id, {
      title: "Пример",
      expectedRevision: 0,
      baseVersion: 0,
      expectedDraftRevision: 0,
      requestId: "gateway",
      content: AutomationVersion.parse({
        schemaVersion: 1,
        settings: {},
        permissions: [],
        dependencies: [],
        graph: {
          nodes: [{ nodeId: "start", type: "manual", version: 1, config: {}, inputs: {} }],
          edges: [],
        },
      }),
    });
    state.channels.start();
    const from = { id: 777, is_bot: false };
    const chat = { id: 777, type: "private" };
    async function send(label?: string) {
      await until(() => !!update, 1500);
      const previous = sent.at(-1);
      const data = previous?.reply_markup.inline_keyboard
        .flat()
        .find((b) => b.text.includes(label ?? ""))?.callback_data;
      if (label && !data) throw Error(JSON.stringify(previous));
      const n = sent.length,
        deliver = update;
      update = undefined;
      const message = { message_id: 10, chat, date: Math.floor(Date.now() / 1000) + 1 };
      deliver?.(
        ok([
          {
            update_id: n + 10,
            ...(label
              ? {
                  callback_query: {
                    id: String(n),
                    data,
                    from,
                    message: {
                      ...message,
                      from: { id: 123, is_bot: true },
                      reply_markup: previous?.reply_markup,
                    },
                  },
                }
              : { message: { ...message, from, text: "/automations" } }),
          },
        ]),
      );
      await until(() => sent.length > n, 1500);
    }
    await send();
    await send("Пример");
    await send("Включить");
    expect(api.get(id, draft.automationId).definition.currentVersion).toBe(1);
    expect(sent.at(-1)?.text).toContain("включена");
  } finally {
    await shutdown(app);
    cleanup(fixture.tmp);
  }
});
