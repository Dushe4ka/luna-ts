import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeProvider, GatedProvider, type ScriptItem } from "@luna/core";
import {
  type AutomationDraft,
  type AutomationNode,
  BlockRef,
  messageText,
  ProfileCatalog,
} from "@luna/protocol";
import { shutdown } from "../src/server/app.ts";
import { cleanup, makeApp, makeEnv, seed, until } from "./support/server.ts";

const edge = (from: string, to: string) => ({
  from: { nodeId: from, port: "out" },
  to: { nodeId: to, port: "in" },
});
const reply = FakeProvider.text('[{"id":"item","value":"Проверено","reason":"по входу"}]');
function fixture(
  type: string,
  config: Record<string, unknown>,
  script: ScriptItem[],
  local = false,
) {
  const { tmp, env } = makeEnv("automation-dispatch-");
  const fake = new FakeProvider(script);
  const app = makeApp(
    { ...env, LUNA_AUTOMATIONS_V1: "1", LUNA_PLUGIN_MODE: local ? "local" : "online" },
    { wrap: () => fake },
  );
  const id = seed(app.state.log, tmp, "private user history");
  function request(path: string, body: unknown) {
    return app.request(`/sessions/${id}/automations${path}`, {
      method: "POST",
      headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }
  let automationId = "";
  function publish(settings = config, suffix = "") {
    return publishSteps(
      [
        {
          nodeId: "ai_step",
          type,
          version: 1,
          inputs: { data: { kind: "field", nodeId: "start", field: "query" } },
          config: { prompt: "Сделай вывод", ...settings },
        },
      ],
      suffix,
    );
  }
  async function publishSteps(steps: AutomationNode[], suffix = "") {
    const last = steps.at(-1);
    if (!last) throw Error("missing steps");
    const nodes = [
      { nodeId: "start", type: "manual", version: 1, inputs: {}, config: {} },
      ...steps,
      {
        nodeId: "end",
        type: "notify",
        version: 1,
        inputs: { text: { kind: "field", nodeId: last.nodeId, field: "text" } },
        config: { target: "chat" },
      },
    ];
    const edges = nodes.flatMap((node, i) => {
      const next = nodes[i + 1];
      return next ? [edge(node.nodeId, next.nodeId)] : [];
    });
    const graph = { nodes, edges };
    const saved = await request("/drafts", {
      requestId: `draft${suffix}`,
      baseVersion: 0,
      expectedRevision: 0,
      expectedDraftRevision: 0,
      title: "Проверка",
      content: { schemaVersion: 1, graph, permissions: [], settings: {}, dependencies: [] },
    });
    expect(saved.status).toBe(200);
    const d = (await saved.json()) as AutomationDraft;
    automationId = d.automationId;
    return request(`/drafts/${d.draftId}/publish`, {
      requestId: `publish${suffix}`,
      baseVersion: 0,
      expectedRevision: d.definitionRevision,
      expectedDraftRevision: d.revision,
      automationId,
      confirmed: true,
    });
  }
  async function run(ids = ["item"], requestId = "run") {
    const r = await request(`/${automationId}/actions`, {
      action: "run",
      requestId,
      expectedRevision: 2,
      items: ids.map((id) => ({
        id,
        fields: { query: id === "item" ? "selected value" : id, other: "unselected value" },
      })),
    });
    expect(r.status).toBe(200);
    const { runId } = (await r.json()) as { runId: string };
    await until(() =>
      app.state.log.automationStore(
        (db) =>
          db
            .query(
              "SELECT 1 FROM automation_runs WHERE runId=? AND (finishedAt IS NOT NULL OR status='waiting')",
            )
            .get(runId) !== null,
      ),
    );
    return app.state.automations?.execution
      .history(id, automationId)
      .filter((r) => r.runId === runId);
  }
  return {
    publish,
    publishSteps,
    request,
    published: () => app.state.automations?.get(id, automationId).published,
    run,
    app,
    id,
    fake,
    tmp,
    permissions: () => app.state.log.automations().grant(id, automationId, 1)?.permissions,
    memory: () =>
      app.state.log.automationStore((db) =>
        db
          .query(
            "SELECT name,revision,json_extract(data,'$') value FROM automation_memory ORDER BY name",
          )
          .all(),
      ),
    aiSteps: () =>
      app.state.log.automationStore((db) =>
        db
          .query(
            `SELECT json_extract(d.payload,'$.input.start.query') id,json_extract(r.payload,'$.status') status,
        json_extract(d.payload,'$.output.text') text,json_extract(d.payload,'$.output.usage.input') tokens
       FROM automation_history r JOIN automation_history d ON d.parent=r.seq
       WHERE d.kind='detail' AND json_extract(r.payload,'$.nodeId')='ai_step' ORDER BY r.seq`,
          )
          .all(),
      ),
    notices: () =>
      app.state.log
        .records(id)
        .filter((r) => r.type === "luna_notice")
        .map((r) => r.payload.text),
    async [Symbol.asyncDispose]() {
      await shutdown(app);
      cleanup(tmp);
    },
  };
}
for (const type of ["model", "ai", "agent", "team"])
  test(`${type} reaches exactly one notice via drafts, publish, run`, async () => {
    const team = type === "team";
    await using f = fixture(
      type,
      team ? { members: ["reviewer", "researcher"] } : {},
      team
        ? [FakeProvider.text("one"), FakeProvider.text("two"), FakeProvider.text("Проверено")]
        : type === "agent"
          ? [FakeProvider.text("Проверено")]
          : [reply],
    );
    expect((await f.publish()).status).toBe(200);
    expect(f.fake.requests.length).toBe(0);
    expect(await f.run()).toMatchObject([{ status: "ok" }]);
    await f.run();
    expect(f.notices()).toEqual(["Проверено"]);
    expect(f.fake.requests).toHaveLength(team ? 3 : 1);
    const sent = JSON.stringify(f.fake.requests);
    expect(sent).toContain("selected value");
    expect(sent).not.toContain("unselected value");
    expect(sent).not.toContain("private user history");
    expect(f.fake.requests.flatMap((r) => r.tools)).toEqual([]);
  });
test("localOnly denies public model before calling factory", async () => {
  await using f = fixture("ai", {}, [reply], true);
  expect(f.app.state.environment.localOnly).toBe(true);
  expect((await f.publish()).status).toBe(422);
  expect(f.fake.requests).toHaveLength(0);
});
test("node budget prevents dispatch and no notification leaks", async () => {
  await using f = fixture("ai", { limits: { block: { tokens: 1 } } }, [reply]);
  expect((await f.publish()).status).toBe(200);
  await f.run();
  expect(f.fake.requests).toHaveLength(0);
  expect(f.notices()).toEqual([]);
});
test("a changed model cannot use the previous consent", async () => {
  await using f = fixture("ai", {}, [reply]);
  expect((await f.publish()).status).toBe(200);
  const rt = await f.app.state.runtimes.get(f.id, f.app.state.log.info(f.id)?.workdir ?? "");
  rt.state.model = "replaced";
  await f.run();
  expect(f.fake.requests).toHaveLength(0);
  expect(f.notices()).toEqual([]);
});
function batch(...ids: string[]) {
  return FakeProvider.text(JSON.stringify(ids.map((id) => ({ id, value: id, reason: "ok" }))));
}
function sentItems(fake: FakeProvider) {
  return fake.requests.map((r) => {
    const message = r.messages[0];
    if (!message) throw Error("missing input");
    return JSON.parse(messageText(message)).items.map((i: { id: string }) => i.id);
  });
}
test("runner batches leases in an unloaded chat, routes by ID and charges once", async () => {
  await using f = fixture("ai", { limits: { minute: 1 } }, [batch("c", "a", "b")]);
  expect((await f.publish()).status).toBe(200);
  expect(await f.run(["a", "b", "c"])).toMatchObject([{ status: "ok" }]);
  expect(sentItems(f.fake)).toEqual([["a", "b", "c"]]);
  expect(f.aiSteps()).toEqual([
    { id: "a", status: "succeeded", text: "a", tokens: 10 },
    { id: "b", status: "succeeded", text: "b", tokens: 0 },
    { id: "c", status: "succeeded", text: "c", tokens: 0 },
  ]);
  expect(f.notices().sort()).toEqual(["a", "b", "c"]);
});
test("concurrent runs of one version keep their requests and notifications separate", async () => {
  await using f = fixture("ai", {}, [batch("b", "a"), batch("c")]);
  expect((await f.publish()).status).toBe(200);
  const runs = await Promise.all([f.run(["a", "b"], "left"), f.run(["c"], "right")]);
  expect(runs).toMatchObject([[{ status: "ok" }], [{ status: "ok" }]]);
  expect(sentItems(f.fake)).toEqual([["a", "b"], ["c"]]);
  expect(f.notices().sort()).toEqual(["a", "b", "c"]);
});
test("runner bounds a model request to five and sends only cache misses on a later run", async () => {
  await using f = fixture("analyze", { cache: true }, [
    batch("e", "d", "c", "b", "a"),
    batch("f"),
    batch("g"),
  ]);
  f.app.state.planner.configureCapacity(f.app.state, { mode: "performance" });
  expect((await f.publish()).status).toBe(200);
  expect(await f.run(["a", "b", "c", "d", "e", "f"])).toMatchObject([{ status: "ok" }]);
  expect(await f.run(["a", "g", "b"], "next")).toMatchObject([{ status: "ok" }]);
  expect(sentItems(f.fake)).toEqual([["a", "b", "c", "d", "e"], ["f"], ["g"]]);
  expect(f.aiSteps().slice(-3)).toMatchObject([
    { id: "a", tokens: 0 },
    { id: "g", tokens: 10 },
    { id: "b", tokens: 0 },
  ]);
  expect(f.notices().sort()).toEqual(["a", "a", "b", "b", "c", "d", "e", "f", "g"]);
});
test("partial model reply fails every affected lease explicitly and cannot poison the cache", async () => {
  await using f = fixture("model", { cache: true }, [batch("a"), batch("b", "a")]);
  expect((await f.publish()).status).toBe(200);
  expect(await f.run(["a", "b"])).toMatchObject([{ status: "failed" }]);
  expect(f.aiSteps()).toMatchObject([
    { id: "a", status: "failed" },
    { id: "b", status: "failed" },
  ]);
  expect(f.notices()).toEqual([]);
  expect(await f.run(["a", "b"], "retry")).toMatchObject([{ status: "ok" }]);
  expect(sentItems(f.fake)).toEqual([
    ["a", "b"],
    ["a", "b"],
  ]);
  expect(f.notices().sort()).toEqual(["a", "b"]);
});
function promptMemory(fake: FakeProvider, index: number) {
  const message = fake.requests[index]?.messages[0];
  if (!message) throw Error("missing agent input");
  return JSON.parse(messageText(message)).memory;
}
test("automation memory reads the prior result across runs with one write per completed agent", async () => {
  await using f = fixture(
    "agent",
    { memory: { mode: "automation", keys: ["report"], save: { key: "report" } } },
    ["first", "second"].map(FakeProvider.text),
  );
  expect((await f.publish()).status).toBe(200);
  expect(f.permissions()?.filter((p) => p.kind === "read" || p.kind === "write")).toEqual([
    { kind: "read", resource: "memory:automation:report" },
    { kind: "write", resource: "memory:automation:report" },
  ]);
  expect(await f.run()).toMatchObject([{ status: "ok" }]);
  expect(await f.run()).toMatchObject([{ status: "ok" }]);
  expect(await f.run(["other"], "next")).toMatchObject([{ status: "ok" }]);
  expect(promptMemory(f.fake, 0)).toEqual([{ key: "report", entry: null }]);
  expect(promptMemory(f.fake, 1)).toEqual([
    { key: "report", entry: { revision: 1, value: "first" } },
  ]);
  expect(f.memory()).toEqual([{ name: "report", revision: 2, value: "second" }]);
  expect(f.notices()).toEqual(["first", "second"]);
});
test("isolated memory stays private between adjacent items and runs", async () => {
  await using f = fixture(
    "agent",
    { memory: { mode: "isolated", keys: ["summary"], save: { key: "summary", revision: 0 } } },
    ["one", "two", "three"].map(FakeProvider.text),
  );
  expect((await f.publish()).status).toBe(200);
  expect(await f.run(["a", "b"])).toMatchObject([{ status: "ok" }]);
  expect(await f.run(["a"], "next")).toMatchObject([{ status: "ok" }]);
  for (let i = 0; i < 3; i++)
    expect(promptMemory(f.fake, i)).toEqual([{ key: "summary", entry: null }]);
  expect(f.memory()).toHaveLength(3);
});
test("only the team lead receives selected project memory and saves the combined result", async () => {
  const team = { members: ["reviewer"] };
  await using f = fixture(
    "team",
    { ...team, memory: { mode: "project", keys: [], save: { key: "source", revision: 0 } } },
    ["child one", "project result", "child two", "combined"].map(FakeProvider.text),
  );
  expect((await f.publish()).status).toBe(200);
  expect(f.permissions()?.filter((p) => p.kind === "read")).toEqual([]);
  expect(await f.run()).toMatchObject([{ status: "ok" }]);
  expect(
    (
      await f.publish(
        { ...team, memory: { mode: "project", keys: ["source"], save: { key: "target" } } },
        "other",
      )
    ).status,
  ).toBe(200);
  expect(await f.run()).toMatchObject([{ status: "ok" }]);
  expect(promptMemory(f.fake, 2)).toBeUndefined();
  expect(JSON.stringify(f.fake.requests[2])).not.toContain("project result");
  expect(promptMemory(f.fake, 3)).toEqual([
    { key: "source", entry: { revision: 1, value: "project result" } },
  ]);
  expect(f.memory()).toEqual([
    { name: "source", revision: 1, value: "project result" },
    { name: "target", revision: 1, value: "combined" },
  ]);
});
test("a read-only lead can consult project memory but cannot publish a writer", async () => {
  await using f = fixture("agent", { memory: { mode: "project", keys: ["report"] } }, [
    FakeProvider.text("read"),
  ]);
  const response = await f.app.request(`/sessions/${f.id}/profiles`, {
    headers: { Authorization: "Bearer t" },
  });
  const analyst = ProfileCatalog.parse(await response.json()).cards.find(
    (c) => c.record.ref.id === "analyst",
  );
  if (!analyst) throw Error("missing analyst");
  const { record, reviewId } = analyst;
  f.app.state.log.setMeta(f.id, { leadProfile: { version: 1, record, reviewId } });
  expect((await f.publish()).status).toBe(200);
  expect(await f.run()).toMatchObject([{ status: "ok" }]);
  const writer = await f.publish(
    { memory: { mode: "project", keys: [], save: { key: "report" } } },
    "writer",
  );
  expect(writer.status).toBe(422);
  expect(f.fake.requests).toHaveLength(1);
});
test("a stale pinned revision fails before sending the next agent request", async () => {
  await using f = fixture(
    "agent",
    { memory: { mode: "project", keys: [], save: { key: "fixed", revision: 0 } } },
    ["original", "replacement"].map(FakeProvider.text),
  );
  expect((await f.publish()).status).toBe(200);
  expect(await f.run()).toMatchObject([{ status: "ok" }]);
  expect(await f.run(["item"], "next")).toMatchObject([{ status: "failed" }]);
  expect(f.fake.requests).toHaveLength(1);
  expect(f.memory()).toEqual([{ name: "fixed", revision: 1, value: "original" }]);
  expect(f.notices()).toEqual(["original"]);
});
for (const [type, memory] of [
  ["model", { mode: "automation", keys: ["report"] }],
  ["agent", { mode: "all", keys: [] }],
  ["agent", { mode: "project", keys: ["report", "report"] }],
  ["agent", { mode: "automation", keys: [""] }],
  ["agent", { mode: "project", keys: [], save: { key: "summary", revision: -1 } }],
  ["agent", { mode: "project", keys: [], save: { key: "summary", extra: true } }],
  ["agent", { mode: "project", keys: ["a"], projectId: "other" }],
] as const)
  test(`invalid memory fails at publication: ${type} ${JSON.stringify(memory)}`, async () => {
    await using f = fixture(type, { memory }, []);
    expect((await f.publish()).status).toBe(422);
    expect(f.fake.requests).toHaveLength(0);
  });
async function chatRequest(f: ReturnType<typeof fixture>) {
  const rt = await f.app.state.runtimes.get(f.id, f.tmp);
  const gate = rt.modelAccess?.gate;
  if (!gate) throw Error();
  const chat = new GatedProvider(
    { name: "anthropic", stream: (r) => new FakeProvider([FakeProvider.text("chat")]).stream(r) },
    gate,
  );
  for await (const _ of chat.stream({
    system: "",
    messages: [],
    tools: [],
    cache: false,
    signal: new AbortController().signal,
    model: "chat",
  })) {
  }
}
test("chat physical attempt counts against published connection limit", async () => {
  await using f = fixture("ai", { limits: { minute: 1 } }, [reply]);
  expect((await f.publish()).status).toBe(200);
  await chatRequest(f);
  await f.run();
  expect(f.fake.requests).toHaveLength(0);
  expect(
    f.app.state.log.automationStore((db) => db.query("SELECT reason FROM automation_waits").get()),
  ).toMatchObject({ reason: "budget" });
});
async function reusableAI(f: ReturnType<typeof fixture>, limits: { minute: number; hour: number }) {
  const inner = {
    nodeId: "inner",
    type: "ai",
    version: 1,
    inputs: {},
    config: { prompt: "Проверь", limits },
  };
  const response = await f.request("/library/publish", {
    confirmed: true,
    draft: {
      name: "Проверка",
      icon: "note",
      description: "",
      category: "Мои",
      scope: "project",
      favorite: false,
      dependencies: [],
      inputs: [{ name: "in", nodeId: "inner", port: "in" }],
      outputs: [
        { name: "out", nodeId: "inner", port: "out" },
        { name: "text", nodeId: "inner", port: "text" },
      ],
      source: { kind: "graph", graph: { nodes: [inner], edges: [] } },
    },
  });
  expect(response.status).toBe(200);
  const ref = BlockRef.parse(await response.json());
  const node = {
    nodeId: "call",
    type: `block.${ref.blockId}.${ref.digest}`,
    version: ref.version,
    inputs: {},
    config: {},
  };
  return { node, ref };
}
test("a pinned AI block shares its minute window with chat and stays pinned in the published graph", async () => {
  await using f = fixture("ai", {}, [reply]);
  const { node, ref } = await reusableAI(f, { minute: 1, hour: 10 });
  expect((await f.publishSteps([node])).status).toBe(200);
  expect(f.published()?.dependencies).toEqual([ref]);
  expect(f.published()?.graph.nodes.map((n) => n.type)).toEqual(["manual", node.type, "notify"]);
  expect(await f.run()).toMatchObject([{ status: "ok" }]);
  expect(f.notices()).toEqual(["Проверено"]);
  await expect(chatRequest(f)).rejects.toThrow("minute");
});
test("direct agent and nested model share the strictest limit for each window", async () => {
  await using f = fixture("ai", {}, [FakeProvider.text("first"), reply]);
  const { node } = await reusableAI(f, { minute: 8, hour: 3 });
  const agent = {
    nodeId: "lead",
    type: "agent",
    version: 1,
    inputs: {},
    config: { prompt: "Начни", limits: { minute: 2, hour: 7 } },
  };
  expect((await f.publishSteps([agent, node])).status).toBe(200);
  expect(await f.run()).toMatchObject([{ status: "ok" }]);
  expect(f.fake.requests).toHaveLength(2);
  await expect(chatRequest(f)).rejects.toThrow("minute");
  // Move both settled calls out of the minute window, keeping them in the hour.
  f.app.state.log.automationStore((db) => db.run("UPDATE automation_spend SET stamp=stamp-61000"));
  await chatRequest(f);
  await expect(chatRequest(f)).rejects.toThrow("hour");
});
test("an open chat consumes the nested quota even when the first AI node has no limit", async () => {
  await using f = fixture("ai", {}, [reply, reply]);
  await chatRequest(f);
  const { node } = await reusableAI(f, { minute: 5, hour: 1 });
  const first = {
    nodeId: "first",
    type: "ai",
    version: 1,
    inputs: {},
    config: { prompt: "Начни" },
  };
  expect((await f.publishSteps([first, node])).status).toBe(200);
  await chatRequest(f);
  expect(await f.run()).toMatchObject([{ status: "waiting" }]);
  expect(f.fake.requests).toHaveLength(0);
  expect(f.notices()).toEqual([]);
});
test("a preceding service permission cannot redirect the model quota away from chat", async () => {
  await using f = fixture("ai", {}, []);
  const service = {
    nodeId: "source",
    type: "request",
    version: 1,
    inputs: {},
    config: { url: "https://example.test/report" },
  };
  const model = {
    nodeId: "answer",
    type: "model",
    version: 1,
    inputs: {},
    config: { prompt: "Проверь", limits: { hour: 1 } },
  };
  // Only publish this graph. The service is never executed.
  expect((await f.publishSteps([service, model])).status).toBe(200);
  await chatRequest(f);
  await expect(chatRequest(f)).rejects.toThrow("hour");
});
for (const permitted of [true, false])
  test(`only approved read_file path reaches model ${permitted}`, async () => {
    await using f = fixture("agent", { tools: ["read_file"], paths: ["allowed.txt"] }, [
      FakeProvider.call("read_file", { file_path: permitted ? "allowed.txt" : "forbidden.txt" }),
      FakeProvider.text("done"),
    ]);
    writeFileSync(join(f.tmp, "allowed.txt"), "permitted evidence");
    writeFileSync(join(f.tmp, "forbidden.txt"), "confidential");
    expect((await f.publish()).status).toBe(200);
    await f.run();
    expect(JSON.stringify(f.fake.requests)).not.toContain("confidential");
    if (permitted) expect(JSON.stringify(f.fake.requests)).toContain("permitted evidence");
    expect(f.notices()).toEqual(permitted ? ["done"] : []);
  });
for (const config of [
  { tools: ["execute"] },
  { provider: "tampered" },
  { baseUrl: "https://untrusted.invalid" },
  { limits: { day: { usd: -1 } } },
])
  test(`reject unsupported settings ${JSON.stringify(config)}`, async () => {
    await using f = fixture("agent", config, []);
    expect((await f.publish()).status).toBe(422);
  });

test("one explicit decision wakes only its own step, without resending the first request", async () => {
  await using f = fixture("agent", { tools: ["read_file"], paths: ["allowed.txt"] }, [
    FakeProvider.call("read_file", { file_path: "allowed.txt" }),
    FakeProvider.text("approved"),
  ]);
  mkdirSync(join(f.tmp, ".luna"), { recursive: true });
  writeFileSync(join(f.tmp, ".luna", "permissions.toml"), 'ask=["read_file:allowed.txt"]');
  writeFileSync(join(f.tmp, "allowed.txt"), "approved evidence");
  expect((await f.publish()).status).toBe(200);
  expect(await f.run()).toMatchObject([{ status: "waiting" }]);
  const api = f.app.state.automations;
  if (!api) throw Error();
  const ref = f.app.state.log.automationStore((db) =>
    db
      .query<{ runId: string; stepId: string; reviewId: string; revision: number }, []>(
        "SELECT runId,stepId,json_extract(continuation,'$.data.reviewId') reviewId,json_extract(continuation,'$.data.revision') revision FROM automation_steps WHERE status='waiting'",
      )
      .get(),
  );
  if (!ref) throw Error();
  const ticket = { reviewId: ref.reviewId, revision: ref.revision };
  const decide = () => api.resolveAIApproval(f.id, ref.runId, ref.stepId, ticket, "approve");
  await decide();
  await expect(decide()).rejects.toThrow();
  expect(await f.run()).toMatchObject([{ status: "ok" }]);
  expect(f.fake.requests.length).toBe(2);
  expect(f.notices()).toEqual(["approved"]);
});
