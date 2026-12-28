import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { canonicalPath, EventLog, toAbsPath, userStateDir } from "@luna/core";
import type { AutomationGrant } from "@luna/protocol";
import { Gateway } from "../src/channels/gateway.ts";
import { configPath } from "../src/config/config.ts";
import { piEdition } from "../src/extensions/pi-pack.ts";
import { createApp, shutdown } from "../src/server/app.ts";
import { readTokenFile, type TokenFile, writeTokenFile } from "../src/server/auth.ts";
import {
  type AccessContext,
  authorize,
  type EffectRequest,
} from "../src/server/automation/access.ts";
import { resolveEnvironment } from "../src/server/automation/environment.ts";
import { type Actor, AutomationReviews } from "../src/server/automation/review.ts";
import {
  type ChannelPlannerContext,
  channelGrant,
  type PlannerDelivery,
  resolveBinding,
} from "../src/server/planner-delivery.ts";
import { ensureRunning, runServe } from "../src/server/run.ts";
import { type Platform, serviceEnvironment, writeService } from "../src/service/state.ts";
import { dbPath } from "../src/store.ts";
import { VERSION } from "../src/version.ts";
import { cleanup, type Env, makeApp, makeEnv, seed } from "./support/server.ts";

let env: Env;
let tmp: string;
beforeEach(() => {
  ({ tmp, env } = makeEnv("luna-access-"));
});
afterEach(() => cleanup(tmp));

const write: EffectRequest = {
  operationId: "run1/step2/item3/call4",
  nodeId: "store",
  digest: "input-v1",
  permission: { kind: "write", resource: "report" },
};
const network: EffectRequest = {
  ...write,
  permission: { kind: "network", resource: "reports" },
};
const service = {
  id: "office",
  revision: "r1",
  network: "internal",
  purpose: "result",
  url: "https://office.test/reports",
} as const;
const grant: AutomationGrant = {
  id: "g1",
  automationId: "a",
  version: 3,
  revision: 2,
  ownerId: "owner",
  projectId: "p",
  sessionId: "s",
  mode: "ask",
  permissions: [
    write.permission,
    network.permission,
    { kind: "connection", resource: service.id },
    { kind: "read", resource: "inbox" },
    { kind: "tool", resource: "edit" },
    { kind: "notify", recipient: { kind: "recipient", ref: "self" } },
  ],
};
const actor: Actor = { ownerId: "owner", projectId: "p", sessionId: "s", source: "desktop" };
function access(mode: AutomationGrant["mode"] = "ask"): AccessContext {
  const scope = { origin: "local", profileId: "editor" } as const;
  return {
    grant: { ...grant, mode },
    scope,
    current: { ...grant, ...scope, mode: "full" },
    environment: resolveEnvironment({ env }),
    policy: () => ({
      admin: "allow",
      owner: "allow",
      project: "allow",
      profile: "allow",
      node: "allow",
      tool: "allow",
    }),
  };
}

test("повышение прав чата после публикации, повтор чужого подтверждения и полный доступ без сети", () => {
  const ctx = access();
  using db = new Database(":memory:");
  const reviews = new AutomationReviews(
    db,
    () => ({ ctx, effect: write }),
    () => 1,
  );
  const ticket = reviews.issue(ctx, write, actor, 10);
  const once = reviews.approve(ticket, actor);
  const other = access();
  other.current.ownerId = "stranger";
  const offline = access("full");
  offline.scope.connection = offline.current.connection = service;
  offline.environment = resolveEnvironment({ env, localOnly: true });
  const decisions = [
    authorize(ctx, write),
    reviews.consume(once, other, write),
    authorize(offline, network),
  ];
  expect(decisions).toEqual(["ask", "deny", "deny"]);
});

