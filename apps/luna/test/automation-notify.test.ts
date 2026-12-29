import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { AutomationEffects, Session, toAbsPath } from "@luna/core";
import {
  type AutomationConfig,
  AutomationPermission,
  type AutomationRecipientRef,
  AutomationVersion,
  userMessage,
} from "@luna/protocol";
import type { ChannelRoutes } from "../src/channels/routes.ts";
import type { Telegram } from "../src/channels/telegram.ts";
import { configPath } from "../src/config/config.ts";
import { shutdown } from "../src/server/app.ts";
import { includesPermission } from "../src/server/automation/access.ts";
import type { PlannerBinding, PlannerDelivery } from "../src/server/planner-delivery.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

function graph(config: AutomationConfig = {}, inputs = {}) {
  return AutomationVersion.parse({
    schemaVersion: 1,
    settings: {},
    dependencies: [],
    permissions: [],
    graph: {
      nodes: [
        { nodeId: "start", type: "manual", version: 1, config: {}, inputs: {} },
        {
          nodeId: "send",
          type: "notify",
          version: 1,
          config: { target: "telegram", text: "Готово", ...config },
          inputs,
        },
      ],
      edges: [{ from: { nodeId: "start" }, to: { nodeId: "send" } }],
    },
  });
}

function fixture(mode = "online") {
  const { tmp, env } = makeEnv("notify-");
  const app = makeApp({ ...env, LUNA_AUTOMATIONS_V1: "1", LUNA_PLUGIN_MODE: mode });
  const { log, channels, automations: api } = app.state;
  if (!api) throw Error("disabled");
  const chat = Session.create(log, toAbsPath(tmp)).id;
  const sent: Parameters<PlannerDelivery["send"]>[0][] = [];
  const channel = {
    address: { id: "private-binding", version: "private-version" } as PlannerBinding | null,
    history: undefined as string | undefined,
    resolves: 0,
    send: (async () => "sent") as PlannerDelivery["send"],
  };
  channels.delivery.resolve = () => {
    channel.resolves++;
    return channel.address;
  };
  channels.delivery.historyVersion = () => channel.history;
  const gatewaySend = channels.delivery.send;
  channels.delivery.send = async (target) => {
    sent.push(target);
    return channel.send(target);
  };
  const draft = (content = graph(), sid = chat) => {
    const d = api.save(sid, {
      requestId: "create",
      baseVersion: 0,
      expectedRevision: 0,
      expectedDraftRevision: 0,
      title: "Проверка",
      content,
    });
    const { automationId } = d;
    const review = {
      automationId,
      baseVersion: 0,
      expectedRevision: d.definitionRevision,
      expectedDraftRevision: d.revision,
    };
    return {
      validate: () => api.validate(sid, d.draftId, review),
      publish: () => {
        const r = api.validate(sid, d.draftId, review).telegram?.revision;
        return api.publish(sid, d.draftId, {
          ...review,
          requestId: "publish",
          confirmed: true,
          ...(r ? { telegramRevision: r } : {}),
        });
      },
      run: (text?: string) =>
        api.action(sid, automationId, {
          requestId: "run",
          action: "run",
          expectedRevision: 2,
          ...(text !== undefined && { items: [{ id: "first", fields: { text } }] }),
        }),
      grant: () => log.automations().grant(sid, automationId, 1),
      status: () => api.execution.history(sid, automationId)[0]?.status,
    };
  };
  return {
    app,
    env: app.state.env,
    chat,
    log,
    channel,
    api,
    sent,
    gatewaySend,
    draft,
    offline() {
      mkdirSync(dirname(configPath(env)), { recursive: true });
      writeFileSync(configPath(env), "[network]\noffline = true\n");
    },
    notices: () =>
      log.automationStore((db) =>
        db.query("SELECT payload FROM events WHERE type='luna_notice'").all(),
      ),
    receipts: () => log.automationStore((db) => db.query("SELECT * FROM automation_effects").all()),
    async [Symbol.asyncDispose]() {
      if (!log.closed.aborted) await shutdown(app);
      cleanup(tmp);
    },
  };
}
async function drain() {
  for (let i = 0; i < 8; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

test("Telegram uses the source chat without history permission, once, without Luna notice", async () => {
  await using f = fixture();
  const d = f.draft();
  expect(f.api.validation(graph(), f.api.require(f.chat)).issues).toEqual([]);
  expect(d.validate().valid).toBeTrue();
  d.publish();
  expect(f.sent).toHaveLength(0);
  const grant = d.grant();
  if (!grant) throw Error();
  const local = { kind: "notify", recipient: { kind: "recipient", ref: "chat" } } as const;
  const external = grant.permissions[0];
  if (external?.kind !== "notify") throw Error();
  expect(external).toMatchObject({
    ...local,
    target: "telegram",
    bindingRevision: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(JSON.stringify(grant)).not.toContain("private-");
  expect(includesPermission(grant, local)).toBeFalse();
  expect(includesPermission({ ...grant, permissions: [local] }, external)).toBeFalse();
  expect(includesPermission(grant, { ...external, bindingRevision: "a".repeat(64) })).toBeFalse();
  expect(AutomationPermission.safeParse({ ...local, target: "telegram" }).success).toBeFalse();
  d.run();
  d.run();
  await drain();
  expect(d.status()).toBe("ok");
  expect(f.sent).toMatchObject([{ sessionId: f.chat, text: "Готово", binding: f.channel.address }]);
  expect(f.notices()).toEqual([]);
  expect(f.receipts()).toMatchObject([{ state: "confirmed" }]);
  expect(JSON.stringify(f.receipts())).not.toMatch(/Готово|private-/);
});

test("closed installation never invokes adapter", async () => {
  await using f = fixture("local");
  const d = f.draft();
  expect(d.validate().valid).toBeFalse();
  expect(d.publish).toThrow();
  expect(f.channel.resolves).toBe(0);
  expect(f.sent).toEqual([]);
});

test("missing binding, raw address, unsafe text and dynamic destination fail closed", async () => {
  await using f = fixture();
  for (const content of [
    graph({ target: "both" }),
    graph({ threadId: 5 }),
    graph({ text: "password=fake" }),
    graph({ recipient: { kind: "recipient", ref: "fake" } }),
    graph({}, { target: { kind: "literal", value: "chat" } }),
  ]) {
    expect(f.api.validation(content, f.api.require(f.chat)).valid).toBeFalse();
  }
  expect(() => graph({ chat_id: "123" })).toThrow();
  const d = f.draft();
  f.channel.address = null;
  expect(d.validate().valid).toBeFalse();
  expect(d.publish).toThrow();
  expect(f.sent).toHaveLength(0);
});

test.each(["id", "version", "history", "revoked", "offline", "local grant"])(
  "run refuses changed %s",
  async (change) => {
    await using f = fixture();
    f.channel.history = "first";
    const d = f.draft();
    d.publish();
    if (change === "id") f.channel.address = { id: "other", version: "private-version" };
    if (change === "version") f.channel.address = { id: "private-binding", version: "next" };
    if (change === "history") f.channel.history = undefined;
    if (change === "revoked") f.channel.address = null;
    if (change === "offline") f.offline();
    if (change === "local grant")
      f.log.automationStore((db) =>
        db.run("UPDATE automation_grants SET content=?", [
          JSON.stringify({
            ...d.grant(),
            permissions: [{ kind: "notify", recipient: { kind: "recipient", ref: "chat" } }],
          }),
        ]),
      );
    expect(d.run).toThrow();
    await drain();
    expect(f.sent).toEqual([]);
    expect(f.notices()).toEqual([]);
  },
);

test.each(["unknown", "throw", "failed", "revoked"] as const)(
  "no automatic replay after %s",
  async (outcome) => {
    await using f = fixture();
    f.channel.send = async () => {
      if (outcome === "throw") throw Error("secret-from-adapter");
      return outcome;
    };
    const d = f.draft(graph({ onError: "retry" }));
    d.publish();
    d.run();
    await drain();
    f.api.execution.runner.recover(Date.now() + 60000);
    d.run();
    await drain();
    const unknown = outcome === "unknown" || outcome === "throw";
    expect(d.status()).toBe(unknown ? "uncertain" : "failed");
    expect(f.receipts()).toMatchObject([{ state: unknown ? "unknown" : "rejected" }]);
    expect(JSON.stringify(f.receipts())).not.toContain("secret-from-adapter");
    expect(f.sent).toHaveLength(1);
    expect(f.notices()).toEqual([]);
  },
);

test("editor resolves only a server-provided chat reference from its own project", async () => {
  await using f = fixture();
  f.log.append(f.chat, "user", { message: userMessage("Тест") });
  const headers = { Authorization: "Bearer t", "Content-Type": "application/json" };
  const response = await f.app.request("/automation-scopes", {
    method: "POST",
    headers,
    body: JSON.stringify({ kind: "project", workdir: f.api.require(f.chat).workdir }),
  });
  const { sessionId } = (await response.json()) as { sessionId: string };
  const list = await f.app.request(`/sessions/${sessionId}/automations/recipients`, { headers });
  const { items } = (await list.json()) as { items: { recipient: AutomationRecipientRef }[] };
  const recipient = items[0]?.recipient;
  if (!recipient) throw Error();
  const info = f.api.require(sessionId);
  expect(f.api.validation(graph(), info, "stored").valid).toBeFalse();
  expect(
    f.api.validation(graph({ recipient: { kind: "recipient", ref: "unknown" } }), info).valid,
  ).toBeFalse();
  const d = f.draft(graph({ recipient }), sessionId);
  d.publish();
  d.run();
  await drain();
  expect(f.sent).toMatchObject([{ sessionId: f.chat, text: "Готово" }]);
  expect(f.notices()).toEqual([]);
});

test("queued delivery checks binding and grant again before submitting", async () => {
  await using f = fixture();
  let before = false,
    after = true;
  f.channel.send = async (target) => {
    before = target.canSend?.() === true;
    f.channel.address = { id: "new", version: 2 };
    after = target.canSend?.() !== false;
    return "revoked";
  };
  const d = f.draft();
  d.publish();
  d.run();
  await drain();
  expect([before, after]).toEqual([true, false]);
  expect(f.notices()).toEqual([]);
  expect(d.status()).toBe("uncertain");
});

test("grant revoked between enqueue and claim prevents any external call", async () => {
  await using f = fixture();
  const d = f.draft();
  d.publish();
  d.run();
  f.log.automationStore((db) => db.run("DELETE FROM automation_grants"));
  await drain();
  expect(f.sent).toEqual([]);
  expect(f.notices()).toEqual([]);
});

test("same chat can have distinct local and Telegram grants", async () => {
  await using f = fixture();
  const content = graph();
  content.graph.nodes.push({
    nodeId: "local",
    type: "notify",
    version: 1,
    config: { text: "Локально" },
    inputs: {},
  });
  content.graph.edges.push({
    from: { nodeId: "send", port: "out" },
    to: { nodeId: "local", port: "in" },
  });
  const d = f.draft(content);
  d.publish();
  expect(d.grant()?.permissions).toHaveLength(2);
  d.run();
  await drain();
  expect(d.status()).toBe("ok");
  expect(f.sent).toHaveLength(1);
  expect(f.notices()).toHaveLength(1);
  expect(JSON.stringify(f.notices())).toContain("Локально");
});

test("gateway checks revocation after queueing and before the network", async () => {
  await using f = fixture();
  const { bot, routes } = f.app.state.channels as unknown as {
    bot: Telegram;
    routes: ChannelRoutes;
  };
  bot.activeBinding = () => "private-binding";
  routes.destination = () => ({ id: "private-binding", version: "private-version" });
  const checks: boolean[] = [];
  bot.send = async (_id, _key, _text, _buttons, check) => {
    checks.push(check?.() === true);
    await Promise.resolve();
    f.offline();
    checks.push(check?.() === true);
    return "failed";
  };
  f.channel.send = f.gatewaySend;
  const d = f.draft();
  d.publish();
  d.run();
  await drain();
  expect(checks).toEqual([true, false]);
  expect(f.notices()).toEqual([]);
});

test.each(
  ["password=fake", "/Users/demo/private.txt", "x".repeat(3401)].map(
    (text, i) => [i, text] as const,
  ),
)("rejects unsafe dynamic text %i", async (_i, text) => {
  await using f = fixture();
  const d = f.draft(graph({}, { text: { kind: "field", nodeId: "start", field: "text" } }));
  d.publish();
  d.run(text);
  await drain();
  expect(d.status()).toBe("failed");
  expect(f.sent).toEqual([]);
  expect(f.receipts()).toEqual([]);
  expect(f.notices()).toEqual([]);
});

test.each(["chat", "telegram"])(
  "notify exposes send.text to the next step for %s",
  async (target) => {
    await using f = fixture();
    const content = graph({ target }, { text: { kind: "literal", value: "Общий результат" } });
    content.graph.nodes.push({
      nodeId: "next",
      type: "notify",
      version: 1,
      config: { target: "chat" },
      inputs: { text: { kind: "field", nodeId: "send", field: "text" } },
    });
    content.graph.edges.push({
      from: { nodeId: "send", port: "out" },
      to: { nodeId: "next", port: "in" },
    });
    const d = f.draft(content);
    d.publish();
    d.run();
    await drain();
    expect(d.status()).toBe("ok");
    expect(f.sent).toHaveLength(target === "telegram" ? 1 : 0);
    expect(f.notices()).toHaveLength(target === "chat" ? 2 : 1);
    expect(JSON.stringify(f.notices())).toContain("Общий результат");
  },
);

test.each(["verified", "abandon"])(
  "expired delivery allows %s once, preserves live receipts",
  async (decision) => {
    await using f = fixture();
    let release = () => {};
    const pending = new Promise<void>((done) => {
      release = done;
    });
    f.channel.send = async () => {
      await pending;
      return "sent";
    };
    const d = f.draft();
    d.publish();
    d.run();
    try {
      await drain();
      const row = f.log.automationStore((db) =>
        db
          .query<
            {
              runId: string;
              stepId: string;
              attempt: number;
              effectKey: string;
              automationId: string;
            },
            []
          >(`SELECT s.runId,s.stepId,s.attempt,s.effectKey,r.automationId
      FROM automation_steps s JOIN automation_runs r USING(runId)
      WHERE s.status='running' AND s.effectKey IS NOT NULL`)
          .get(),
      );
      if (!row) throw Error("missing running send");
      f.log.automationStore((db) =>
        db.run(
          `INSERT INTO automation_effects(key,attempt,sessionId,digest,state,submittedAt)
      VALUES('other',1,?,'other','submitted',0)`,
          [f.chat],
        ),
      );
      const { runner } = f.api.execution;
      expect(runner.recover(Date.now() + 60000)).toEqual({ requeued: 0, uncertain: 1 });
      expect(d.status()).toBe("uncertain");
      expect(f.receipts()).toContainEqual(
        expect.objectContaining({ key: "other", state: "submitted" }),
      );
      expect(f.receipts()).toContainEqual(
        expect.objectContaining({ key: row.effectKey, state: "unknown" }),
      );
      const resolve = () =>
        f.app.request(
          `/sessions/${f.chat}/automations/${row.automationId}/runs/${row.runId}/control`,
          {
            method: "POST",
            headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "resolve",
              version: 1,
              stepId: row.stepId,
              attempt: row.attempt,
              decision,
            }),
          },
        );
      expect((await resolve()).status).toBe(200);
      expect((await resolve()).status).toBe(409);
    } finally {
      release();
      await drain();
    }
    expect(f.receipts()).toContainEqual(expect.objectContaining({ state: "unknown", decision }));
    expect(d.status()).toBe(decision === "verified" ? "ok" : "skipped");
    expect(f.sent).toHaveLength(1);
    expect(f.notices()).toEqual([]);
  },
);

test("startup reconciles previously stranded submitted receipts", async () => {
  await using f = fixture();
  f.channel.send = async () => "unknown";
  const d = f.draft();
  d.publish();
  d.run();
  await drain();
  expect(d.status()).toBe("uncertain");
  f.log.automationStore((db) => {
    db.run("UPDATE automation_effects SET state='submitted',finishedAt=NULL");
    const effects = new AutomationEffects(db);
    effects.trackUncertainSteps();
    effects.trackUncertainSteps();
  });
  expect(f.receipts()).toMatchObject([{ state: "unknown", finishedAt: expect.any(Number) }]);
  expect(f.sent).toHaveLength(1);
});

for (const restart of [false, true]) {
  test.each(["missing", "confirmed", "rejected"] as const)(
    `legacy Telegram %s receipt after ${restart ? "restart" : "lease expiry"}`,
    async (state) => {
      await using f = fixture();
      const content = graph({}, { text: { kind: "literal", value: "Сохранено" } });
      content.graph.nodes.push({
        nodeId: "next",
        type: "notify",
        version: 1,
        config: { target: "chat" },
        inputs: { text: { kind: "field", nodeId: "send", field: "text" } },
      });
      content.graph.edges.push({
        from: { nodeId: "send", port: "out" },
        to: { nodeId: "next", port: "in" },
      });
      // Simulate the exact legacy rows in the two gaps, without contacting Telegram.
      f.channel.send = async () => "unknown";
      const d = f.draft(content);
      d.publish();
      d.run();
      await drain();
      const row = f.log.automationStore((db) => {
        const step = db
          .query<{ runId: string; stepId: string; attempt: number; automationId: string }, []>(
            `SELECT s.runId,s.stepId,s.attempt,r.automationId FROM automation_steps s
           JOIN automation_runs r USING(runId) WHERE s.status='uncertain'`,
          )
          .get();
        if (!step) throw Error("missing notify step");
        if (state === "missing") db.run("DELETE FROM automation_effects");
        else db.run("UPDATE automation_effects SET state=?", [state]);
        if (!restart) {
          db.run(
            "UPDATE automation_steps SET status='running',worker='old',expiresAt=1 WHERE stepId=?",
            [step.stepId],
          );
          db.run("UPDATE automation_runs SET status='running'");
        }
        return step;
      });
      if (restart) await shutdown(f.app);
      const app = restart ? makeApp(f.env) : f.app;
      try {
        if (restart) Object.assign(app.state.channels.delivery, f.app.state.channels.delivery);
        const execution = app.state.automations?.execution;
        if (!execution) throw Error();
        expect(execution.runner.recover(Date.now())).toEqual({
          requeued: 0,
          uncertain: !restart && state === "missing" ? 1 : 0,
        });
        expect(execution.runner.recover(Date.now())).toEqual({ requeued: 0, uncertain: 0 });
        execution.wakeReady();
        await drain();
        const step = execution.runs.step(row.runId, row.stepId);
        expect(step?.status).toBe(
          state === "confirmed" ? "succeeded" : state === "rejected" ? "failed" : "uncertain",
        );
        const receipt = app.state.log.automationStore((db) =>
          db.query("SELECT state,decision FROM automation_effects").all(),
        );
        expect(receipt).toEqual([
          { state: state === "missing" ? "unknown" : state, decision: null },
        ]);
        const resolve = () =>
          app.request(
            `/sessions/${f.chat}/automations/${row.automationId}/runs/${row.runId}/control`,
            {
              method: "POST",
              headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
              body: JSON.stringify({
                action: "resolve",
                version: 1,
                stepId: row.stepId,
                attempt: row.attempt,
                decision: restart ? "verified" : "abandon",
              }),
            },
          );
        expect((await resolve()).status).toBe(state === "missing" ? 200 : 409);
        expect((await resolve()).status).toBe(409);
        const notices = app.state.log.automationStore((db) =>
          db.query("SELECT payload FROM events WHERE type='luna_notice'").all(),
        );
        expect(notices).toHaveLength(state === "confirmed" ? 1 : 0);
        if (state === "confirmed") expect(JSON.stringify(notices)).toContain("Сохранено");
        expect(f.sent).toHaveLength(1);
      } finally {
        if (restart) await shutdown(app);
      }
    },
  );
}

test("receipt insert abort rolls back the Telegram effect marker before send", async () => {
  await using f = fixture();
  const d = f.draft();
  d.publish();
  f.log.automationStore((db) =>
    db.run(`CREATE TEMP TRIGGER fail_reserve
    BEFORE INSERT ON automation_effects BEGIN SELECT RAISE(ABORT,'reserve'); END`),
  );
  d.run();
  await drain();
  expect(f.sent).toEqual([]);
  expect(d.status()).toBe("failed");
  expect(f.receipts()).toEqual([]);
  expect(
    f.log.automationStore((db) =>
      db.query("SELECT stepId FROM automation_steps WHERE effectKey IS NOT NULL").all(),
    ),
  ).toEqual([]);
});

test.each(["sent", "failed"] as const)(
  "step abort rolls back %s receipt without repeating Telegram",
  async (outcome) => {
    await using f = fixture();
    const d = f.draft();
    d.publish();
    let beforeSend: unknown;
    f.channel.send = async () => {
      beforeSend = f.log.automationStore((db) => [
        db.inTransaction,
        db
          .query(`SELECT e.state FROM automation_steps s
      JOIN automation_effects e ON s.effectKey=e.key WHERE s.status='running'`)
          .get(),
      ]);
      return outcome;
    };
    f.log.automationStore((db) =>
      db.run(`CREATE TEMP TRIGGER fail_complete BEFORE UPDATE OF status ON automation_steps
    WHEN json_extract(OLD.body,'$.nodeId')='send' AND NEW.status IN ('succeeded','failed')
    BEGIN SELECT RAISE(ABORT,'commit'); END`),
    );
    d.run();
    await drain();
    expect(beforeSend).toEqual([false, { state: "submitted" }]);
    expect(d.status()).toBe("uncertain");
    expect(f.receipts()).toMatchObject([{ state: "unknown", decision: null }]);
    f.api.execution.runner.recover(Date.now() + 60000);
    d.run();
    await drain();
    expect(f.sent).toHaveLength(1);
  },
);

test.each(["matching", "other session", "other payload"] as const)(
  "resume reconciles only matching Telegram receipts (%s)",
  async (variant) => {
    await using f = fixture();
    f.channel.send = async () => "unknown";
    const d = f.draft();
    d.publish();
    d.run();
    await drain();
    const row = f.log.automationStore((db) =>
      db.query<{ runId: string }, []>("SELECT runId FROM automation_runs").get(),
    );
    if (!row) throw Error();
    const { runner } = f.api.execution;
    expect(runner.pause(row.runId)).toBeTrue();
    f.log.automationStore((db) => {
      db.run("UPDATE automation_effects SET state='confirmed'");
      if (variant === "other session") db.run("UPDATE automation_effects SET sessionId='other'");
      if (variant === "other payload") db.run("UPDATE automation_effects SET digest='other'");
    });
    expect(d.status()).toBe("paused");
    expect(runner.resume(row.runId)).toBeTrue();
    expect(d.status()).toBe(variant === "matching" ? "ok" : "uncertain");
    expect(f.receipts()).toMatchObject([{ state: "confirmed", decision: null }]);
    expect(f.sent).toHaveLength(1);
    expect(f.notices()).toEqual([]);
  },
);
