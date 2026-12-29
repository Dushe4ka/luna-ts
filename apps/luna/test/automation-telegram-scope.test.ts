import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { LunaClient } from "@luna/client";
import { toAbsPath } from "@luna/core";
import { AutomationVersion, userMessage } from "@luna/protocol";
import { remainingRecipients, subscriptions } from "../src/channels/automations.ts";
import { Inbox } from "../src/channels/inbox.ts";
import { ChannelRoutes } from "../src/channels/routes.ts";
import { configPath } from "../src/config/config.ts";
import { shutdown } from "../src/server/app.ts";
import { reviewOf } from "../src/server/automation/suggestions.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

const dispose: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of dispose.splice(0)) await fn();
});

type Failure =
  | "offline"
  | "missing"
  | "duplicate"
  | "read"
  | "revoked"
  | "invalid_graph"
  | "unbound";
async function fixture(failure?: Failure) {
  const { env, tmp } = makeEnv("tg-auto-");
  if (failure === "offline") {
    mkdirSync(dirname(configPath(env)), { recursive: true });
    writeFileSync(configPath(env), "[network]\noffline=true\n");
  }
  const binding = "b".repeat(48);
  const start = () => makeApp({ ...env, LUNA_AUTOMATIONS_V1: "1" });
  let app = start();
  const client = new LunaClient({
    token: "t",
    baseUrl: "http://local",
    fetch: async (url, init) => app.fetch(new Request(url, init)),
  });
  dispose.push(async () => {
    client.close();
    await shutdown(app);
    cleanup(tmp);
  });
  const chat = await client.createSession(tmp),
    other = await client.createSession(tmp);
  for (const id of [chat, other]) app.state.log.append(id, "user", { message: userMessage("чат") });
  const { sessionId: area } = await client.automationScope({ kind: "project", workdir: tmp });
  const api = client.automations(area);
  const recipient = (await api.recipients()).items.find((i) =>
    i.recipient.ref.endsWith(`_${chat}`),
  )?.recipient;
  if (!recipient) throw Error("missing chat");
  let resolutions = 0;
  function connect(init = false) {
    const { state } = app;
    const routes = new ChannelRoutes(state);
    if (init) {
      routes.init(binding);
      routes.configure(binding, [
        { path: toAbsPath(tmp), access: failure === "read" ? "read" : "edit", chats: true },
      ]);
      routes.setControl(binding, "ask");
    }
    Object.assign(state.channels.delivery, {
      resolve: (id: string, path: string, shared = false) => {
        resolutions++;
        if (failure === "unbound") return null;
        return routes.destination(binding, id, path, shared);
      },
      historyVersion: ({ version }: { version: string }) =>
        routes.grants(binding).find((g) => g.version === version)?.chatVersion,
    });
    function scopeFor(id: string) {
      const info = state.log.info(id);
      return info ? routes.scope(binding, info) : null;
    }
    function channel(sessionId = chat) {
      const scope = scopeFor(sessionId);
      if (!scope) throw Error("scope");
      return {
        state,
        sessionId,
        binding,
        routes,
        scope,
        scopeFor,
        control: "ask" as const,
        allowed: () => true,
      };
    }
    return { channel, routes, state };
  }
  let current = connect(true);
  const content = AutomationVersion.parse({
    schemaVersion: 1,
    settings: { history: "full" },
    dependencies: [],
    permissions: [],
    graph: {
      nodes: [
        {
          nodeId: "in",
          type: "signal",
          version: 1,
          inputs: {},
          config: { name: "telegram", recipient },
        },
      ],
      edges: [],
    },
  });
  const trigger = content.graph.nodes[0];
  if (!trigger) throw Error("trigger");
  if (failure === "missing") delete trigger.config.recipient;
  if (failure === "duplicate") content.graph.nodes.push({ ...trigger, nodeId: "second" });
  if (failure === "invalid_graph")
    content.graph.edges.push({
      from: { nodeId: "in", port: "out" },
      to: { nodeId: "absent", port: "in" },
    });
  const draft = await api.createDraft({
    title: "Телеграм",
    content,
    baseVersion: 0,
    expectedRevision: 0,
    expectedDraftRevision: 0,
    requestId: "create",
  });
  const id = draft.automationId;
  expect(subscriptions(current.channel())?.targets.length ?? 0).toBe(0);
  const publish = () =>
    api.publish(draft.draftId, { ...reviewOf(draft), confirmed: true, requestId: "publish" });
  if (failure === "revoked") current.routes.setControl(binding, "limited");
  if (failure) {
    await expect(publish()).rejects.toMatchObject({
      status: 422,
      code: failure === "invalid_graph" ? "invalid_graph" : "invalid_telegram",
    });
    expect((await api.details(id)).definition.currentVersion).toBe(0);
    expect(
      app.state.log.automationStore((db) =>
        db.query("SELECT automation FROM channel_subscriptions WHERE automation=?").all(id),
      ),
    ).toHaveLength(0);
  } else await publish();
  const queued: string[][] = [];
  const target = () => {
    const ctx = current.channel();
    return {
      sessionId: chat,
      scope: ctx.scope,
      channel: ctx,
      allowed: ctx.allowed,
      reply: (s: string) => {
        throw Error(s);
      },
      submit: (e: { id: string }, ids: string[]) => {
        queued.push(ids);
        return ctx.state.log.channels().enqueue(binding, e.id, chat, Date.now(), "chat");
      },
    };
  };
  const inbox = () =>
    new Inbox(app.state, {
      verifiedBinding: () => binding,
      download: async () => Buffer.from("abc"),
    });
  return {
    binding,
    api,
    id,
    chat,
    area,
    other,
    publish,
    queued,
    target,
    inbox,
    resolutions: () => resolutions,
    get current() {
      return current;
    },
    async restart() {
      await shutdown(app);
      app = start();
      current = connect();
    },
    runs: () => api.runs(id),
  };
}