const read: EffectRequest = { ...write, permission: { kind: "read", resource: "inbox" } };
const tool: EffectRequest = { ...write, permission: { kind: "tool", resource: "edit" } };
const notify: EffectRequest = {
  ...write,
  permission: { kind: "notify", recipient: { kind: "recipient", ref: "self" } },
};
const channel = {
  id: "chat",
  projectKey: "project",
  version: "project-1",
  historyVersion: "history-1",
  threadId: 7,
  access: "edit",
  control: "session",
  shared: true,
  noFiles: false,
} as const;
function remote() {
  const ctx = access("full");
  ctx.scope = { origin: "telegram", profileId: "editor", channel };
  ctx.current = { ...ctx.current, ...ctx.scope };
  return ctx;
}

test("ask, auto, full ограничены текущей политикой инструмента и узла", () => {
  const ask = access();
  const auto = access("auto");
  const full = access("full");
  for (const ctx of [ask, auto, full]) {
    expect(authorize(ctx, read)).toBe("allow");
    expect(authorize(ctx, notify)).toBe("allow");
    expect(authorize(ctx, { ...tool, review: "protected" })).toBe("ask");
    expect(authorize(ctx, { ...write, review: "change" })).toBe("ask");
    expect(authorize(ctx, { ...write, review: "unknown" })).toBe("ask");
    expect(authorize(ctx, { ...write, permission: { kind: "write", resource: "other" } })).toBe(
      "deny",
    );
    expect(
      authorize(ctx, {
        ...notify,
        permission: { kind: "notify", recipient: { kind: "recipient", ref: "other" } },
      }),
    ).toBe("deny");
    for (const key of ["admin", "owner", "project", "profile", "node", "tool"] as const) {
      const policy = () => ({ ...ctx.policy(write), [key]: "deny" as const });
      expect(authorize({ ...ctx, policy }, write)).toBe("deny");
    }
    expect(
      authorize({ ...ctx, policy: () => ({ ...ctx.policy(write), tool: "ask" }) }, write),
    ).toBe("ask");
  }
  expect(
    authorize({ ...ask, policy: () => ({ ...ask.policy(write), explicit: true }) }, write),
  ).toBe("allow");
  expect(authorize(auto, write)).toBe("allow");
  expect(authorize(auto, { ...tool, risky: true })).toBe("ask");
  expect(authorize(full, { ...tool, risky: true })).toBe("allow");
  full.current.mode = "ask";
  expect(authorize(full, tool)).toBe("ask");
});

test("отзыв версии, смена происхождения, привязки, истории или темы закрывают и чтение образцов", () => {
  const ctx = remote();
  expect(authorize(ctx, write)).toBe("allow");
  for (const diff of [
    { id: "other" },
    { automationId: "other" },
    { revision: 3 },
    { version: 4 },
    { ownerId: "other" },
    { projectId: "other" },
    { sessionId: "other" },
    { profileId: "reader" },
    { origin: "local" as const },
    { revoked: true },
  ]) {
    const stale = { ...ctx, current: { ...ctx.current, ...diff } };
    expect(authorize(stale, read)).toBe("deny");
    expect(authorize(stale, notify)).toBe("deny");
  }
  for (const diff of [
    { id: "other" },
    { version: "project-2" },
    { projectKey: "other" },
    { historyVersion: "history-2" },
    { threadId: 8 },
    { shared: false },
    { control: "limited" as const },
  ]) {
    ctx.current.channel = { ...channel, ...diff };
    expect(authorize(ctx, read)).toBe("deny");
    expect(authorize(ctx, notify)).toBe("deny");
  }
  ctx.current.channel = { ...channel, control: "ask" };
  expect(authorize(ctx, write)).toBe("ask");
  ctx.scope.channel = ctx.current.channel;
  ctx.current.channel = { ...channel, control: "full" };
  expect(authorize(ctx, write)).toBe("ask");
  ctx.current.channel = { ...channel, access: "read" };
  expect(authorize(ctx, write)).toBe("deny");
  expect(authorize(ctx, read)).toBe("allow");
  ctx.current.channel = { ...channel, noFiles: true };
  expect(authorize(ctx, read)).toBe("deny");
  delete ctx.current.channel;
  expect(authorize(ctx, notify)).toBe("deny");
});

