import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Agent,
  EventLog,
  FakeProvider,
  jsonTool,
  lookup,
  ok,
  Policy,
  Session,
  SlotGate,
  Workspace,
} from "@luna/core";
import { assistantMessage } from "@luna/protocol";
import { type AgentStep, createAutomationAI } from "../src/server/automation/agents.ts";
import { createBudget } from "../src/server/automation/budgets.ts";
import { resolveEnvironment } from "../src/server/automation/environment.ts";
import type { RunContext } from "../src/server/automation/model.ts";
import { ModelCache } from "../src/server/automation/model-cache.ts";

const step: AgentStep = {
  mode: "agent",
  profile: "main",
  goal: "check",
  tools: ["read", "confirm", "last"],
};
function setup(db: Database, dir: string) {
  const calls: string[] = [];
  const tools = ["read", "confirm", "last", "extra"].map((name) =>
    jsonTool({
      name,
      mutating: false,
      properties: {},
      description: name,
      describe: () => name,
      run: async () => {
        calls.push(name);
        return ok(name);
      },
    }),
  );
  const provider = new FakeProvider([
    assistantMessage(
      step.tools.map((name) => ({ type: "tool_call", id: name, name, args: {}, extra: {} })),
    ),
    FakeProvider.text("done"),
    FakeProvider.text("team"),
  ]);
  const scope = {
    origin: "local",
    profileId: "main",
    connection: {
      id: "c",
      revision: "1",
      network: "local",
      purpose: "model",
      url: "http://localhost:1234",
    },
  } as const;
  const grant: RunContext["access"]["grant"] = {
    id: "g",
    revision: 1,
    automationId: "a",
    version: 1,
    ownerId: "o",
    projectId: "p",
    sessionId: "s",
    mode: "full",
    permissions: [
      { kind: "connection", resource: "c" },
      { kind: "profile", resource: "main" },
      { kind: "profile", resource: "child" },
      { kind: "model", resource: "fake" },
      ...[
        "isolated:k",
        "automation:k",
        "project:k",
        "automation:visible",
        "automation:private",
        "automation:answer",
      ].flatMap((key) => [
        { kind: "read" as const, resource: `memory:${key}` },
        { kind: "write" as const, resource: `memory:${key}` },
      ]),
      ...tools.map((t) => ({ kind: "tool" as const, resource: t.name })),
    ],
  };
  const slots = new SlotGate(1);
  const ctx: RunContext = {
    access: {
      scope,
      grant,
      current: { ...scope, ...grant },
      environment: resolveEnvironment({ env: {} }),
      policy: (e) => ({
        admin: "allow",
        owner: "allow",
        project: "allow",
        profile: "allow",
        node: "allow",
        tool:
          e.permission?.kind === "tool" && e.permission.resource === "confirm" ? "ask" : "allow",
      }),
    },
    runId: "r",
    nodeId: "n",
    itemId: "i",
    stepId: "step",
    signal: new AbortController().signal,
    active: () => true,
    budget: createBudget(db),
    cache: new ModelCache(),
    route: { provider, model: "fake", revision: "v1", info: lookup("fake"), maxTokens: 128 },
    limits: {},
    slots,
  };
  const actor = { ownerId: "o", projectId: "p", sessionId: "s", source: "desktop" as const };
  const revisions: Record<string, string> = {};
  const open = (busy = false) =>
    createAutomationAI({
      db,
      now: () => 1,
      workspace: new Workspace(dir),
      actor,
      restore: () => ctx,
      busy: () => busy,
      profile: (id) => ({
        id,
        revision: revisions[id] ?? "1",
        instruction: id,
        tools,
        delegates: ["child"],
      }),
    });
  return { open, ctx, provider, calls, actor, slots, revisions, tools };
}
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "automation-"));
  const db = new Database(join(dir, "steps.db"));
  return {
    ...setup(db, dir),
    db,
    dir,
    [Symbol.dispose]() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
test("memory access requires the precise operation, mode and key before any agent call", async () => {
  using f = fixture();
  f.ctx.access.grant.permissions.push({ kind: "read", resource: "memory:project:report" });
  const ai = f.open();
  const project = ai.openMemory("project", f.ctx);
  expect(project.read("report")).toBeNull();
  expect(() => project.write("report", "unapproved", 0)).toThrow("memory_denied");
  expect(() => project.read("other")).toThrow("memory_denied");
  expect(() => ai.openMemory("automation", f.ctx).read("report")).toThrow("memory_denied");
  await expect(
    ai.runAgent({ ...step, memory: { mode: "project", keys: [], save: { key: "report" } } }, f.ctx),
  ).rejects.toThrow("memory_denied");
  expect(f.provider.requests).toHaveLength(0);
});
test("an unpinned memory write keeps its original revision while the agent is suspended", async () => {
  using f = fixture();
  const ai = f.open();
  const agent: AgentStep = {
    ...step,
    memory: { mode: "automation", keys: [], save: { key: "answer" } },
  };
  const result = await ai.runAgent(agent, f.ctx);
  if (result.status !== "waiting") throw Error("expected approval");
  const memory = ai.openMemory("automation", f.ctx);
  memory.write("answer", "concurrent", 0);
  ai.resolveApproval(result.ticket, "approve");
  await expect(ai.runAgent(agent, f.ctx)).rejects.toThrow("memory_conflict");
  expect(f.calls).toEqual(["read"]);
  expect(memory.read("answer")).toEqual({ revision: 1, value: "concurrent" });
});
test("memory isolates items and projects, persists selected results, refuses stale writes", () => {
  using f = fixture();
  const { ctx, open } = f;
  const ai = open();
  const isolated = ai.openMemory("isolated", ctx);
  isolated.write("k", "one", 0);
  const scoped = ai.openMemory("automation", ctx);
  scoped.write("k", "two", 0);
  expect(() => scoped.write("k", "old", 0)).toThrow();
  const project = ai.openMemory("project", ctx);
  project.write("k", "three", 0);
  expect(() => ai.openMemory("project", { ...ctx, preview: true }).write("k", "no", 1)).toThrow();
  const isolatedReads =
    ai.openMemory("isolated", { ...ctx, itemId: "other" }).read("k")?.revision ?? 0;
  const scopedReads =
    open()
      .openMemory("automation", { ...ctx, runId: "next" })
      .read("k")?.revision ?? 0;
  ctx.access.current.projectId = ctx.access.grant.projectId = "other";
  const otherProjectReads = ai.openMemory("project", ctx).read("k")?.revision ?? 0;
  expect([isolatedReads, scopedReads, otherProjectReads, f.provider.requests.length]).toEqual([
    0, 1, 0, 0,
  ]);
});
for (const revoked of [true, false])
  test(`child pause after first receipt, parent revoked=${revoked}`, async () => {
    using f = fixture();
    const { ctx, open, calls, slots, provider } = f;
    const team: AgentStep = {
      ...step,
      mode: "orchestrator",
      members: [{ ...step, profile: "child" }],
    };
    const paused = await open().runAgent(team, ctx);
    if (paused.status !== "waiting") throw Error(paused.status);
    expect(calls).toEqual(["read"]);
    expect(slots.active).toBe(0);
    expect(provider.requests[0]?.tools.map((t) => t.name)).toEqual(step.tools);
    expect(await open().runAgent(team, ctx)).toEqual(paused);
    const ai = open();
    ctx.access.current.revoked = revoked;
    const approve = () => ai.resolveApproval(paused.ticket, "approve");
    if (revoked) {
      expect(approve).toThrow();
      expect(calls).toEqual(["read"]);
      return;
    }
    expect(approve().status).toBe("ready");
    expect(approve).toThrow();
    const result = await ai.runAgent(team, ctx);
    expect(result).toMatchObject({ status: "complete", text: "team" });
    expect(calls).toEqual(["read", "confirm", "last"]);
    expect(provider.requests.length).toBe(3);
    expect(await open().runAgent(team, ctx)).toEqual(result);
    expect(calls).toEqual(["read", "confirm", "last"]);
  });
test("busy chat, unbound Telegram and excessive depth never dispatch", async () => {
  using f = fixture();
  await expect(f.open(true).runAgent(step, f.ctx)).rejects.toThrow();
  let nested = step;
  for (let i = 0; i < 10; i++)
    nested = { ...step, mode: "orchestrator", profile: "child", members: [nested] };
  await expect(f.open().runAgent({ ...nested, profile: "main" }, f.ctx)).rejects.toThrow();
  f.ctx.access.current.origin = f.ctx.access.scope.origin = "telegram";
  await expect(f.open().runAgent(step, f.ctx)).rejects.toThrow();
  expect(f.provider.requests.length).toBe(0);
});

test("a completed tool batch contributes usage only once", async () => {
  using f = fixture();
  const provider = new FakeProvider([FakeProvider.call("read", {}), FakeProvider.text("done")]);
  f.ctx.route.provider = provider;
  const result = await f.open().runAgent(step, f.ctx);
  expect(result).toMatchObject({ status: "complete", usage: { input: 20, output: 10 } });
});
test("reopening SQLite twice does not reselect or replay a completed call", async () => {
  using f = fixture();
  const team = {
    ...step,
    mode: "orchestrator" as const,
    select: "choose",
    members: [{ ...step, profile: "child" }],
  };
  const provider = new FakeProvider([
    FakeProvider.text('[{"id":"step","value":"child","reason":"ok"}]'),
    assistantMessage(
      step.tools.map((name) => ({ type: "tool_call", id: name, name, args: {}, extra: {} })),
    ),
    FakeProvider.text("done"),
    FakeProvider.text("team"),
  ]);
  f.ctx.route.provider = provider;
  const paused = await f.open().runAgent(team, f.ctx);
  if (paused.status !== "waiting") throw Error(paused.status);
  f.db.close();
  for (const resume of [false, true]) {
    using db = new Database(join(f.dir, "steps.db"));
    const restored = setup(db, f.dir);
    restored.ctx.route.provider = provider;
    const ai = restored.open();
    if (!resume) {
      expect(await ai.runAgent(team, restored.ctx)).toEqual(paused);
      continue;
    }
    ai.resolveApproval(paused.ticket, "approve");
    expect(await ai.runAgent(team, restored.ctx)).toMatchObject({
      text: "team",
      usage: { input: 40 },
    });
    expect(restored.calls).toEqual(["confirm", "last"]);
  }
  expect(provider.requests).toHaveLength(4);
});
test("executor cannot invoke tools and a rejected ticket never resumes", async () => {
  using f = fixture();
  await expect(f.open().runAgent({ ...step, mode: "executor" }, f.ctx)).rejects.toThrow();
  expect(f.provider.requests[0]?.tools).toEqual([]);
  expect(f.calls).toEqual([]);
  using g = fixture();
  const ai = g.open();
  const paused = await ai.runAgent(step, g.ctx);
  if (paused.status !== "waiting") throw Error();
  expect(ai.resolveApproval(paused.ticket, "reject").status).toBe("rejected");
  await expect(ai.runAgent(step, g.ctx)).rejects.toThrow();
  expect(g.calls).toEqual(["read"]);
});
test("agent preserves the actionable budget delay without sending a request", async () => {
  using f = fixture();
  f.ctx.limits = { block: { tokens: 1 } };
  await expect(f.open().runAgent(step, f.ctx)).rejects.toMatchObject({
    delay: { reason: "block", until: null },
  });
  expect(f.provider.requests).toHaveLength(0);
});
test("child cannot use a denied parent tool, even if the provider invents the call", async () => {
  using f = fixture();
  const team = {
    ...step,
    mode: "orchestrator" as const,
    tools: ["read"],
    members: [{ ...step, profile: "child" }],
  };
  f.ctx.route.provider = new FakeProvider([FakeProvider.call("extra", {})]);
  await expect(f.open().runAgent(team, f.ctx)).rejects.toThrow();
  expect(f.calls).toEqual([]);
});
test("scope suspension releases the session without an artificial cancellation", async () => {
  using f = fixture();
  const workspace = new Workspace(f.dir);
  const log = new EventLog(":memory:");
  try {
    const session = Session.create(log, workspace.root);
    const agent = new Agent({
      workspace,
      system: "",
      provider: f.provider,
      model: "fake",
      tools: f.tools,
      policy: new Policy({ workspace }),
    });
    const events = [];
    for await (const e of agent.run(session, {
      text: "run",
      scope: { allowed: () => true, appendSystem: "", tools: (t) => t, dispatch: async () => null },
    }))
      events.push(e.event);
    expect(events).not.toContain("cancelled");
    expect(log.records(session.id).map((r) => r.type)).not.toContain("cancelled");
    expect(session.busy).toBe(false);
  } finally {
    log.close();
  }
});
test("only selected memory enters agent, replay cannot duplicate the saved answer", async () => {
  using f = fixture();
  const ai = f.open();
  const memory = ai.openMemory("automation", f.ctx);
  memory.write("visible", "included", 0);
  memory.write("private", "hidden", 0);
  const provider = new FakeProvider([FakeProvider.text("result")]);
  f.ctx.route.provider = provider;
  const withMemory: AgentStep = {
    ...step,
    memory: { mode: "automation", keys: ["visible"], save: { key: "answer", revision: 0 } },
  };
  await ai.runAgent(withMemory, f.ctx);
  await ai.runAgent(withMemory, f.ctx);
  expect(memory.read("answer")).toEqual({ revision: 1, value: "result" });
  const request = JSON.stringify(provider.requests[0]?.messages);
  expect(request).toContain("included");
  expect(request).not.toContain("hidden");
});
test("revoked child profile invalidates an outstanding decision", async () => {
  using f = fixture();
  const ai = f.open();
  const paused = await ai.runAgent(
    { ...step, mode: "orchestrator", members: [{ ...step, profile: "child" }] },
    f.ctx,
  );
  if (paused.status !== "waiting") throw Error();
  f.revisions.child = "2";
  expect(() => ai.resolveApproval(paused.ticket, "approve")).toThrow();
  expect(f.calls).toEqual(["read"]);
});