test("Telegram auto_ · explicit recipient persists, one album and one text reach both the selected chat and the workflow", async () => {
  const f = await fixture();
  const { channel } = f.current;
  const before = subscriptions(channel());
  expect(before?.targets).toMatchObject([{ source: f.area, mode: "chat", automation: f.id }]);
  expect(subscriptions(channel(f.other))?.targets).toEqual([]);
  expect(subscriptions({ ...channel(), threadId: 99 })?.targets).toEqual([]);
  await f.publish();
  expect(subscriptions(channel())).toEqual(before);
  const event = { id: "55:11", text: "Счёт", at: Date.now(), binding: f.binding };
  const file = {
    ...event,
    attachment: { kind: "document" as const, fileId: "a", name: "a.txt", size: 3, albumId: "12" },
  };
  const initial = f.inbox();
  expect(initial.handle(file, f.target())).toBeTrue();
  initial.suspend();
  await f.restart();
  const recovered = f.inbox();
  recovered.recover(f.binding, () => f.target());
  recovered.handle(file, f.target());
  recovered.handle(
    { ...file, id: "55:12", attachment: { ...file.attachment, fileId: "b" } },
    f.target(),
  );
  await recovered.settled();
  expect(f.queued.map((a) => a.length)).toEqual([2]);
  expect(await f.runs()).toHaveLength(1);
  const row = f.current.state.log.automationStore((db) =>
    db
      .query<{ body: string }, [string]>(
        "SELECT body FROM automation_steps JOIN automation_runs USING(runId) WHERE automationId=? ORDER BY seq LIMIT 1",
      )
      .get(f.id),
  );
  if (!row) throw Error("step");
  const fields = JSON.parse(row.body).input.fields;
  expect(fields.files).toEqual(f.queued[0]?.map((ref) => ({ kind: "file", ref, version: 1 })));
  expect(fields.text).toContain("Счёт");
  expect(recovered.handle({ ...event, id: "55:13", text: "/yes" }, f.target())).toBeFalse();
  for (let i = 0; i < 2; i++) recovered.handle({ ...event, id: "55:14" }, f.target());
  await recovered.settled();
  expect(f.queued).toHaveLength(2);
  expect(await f.runs()).toHaveLength(2);
  expect(f.current.state.log.channels().pendingBatches(f.binding)).toEqual([]);
});
test("Telegram auto_ · stale revision cannot deliver a queued message, rotated rights do not resubscribe", async () => {
  const f = await fixture();
  const { routes, channel } = f.current;
  const expected = subscriptions(channel());
  if (!expected) throw Error("subscription");
  const inbox = f.inbox();
  inbox.handle({ binding: f.binding, id: "12:9", at: Date.now(), text: "В чат" }, f.target());
  inbox.suspend();
  for (const action of ["pause", "resume"] as const) {
    const { definition } = await f.api.details(f.id);
    await f.api.action(f.id, { action, expectedRevision: definition.revision, requestId: action });
  }
  expect(remainingRecipients(channel(), expected)).toEqual({ chat: true, targets: [] });
  const next = f.inbox();
  next.recover(f.binding, () => f.target());
  await next.settled();
  expect(f.queued).toHaveLength(1);
  expect(await f.runs()).toHaveLength(0);
  routes.setControl(f.binding, "full");
  routes.setControl(f.binding, "ask");
  expect(subscriptions(channel())?.targets).toEqual([]);
});
test("Telegram auto_ · offline never resolves a binding or subscribes", async () => {
  const f = await fixture("offline");
  expect(f.current.state.environment.telegram).toBeFalse();
  expect(subscriptions(f.current.channel())).toBeUndefined();
  expect(f.resolutions()).toBe(0);
  expect(await f.runs()).toHaveLength(0);
});
for (const failure of [
  "read",
  "revoked",
  "missing",
  "unbound",
  "duplicate",
  "invalid_graph",
] as const)
  test(`Telegram auto_ · rollback on ${failure}`, async () => {
    await fixture(failure);
  });