test("подключение разрешено только для согласованного адреса и версии даже в full", () => {
  const ctx = access("full");
  expect(authorize(ctx, network)).toBe("deny");
  ctx.scope.connection = ctx.current.connection = service;
  expect(authorize(ctx, network)).toBe("allow");
  for (const diff of [
    { id: "other" },
    { revision: "r2" },
    { url: "https://outside.test/reports" },
    { purpose: "model" as const },
  ]) {
    ctx.current.connection = { ...service, ...diff };
    expect(authorize(ctx, network)).toBe("deny");
  }
  ctx.scope.connection = ctx.current.connection = { ...service, id: "other" };
  expect(authorize(ctx, network)).toBe("deny");
});

test("localOnly разрешает только loopback, offline сохраняет внутреннее именованное подключение", () => {
  const local = resolveEnvironment({ env, localOnly: true });
  const offline = resolveEnvironment({ env, offline: true });
  expect(local.allows(service)).toBe(false);
  expect(offline.allows(service)).toBe(true);
  expect(offline.allows({ ...service, network: "public" })).toBe(false);
  expect(offline.telegram).toBe(false);
  for (const url of ["http://127.0.0.1:8000", "http://[::1]:8000", "http://localhost:8000"]) {
    expect(local.allows({ ...service, purpose: "model", network: "local", url })).toBe(true);
  }
  for (const url of [
    "https://127.0.0.1.test",
    "http://10.0.0.1",
    "http://user@localhost",
    "file:///tmp/a",
  ]) {
    expect(local.allows({ ...service, purpose: "model", network: "local", url })).toBe(false);
  }
});

test("решение переживает открытие БД, откат шага и выдаётся один раз даже двум клиентам", () => {
  const ctx = access();
  const lookup = () => ({ ctx, effect: write });
  const file = env.LUNA_DB;
  const db = new Database(file);
  const pending = new AutomationReviews(db, lookup, () => 1).issue(ctx, write, actor, 10);
  db.close();
  using reopened = new Database(file);
  const reviews = new AutomationReviews(reopened, lookup, () => 2);
  expect(() => reviews.approve(pending, { ...actor, ownerId: "other" })).toThrow();
  expect(() => reviews.approve(pending, { ...actor, source: "tui" })).toThrow();
  expect(() => reviews.approve({ ...pending, revision: 0 }, actor)).toThrow();
  const once = reviews.approve(pending, actor);
  expect(once.expiresAt).toBe(10);
  using other = new Database(file);
  const client = new AutomationReviews(other, lookup, () => 3);
  expect(() => client.approve(pending, actor)).toThrow();
  expect(client.consume(once, ctx, { ...write, digest: "new" })).toBe("deny");
  expect(client.consume(once, ctx, { ...write, operationId: "other" })).toBe("deny");
  expect(client.consume(once, ctx, { ...write, nodeId: "other" })).toBe("deny");
  expect(client.consume(once, ctx, tool)).toBe("deny");
  expect(() =>
    reopened.transaction(() => {
      expect(reviews.consume(once, ctx, write)).toBe("allow");
      throw new Error("rollback");
    })(),
  ).toThrow("rollback");
  expect(client.consume(once, ctx, write)).toBe("allow");
  expect(reviews.consume(once, ctx, write)).toBe("deny");
});

