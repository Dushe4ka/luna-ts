import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeProvider, GatedProvider, type ScriptItem } from "@luna/core";
import type { AutomationDraft } from "@luna/protocol";
import { shutdown } from "../src/server/app.ts";
import { cleanup, makeApp, makeEnv, seed } from "./support/server.ts";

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
  async function publish() {
    const graph = {
      nodes: [
        { nodeId: "start", type: "manual", version: 1, inputs: {}, config: {} },
        {
          nodeId: "ai_step",
          type,
          version: 1,
          inputs: { data: { kind: "field", nodeId: "start", field: "query" } },
          config: { prompt: "Сделай вывод", ...config },
        },
        {
          nodeId: "end",
          type: "notify",
          version: 1,
          inputs: { text: { kind: "field", nodeId: "ai_step", field: "text" } },
          config: { target: "chat" },
        },
      ],
      edges: [edge("start", "ai_step"), edge("ai_step", "end")],
    };
    const saved = await request("/drafts", {
      requestId: "draft",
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
      requestId: "publish",
      baseVersion: 0,
      expectedRevision: d.definitionRevision,
      expectedDraftRevision: d.revision,
      automationId,
      confirmed: true,
    });
  }
  async function run(ids = ["item"]) {
    const r = await request(`/${automationId}/actions`, {
      action: "run",
      requestId: "run",
      expectedRevision: 2,
      items: ids.map((id) => ({
        id,
        fields: { query: "selected value", other: "unselected value" },
      })),
    });
    expect(r.status).toBe(200);
    for (let i = 0; i < 100; i++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
      if (
        app.state.log.automationStore((db) =>
          db
            .query(
              "SELECT 1 FROM automation_runs WHERE automationId=? AND (finishedAt IS NOT NULL OR status='waiting')",
            )
            .get(automationId),
        )
      )
        break;
    }
    return app.state.automations?.execution.history(id, automationId);
  }
  return {
    publish,
    run,
    app,
    id,
    fake,
    tmp,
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
test("concurrent items in an unloaded chat each finish once", async () => {
  await using f = fixture(
    "ai",
    {},
    ["a", "b", "c"].map((id) =>
      FakeProvider.text(JSON.stringify([{ id, value: id, reason: "ok" }])),
    ),
  );
  expect((await f.publish()).status).toBe(200);
  expect(await f.run(["a", "b", "c"])).toMatchObject([{ status: "ok" }]);
  expect(f.notices().sort()).toEqual(["a", "b", "c"]);
});
test("chat physical attempt counts against published connection limit", async () => {
  await using f = fixture("ai", { limits: { minute: 1 } }, [reply]);
  expect((await f.publish()).status).toBe(200);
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
  await f.run();
  expect(f.fake.requests).toHaveLength(0);
  expect(
    f.app.state.log.automationStore((db) => db.query("SELECT reason FROM automation_waits").get()),
  ).toMatchObject({ reason: "budget" });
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
