import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { FakeProvider, lookup } from "@luna/core";
import { createBudget } from "../src/server/automation/budgets.ts";
import { resolveEnvironment } from "../src/server/automation/environment.ts";
import { infer, type ModelJob, type RunContext } from "../src/server/automation/model.ts";
import { ModelCache } from "../src/server/automation/model-cache.ts";

function setup(db: Database, answers: string[]) {
  const provider = new FakeProvider(answers.map(FakeProvider.text));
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
      { kind: "model", resource: "fake" },
    ],
  };
  const ctx: RunContext = {
    access: {
      scope,
      grant,
      current: { ...scope, ...grant },
      environment: resolveEnvironment({ env: {} }),
      policy: () => ({
        admin: "allow",
        owner: "allow",
        project: "allow",
        profile: "allow",
        node: "allow",
        tool: "allow",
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
  };
  return { ctx, provider };
}
const job: ModelJob = {
  kind: "condition",
  instruction: "Есть публикация?",
  cache: true,
  items: [{ id: "x", version: 1, value: "one" }],
};
const yes = '[{"id":"x","value":true,"reason":"да"}]';
test("288 checks, three new texts including a later repeat", async () => {
  using db = new Database(":memory:");
  const { provider, ctx } = setup(db, [yes, yes, yes]);
  let checks = 0;
  for (; checks < 288; checks++) {
    const value = ["one", "two", "three", "one"][Math.floor(checks / 72)] ?? "";
    const result = await infer(
      { ...job, items: [{ id: "x", value, version: value }] },
      { ...ctx, runId: String(checks) },
    );
    expect(result.rows[0]?.value).toBe(true);
  }
  expect([
    provider.requests.length,
    checks,
    provider.requests.flatMap((r) => r.tools).length,
  ]).toEqual([3, 288, 0]);
});
test("strict matching, missing or duplicated ids and empty JSON are errors", async () => {
  for (const text of [
    "{}",
    "[]",
    yes.replace("true", "0"),
    yes.replace("x", "y"),
    yes.replace("true", 'true,"other":2'),
    yes.replace("]", `,${yes.slice(1)}`),
  ]) {
    using db = new Database(":memory:");
    const { ctx } = setup(db, [text]);
    await expect(infer(job, ctx)).rejects.toThrow();
  }
});
test("invalid output keeps usage with unknown pricing and never caches the rejected reply", async () => {
  using db = new Database(":memory:");
  const { ctx, provider } = setup(db, ['{"privateReply":', yes]);
  ctx.route.info = { ...ctx.route.info, inputPrice: null, outputPrice: null };
  await expect(infer(job, ctx)).rejects.toMatchObject({
    message: "invalid_response",
    usage: { input: 10, output: 5 },
    cost: null,
  });
  expect((await infer(job, ctx)).rows[0]?.value).toBe(true);
  expect(provider.requests).toHaveLength(2);
});

test("project, route change, revocation, cancellation and explicit diagnosis", async () => {
  using db = new Database(":memory:");
  const { provider, ctx } = setup(db, [yes, yes, yes]);
  await infer(job, ctx);
  ctx.route.revision = "2";
  await infer(job, ctx);
  ctx.access.grant.projectId = ctx.access.current.projectId = "other";
  await infer(job, ctx);
  ctx.access.current.revoked = true;
  await expect(infer(job, ctx)).rejects.toThrow();
  ctx.access.current.revoked = false;
  await expect(infer(job, { ...ctx, signal: AbortSignal.abort() })).rejects.toThrow();
  await expect(infer({ ...job, kind: "diagnose" }, ctx)).rejects.toThrow();
  expect(provider.requests).toHaveLength(3);
});
test("batches preserve input order", async () => {
  using db = new Database(":memory:");
  const items = Array.from({ length: 6 }, (_, i) => ({ id: String(i), version: 1, value: "data" }));
  const { ctx } = setup(
    db,
    [items.slice(0, 5), items.slice(5)].map((batch) =>
      JSON.stringify(batch.reverse().map(({ id }) => ({ id, value: false, reason: "нет" }))),
    ),
  );
  expect((await infer({ ...job, items }, ctx)).rows.map((r) => r.id)).toEqual(
    items.map((r) => r.id),
  );
});
test("isolated review, typed extraction and diagnostics only propose", async () => {
  using db = new Database(":memory:");
  const { ctx, provider } = setup(db, [
    yes,
    yes.replace("true", '{"amount":3}'),
    yes.replace("true", '{"proposal":"verify"}'),
  ]);
  await infer({ ...job, kind: "review", criteria: "correct?" }, ctx);
  await infer({ ...job, kind: "extract", fields: { amount: "number" } }, ctx);
  const result = await infer(
    { ...job, kind: "diagnose", diagnosis: { enabled: true, maxTokens: 42 } },
    ctx,
  );
  expect(result.status).toBe("proposal");
  expect(provider.requests.map((r) => [r.messages.length, r.maxTokens])).toEqual([
    [1, 128],
    [1, 128],
    [1, 42],
  ]);
});