test("при решении проверяются доступ, точная операция, срок, отказ и исчезнувший вход", () => {
  const ctx = access();
  let now = 1;
  let effect: EffectRequest | null = write;
  using db = new Database(":memory:");
  const reviews = new AutomationReviews(
    db,
    () => effect && { ctx, effect },
    () => now,
  );
  const ticket = reviews.issue(ctx, write, actor, 10);
  ctx.current.revision++;
  expect(() => reviews.approve(ticket, actor)).toThrow();
  ctx.current.revision--;
  effect = { ...write, digest: "other" };
  expect(() => reviews.approve(ticket, actor)).toThrow();
  effect = null;
  expect(() => reviews.approve(ticket, actor)).toThrow();
  effect = write;
  reviews.reject(ticket, actor);
  expect(() => reviews.approve(ticket, actor)).toThrow();
  effect = { ...write, operationId: "retry" };
  const later = reviews.issue(ctx, effect, actor, 10);
  const once = reviews.approve(later, actor);
  const expired = reviews.issue(ctx, { ...write, operationId: "call5" }, actor, 10);
  effect = { ...write, operationId: "call5" };
  now = 10;
  expect(() => reviews.approve(expired, actor)).toThrow();
  effect = { ...write, operationId: "retry" };
  expect(reviews.consume(once, ctx, effect)).toBe("deny");
});

test("кнопка в Telegram привязана к теме и версии прав, ограниченный канал не подтверждает", () => {
  const ctx = remote();
  const effect = { ...tool, review: "protected" as const };
  const phone: Actor = { ...actor, source: "telegram", channel };
  using db = new Database(":memory:");
  const reviews = new AutomationReviews(
    db,
    () => ({ ctx, effect }),
    () => 1,
  );
  const ticket = reviews.issue(ctx, effect, phone, 10);
  expect(() => reviews.issue(ctx, effect, phone, 10)).toThrow();
  for (const diff of [
    { threadId: 8 },
    { historyVersion: "new" },
    { control: "limited" as const },
    { version: "new" },
  ]) {
    expect(() => reviews.approve(ticket, { ...phone, channel: { ...channel, ...diff } })).toThrow();
  }
  const once = reviews.approve(ticket, phone);
  ctx.current.channel = { ...channel, control: "ask" };
  expect(reviews.consume(once, ctx, effect)).toBe("deny");
  ctx.current.channel = { ...channel, threadId: 8 };
  expect(reviews.consume(once, ctx, effect)).toBe("deny");
  ctx.current.channel = channel;
  expect(reviews.consume(once, ctx, effect)).toBe("allow");
});

test("отзыв аннулирует ожидания и решения, закрывает выдачу и отменяет доставку", () => {
  const ctx = access();
  using db = new Database(":memory:");
  const next = { ...write, operationId: "other" };
  const byId = new Map<string, EffectRequest>();
  const reviews = new AutomationReviews(
    db,
    (id) => ({ ctx, effect: byId.get(id) ?? write }),
    () => 1,
  );
  const once = reviews.approve(reviews.issue(ctx, write, actor, 10), actor);
  const pending = reviews.issue(ctx, next, actor, 10);
  byId.set(pending.reviewId, next);
  const samples = new Set(["g1", "g2"]);
  const deliveries = new Set(["g1", "g2"]);
  const active = new Set(["g1", "g2"]);
  reviews.revoke("g1", {
    hideSamples: (id) => samples.delete(id),
    cancelDeliveries: (id) => deliveries.delete(id),
    cancelActive: (id) => active.delete(id),
  });
  for (const set of [samples, deliveries, active]) expect([...set]).toEqual(["g2"]);
  expect(reviews.consume(once, ctx, write)).toBe("deny");
  expect(() => reviews.approve(pending, actor)).toThrow();
});

test("откат внешней транзакции сохраняет билет и не отменяет активное действие", async () => {
  using db = new Database(":memory:");
  const ctx = access();
  const reviews = new AutomationReviews(
    db,
    () => ({ ctx, effect: write }),
    () => 1,
  );
  const ticket = reviews.issue(ctx, write, actor, 10);
  const cancelled: string[] = [];
  const rollback = db.transaction(() => {
    reviews.revoke(ctx.grant.id, {
      hideSamples: () => {},
      cancelDeliveries: () => {},
      cancelActive: (id) => cancelled.push(id),
    });
    throw new Error("rollback");
  });
  expect(() => rollback.immediate()).toThrow("rollback");
  await Promise.resolve();
  expect(cancelled).toEqual([]);
  expect(reviews.approve(ticket, actor).grantId).toBe(ctx.grant.id);
});