test("Telegram auto_ · failed republication preserves the old subscription, explicit change moves it to the other chat", async () => {
  const f = await fixture();
  const { channel } = f.current;
  const previous = subscriptions(channel())?.targets[0];
  const { definition, published } = await f.api.details(f.id);
  const trigger = published?.graph.nodes[0];
  if (!trigger || !published || !previous) throw Error("publication");
  const recipient = (await f.api.recipients()).items.find((i) =>
    i.recipient.ref.endsWith(`_${f.other}`),
  )?.recipient;
  if (!recipient) throw Error("other");
  const command = {
    automationId: f.id,
    title: "Обновление",
    baseVersion: 1,
    expectedRevision: definition.revision,
    expectedDraftRevision: 0,
    requestId: "edit",
    content: published,
  };
  delete trigger.config.recipient;
  const bad = await f.api.createDraft(command);
  await expect(
    f.api.publish(bad.draftId, { ...reviewOf(bad), requestId: "bad", confirmed: true }),
  ).rejects.toMatchObject({ status: 422, code: "invalid_telegram" });
  expect(subscriptions(channel())?.targets[0]?.revision).toBe(previous.revision);
  trigger.config.recipient = recipient;
  const next = await f.api.updateDraft(bad.draftId, {
    ...command,
    requestId: "edit2",
    expectedRevision: bad.definitionRevision,
    expectedDraftRevision: bad.revision,
  });
  await f.api.publish(next.draftId, { ...reviewOf(next), requestId: "next", confirmed: true });
  expect(subscriptions(channel())?.targets).toEqual([]);
  expect(subscriptions(channel(f.other))?.targets).toMatchObject([
    { automation: f.id, version: 2, mode: "chat" },
  ]);
});