test("отмена активного действия привязана к фиксации конкретного отзыва", async () => {
  using db = new Database(":memory:");
  const ctx = access();
  const reviews = new AutomationReviews(
    db,
    () => ({ ctx, effect: write }),
    () => 1,
  );
  const ticket = reviews.issue(ctx, write, actor, 10);
  const cancelled: string[] = [];
  const revoke = (label: string) =>
    reviews.revoke(ctx.grant.id, {
      hideSamples: () => expect(db.inTransaction).toBeTrue(),
      cancelDeliveries: () => expect(db.inTransaction).toBeTrue(),
      cancelActive: (id) => cancelled.push(`${label}:${id}:${db.inTransaction}`),
    });
  db.transaction(() => {
    const retry = db.transaction(() => {
      revoke("rollback");
      throw new Error("retry");
    });
    expect(() => retry.immediate()).toThrow("retry");
    revoke("commit");
    expect(cancelled).toEqual([]);
    expect(() => reviews.approve(ticket, actor)).toThrow();
  }).immediate();
  await Promise.resolve();
  expect(cancelled).toEqual(["commit:g1:false"]);
  expect(() => reviews.approve(ticket, actor)).toThrow();
});

test("активное действие без билета отменяется после явного COMMIT, даже через такт", async () => {
  using db = new Database(":memory:");
  const reviews = new AutomationReviews(db, () => null);
  const cancelled: string[] = [];
  const done = Promise.withResolvers<void>();
  db.run("BEGIN IMMEDIATE");
  reviews.revoke("active", {
    hideSamples: () => {},
    cancelDeliveries: () => {},
    cancelActive: (id) => {
      cancelled.push(id);
      done.resolve();
    },
  });
  await Promise.resolve();
  expect(cancelled).toEqual([]);
  db.run("COMMIT");
  await done.promise;
  expect(cancelled).toEqual(["active"]);
});

test("удаление сессии очищает ожидающий билет ещё до публикации гранта", () => {
  const log = new EventLog(":memory:");
  try {
    const ctx = access();
    const effect = { ...write, review: "publish" as const };
    const db = log.automationStore((db) => db);
    const reviews = new AutomationReviews(
      db,
      () => ({ ctx, effect }),
      () => 1,
    );
    log.create(toAbsPath(tmp), { id: actor.sessionId });
    const ticket = reviews.issue(ctx, effect, actor, 10);
    expect(log.delete(actor.sessionId)).toBeTrue();
    expect(
      db.query("SELECT 1 FROM automation_reviews WHERE review_id=?").get(ticket.reviewId),
    ).toBeNull();
    expect(() => reviews.approve(ticket, actor)).toThrow();
  } finally {
    log.close();
  }
});

test("до старта каналов и анализа localOnly блокирует даже сохранённый сервер без вызова транспорта", async () => {
  env.LUNA_PLUGIN_MODE = "local";
  mkdirSync(dirname(configPath(env)), { recursive: true });
  writeFileSync(configPath(env), '[provider.custom.office]\nbase_url="https://office.test/v1"\n');
  const calls: string[] = [];
  const transport = async (url: string) => {
    calls.push(url);
    return Response.json({ data: [] });
  };
  const app = createApp({
    env,
    trustCheck: null,
    token: "t",
    build: async () => {
      calls.push("agent");
      throw new Error("unexpected");
    },
    weekly: async () => {
      calls.push("weekly");
    },
    providerFetch: transport,
    channels: { fetch: transport },
  });
  try {
    const headers = { authorization: "Bearer t", "content-type": "application/json" };
    for (const url of ["/providers/check", "/providers/models"]) {
      const response = await app.request(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ provider: "office" }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject(
        url.endsWith("models") ? { models: null } : { ok: false },
      );
    }
    expect(await (await app.request("/channels", { headers })).json()).toMatchObject({
      state: "closed",
    });
    expect(calls).toEqual([]);
    expect(app.state.environment.localOnly).toBe(true);
  } finally {
    await shutdown(app);
  }
});

test("serve публикует отпечатки действующей изоляции и профиля до передачи работы", async () => {
  env.LUNA_PLUGIN_MODE = "local";
  const start = spyOn(Gateway.prototype, "start").mockImplementation(() => {});
  try {
    const result = await runServe([], {
      env,
      err: () => {},
      listen: () => ({ port: 5011, stop: async () => {} }),
      wait: async () => {},
    });
    expect(result).toBe(0);
    expect(start).not.toHaveBeenCalled();
    const expected = resolveEnvironment({ env });
    expect(readTokenFile(env)).toMatchObject({
      profileFingerprint: expected.profileFingerprint,
      policyFingerprint: expected.policyFingerprint,
    });
  } finally {
    start.mockRestore();
  }
});

function identity(): TokenFile {
  const resolved = resolveEnvironment({ env });
  return {
    pid: 4444,
    port: 4321,
    token: "fixture",
    fingerprint: 7,
    dbPath: dbPath(env),
    stateDir: userStateDir(env),
    policyFingerprint: resolved.policyFingerprint,
    profileFingerprint: resolved.profileFingerprint,
  };
}

for (const managed of [false, true]) {
  test(`ensureRunning сверяет профиль, код и политику, старый формат даёт конфликт (служба ${managed})`, async () => {
    const events: string[] = [];
    const connect = () =>
      ensureRunning({
        env,
        isAlive: () => true,
        isOurs: () => true,
        fingerprint: () => 7,
        kill: () => {
          events.push("kill");
          throw new Error("kill");
        },
        spawn: () => {
          events.push("spawn");
          throw new Error("spawn");
        },
        busyCheck: async () => {
          events.push("busy");
          return { busy: false, version: VERSION };
        },
      });
    const original = identity();
    if (managed) {
      const platform = process.platform as Platform;
      writeService(env, {
        mode: "enabled",
        platform,
        executable: process.execPath,
        edition: piEdition(),
        version: VERSION,
        fingerprint: 7,
        env: serviceEnvironment(env, platform, process.execPath),
      });
    }
    writeTokenFile(original, env);
    expect((await connect()).port).toBe(4321);
    for (const change of [
      { policyFingerprint: "old" },
      { profileFingerprint: "old" },
      { fingerprint: 8 },
      { dbPath: join(tmp, "other.db") },
      { stateDir: tmp },
    ]) {
      writeTokenFile({ ...original, ...change }, env);
      await expect(connect()).rejects.toMatchObject({ status: 409 });
    }
    const old = { ...original };
    delete old.policyFingerprint;
    writeTokenFile(old, env);
    await expect(connect()).rejects.toMatchObject({ status: 409 });
    writeTokenFile(original, env);
    writeFileSync(configPath(env), "[network]\noffline=true\n");
    await expect(connect()).rejects.toMatchObject({ status: 409 });
    expect(events).toEqual([]);
  });
}

test("один путь к политике не скрывает смену разрешённых подключений", async () => {
  const path = join(tmp, "policy.json");
  env.LUNA_PLUGIN_POLICY_FILE = path;
  writeFileSync(path, JSON.stringify({ mode: "intranet", targets: { result: [service.url] } }));
  const first = resolveEnvironment({ env });
  expect(first.allows(service)).toBe(true);
  expect(first.allows({ ...service, url: "https://other.test" })).toBe(false);
  expect(first.telegram).toBe(false);
  writeTokenFile(identity(), env);
  writeFileSync(path, JSON.stringify({ mode: "intranet", targets: { result: [] } }));
  expect(resolveEnvironment({ env }).allows(service)).toBe(false);
  await expect(
    ensureRunning({ env, isOurs: () => true, isAlive: () => true, fingerprint: () => 7 }),
  ).rejects.toMatchObject({ status: 409 });
});

test("политика установки localOnly сильнее сохранённых настроек модели и адаптера доставки", async () => {
  const calls: string[] = [];
  const app = createApp({
    env,
    environment: resolveEnvironment({ env, localOnly: true }),
    trustCheck: null,
    token: "t",
    build: async () => {
      throw new Error("unexpected");
    },
    providerFetch: async (url) => {
      calls.push(url);
      return Response.json({ data: [] });
    },
  });
  try {
    const headers = { authorization: "Bearer t", "content-type": "application/json" };
    for (const url of ["/providers/check", "/providers/models"]) {
      await app.request(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ base_url: service.url }),
      });
    }
    const root = canonicalPath(tmp);
    const info = app.state.log.info(seed(app.state.log, root, "Телефон"));
    if (!info) throw new Error();
    const adapter: PlannerDelivery = {
      resolve: () => {
        calls.push("adapter");
        return null;
      },
      send: async () => "failed",
    };
    expect(resolveBinding(app.state, adapter, info)).toBeNull();
    expect(calls).toEqual([]);
    const response = await app.request("/providers/check", {
      method: "POST",
      headers,
      body: JSON.stringify({ base_url: "http://127.0.0.1:12345/v1" }),
    });
    expect(response.status).toBe(200);
    expect(calls).toEqual(["http://127.0.0.1:12345/v1/models"]);
  } finally {
    await shutdown(app);
  }
});

test("для общего чата канал сохраняет обе версии, контроль, источник и тему", async () => {
  const app = makeApp(env);
  try {
    const root = canonicalPath(tmp);
    const info = app.state.log.info(seed(app.state.log, root, "Чат"));
    if (!info) throw new Error();
    const scope = {
      binding: "chat",
      version: "history-1",
      project: root,
      shared: true,
      access: "edit" as const,
    };
    const ctx: ChannelPlannerContext = {
      state: app.state,
      binding: "chat",
      sessionId: info.id,
      threadId: 7,
      scope,
      control: "session",
      allowed: () => true,
      scopeFor: () => scope,
      routes: {
        control: () => "session",
        grants: () => [
          { version: "project-1", chatVersion: "history-1", path: root, access: "edit" },
        ],
      },
    };
    const adapter: PlannerDelivery = {
      resolve: (_id, _path, shared) => ({
        id: "chat",
        version: shared ? "history-1" : "project-1",
      }),
      historyVersion: () => "history-1",
      send: async () => "failed",
    };
    const result = channelGrant(ctx, adapter, info);
    expect(result).toMatchObject({
      origin: "telegram",
      channel: { ...channel, projectKey: expect.any(String) },
    });
    expect(channelGrant({ ...ctx, threadId: 8 }, adapter, info)?.key).not.toEqual(result?.key);
  } finally {
    await shutdown(app);
  }
});

test("после чтения снимка отзыв политики до вызова не даёт обратиться к сети", () => {
  const path = join(tmp, "policy.json");
  env.LUNA_PLUGIN_POLICY_FILE = path;
  writeFileSync(path, JSON.stringify({ mode: "online" }));
  const ctx = access("full");
  ctx.scope.connection = ctx.current.connection = service;
  expect(authorize(ctx, network)).toBe("allow");
  writeFileSync(path, JSON.stringify({ mode: "local" }));
  expect(authorize(ctx, network)).toBe("deny");
  expect(ctx.environment.telegram).toBe(false);
});

test("несовместимый формат подтверждения не позволяет подтвердить или создать новое", () => {
  using db = new Database(":memory:");
  const ctx = access();
  const lookup = () => ({ ctx, effect: write });
  const reviews = new AutomationReviews(db, lookup, () => 1);
  const ticket = reviews.issue(ctx, write, actor, 10);
  db.run("UPDATE automation_reviews SET schema_version=2");
  expect(() => reviews.approve(ticket, actor)).toThrow();
  expect(() => new AutomationReviews(db, lookup, () => 1)).toThrow(/формат/);
});

test("запрет нельзя обойти через подтверждение и устаревший снимок", () => {
  using db = new Database(":memory:");
  const ctx = access();
  const blocked: AccessContext = { ...ctx, policy: () => ({ ...ctx.policy(write), node: "deny" }) };
  let fresh = ctx;
  const reviews = new AutomationReviews(
    db,
    () => ({ ctx: fresh, effect: write }),
    () => 1,
  );
  expect(() => reviews.issue(blocked, write, actor, 10)).toThrow();
  const ticket = reviews.issue(ctx, write, actor, 10);
  fresh = blocked;
  expect(() => reviews.approve(ticket, actor)).toThrow();
  fresh = ctx;
  const once = reviews.approve(ticket, actor);
  fresh = blocked;
  expect(reviews.consume(once, ctx, write)).toBe("deny");
});

test("offline не меняет доверенный тип установки даже при правилах администратора", () => {
  const path = join(tmp, "policy.json");
  env.LUNA_PLUGIN_POLICY_FILE = path;
  writeFileSync(path, JSON.stringify({ mode: "intranet", targets: { result: [service.url] } }));
  const offline = resolveEnvironment({ env, offline: true });
  expect(offline.localOnly).toBe(false);
  expect(offline.allows(service)).toBe(false);
});

test("билет публикации не разрешает расширить права утверждаемой версии", () => {
  const ctx = access("full");
  const effect: EffectRequest = { ...read, review: "publish" };
  using db = new Database(":memory:");
  const reviews = new AutomationReviews(
    db,
    () => ({ ctx, effect }),
    () => 1,
  );
  const ticket = reviews.issue(ctx, effect, actor, 10);
  ctx.grant.permissions = [...ctx.grant.permissions, { kind: "tool", resource: "new" }];
  expect(() => reviews.approve(ticket, actor)).toThrow();
});

test("ограничение канала ask сохраняется при явном разрешении в локальном чате", () => {
  const ctx = remote();
  ctx.current.channel = { ...channel, control: "ask" };
  const policy = () => ({ ...ctx.policy(write), explicit: true });
  expect(authorize({ ...ctx, policy }, write)).toBe("ask");
});

test("готовность нового процесса проверяется даже при совпадении выданного токена", async () => {
  const opts = {
    env,
    isAlive: () => false,
    fingerprint: () => 7,
    spawn: (token: string) => writeTokenFile({ ...identity(), token }, env),
  };
  expect((await ensureRunning(opts)).port).toBe(4321);
  await expect(
    ensureRunning({
      ...opts,
      spawn: (token: string) => {
        const invalid = { ...identity(), token };
        delete invalid.profileFingerprint;
        writeTokenFile(invalid, env);
      },
    }),
  ).rejects.toMatchObject({ status: 409 });
});

test("сложная схема без внешних действий требует отдельной публикации даже в full", () => {
  const ctx = access("full");
  ctx.grant.permissions = [];
  const effect: EffectRequest = {
    operationId: "publish:d1/2",
    nodeId: "start",
    digest: "draft-v2",
    review: "publish",
  };
  expect(authorize(ctx, effect)).toBe("ask");
  using db = new Database(":memory:");
  const reviews = new AutomationReviews(
    db,
    () => ({ ctx, effect }),
    () => 1,
  );
  const once = reviews.approve(reviews.issue(ctx, effect, actor, 10), actor);
  expect(reviews.consume(once, ctx, effect)).toBe("allow");
  expect(authorize(ctx, write)).toBe("deny");
});
