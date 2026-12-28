import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { FakeProvider, GatedProvider, lookup, ProviderError, RateGate } from "@luna/core";
import { emptyUsage } from "@luna/protocol";
import { createBudget, type SpendRequest } from "../src/server/automation/budgets.ts";

const req: SpendRequest = {
  connection: "c",
  automationId: "a",
  runId: "r",
  nodeId: "n",
  attemptKey: "k",
  input: 10,
  output: 10,
  info: lookup("fake"),
  limits: { minute: 1 },
};
const message = {
  model: "fake",
  tools: [],
  system: "",
  messages: [],
  signal: new AbortController().signal,
  cache: false,
};
async function drain(events: AsyncIterable<unknown>) {
  for await (const _ of events) {
  }
}

test("last physical attempt is exclusive even on retry", async () => {
  using db = new Database(":memory:");
  const budget = createBudget(db, { now: () => 0, sleep: async () => {} });
  const fake = new FakeProvider([[new ProviderError("retry", "network")], FakeProvider.text("ok")]);
  const provider = budget.provider(new GatedProvider(fake, new RateGate(null)), req);
  await Promise.allSettled([1, 2, 3].map(() => drain(provider.stream(message))));
  const rows = db.query("SELECT id FROM automation_spend").all() as { id: string }[];
  for (const { id } of rows) {
    budget.settle(id, emptyUsage());
    budget.settle(id, { ...emptyUsage(), input: 100 });
  }
  expect([
    rows.length,
    fake.requests.length,
    db.query("SELECT id FROM automation_spend WHERE tokens=100").all().length,
  ]).toEqual([1, 1, 0]);
});
test("three physical calls total across gate, retry and restart", async () => {
  using db = new Database(":memory:");
  let now = 0;
  const deps = {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
  };
  const gate = new RateGate(null, { clock: () => now / 1000, sleep: deps.sleep });
  const fake = new FakeProvider(
    Array.from({ length: 5 }, () => [new ProviderError("retry", "rate_limit", 429, 2)]),
  );
  for (let i = 0; i < 2; i++) {
    const p = createBudget(db, deps).provider(new GatedProvider(fake, gate), {
      ...req,
      limits: {},
    });
    await expect(drain(p.stream(message))).rejects.toThrow();
  }
  expect(fake.requests.length).toBe(3);
  expect(now).toBeGreaterThanOrEqual(4000);
});
test("unknown price, durable pending, calendar boundary, chat and sliding limits", () => {
  using db = new Database(":memory:");
  const b = createBudget(db);
  expect(b.reserve({ ...req, limits: { run: { usd: 1 } } }, 0)).toMatchObject({ reason: "price" });
  const day = { ...req, limits: { day: { tokens: 20 } } };
  const a = b.reserve(day, 0);
  if (!("id" in a)) throw Error();
  b.settle(a.id, null);
  expect(createBudget(db).reserve({ ...day, runId: "next" }, 1)).toMatchObject({ until: 86400000 });
  expect(b.reserve({ ...req, automationId: null, limits: { hour: 1 } }, 60001)).toMatchObject({
    until: 3600000,
  });
  expect(b.reserve(day, 86400000)).toHaveProperty("id");
});
test("manual chat takes priority over queued background", async () => {
  using db = new Database(":memory:");
  const b = createBudget(db, { now: () => 1 });
  const fake = new FakeProvider([FakeProvider.text("ok")]);
  await Promise.allSettled(
    [req, { ...req, automationId: null }].map((r) =>
      drain(b.provider(fake, r).stream({ ...message, system: r.automationId ?? "chat" })),
    ),
  );
  expect(fake.requests[0]?.system).toBe("chat");
});
test("chat uses connection window without charging automation, run and block settle actual", async () => {
  using db = new Database(":memory:");
  const gate = new RateGate(null),
    b = createBudget(db, { gate, now: () => 1 });
  const fake = new FakeProvider([FakeProvider.text("ok")]);
  const unbind = b.bindChat(() => ({ connection: "c", limits: { minute: 1 } }));
  await drain(new GatedProvider(fake, gate).stream(message));
  expect(b.reserve(req, 1)).toMatchObject({ reason: "minute" });
  unbind();
  const r = {
    ...req,
    limits: { block: { tokens: 30 }, run: { tokens: 31 }, month: { tokens: 32 } },
  };
  const first = b.reserve(r, 1);
  if (!("id" in first)) throw Error();
  b.settle(first.id, { ...emptyUsage(), input: 12 });
  expect(b.reserve(r, 1)).toMatchObject({ reason: "block" });
  expect(b.reserve({ ...r, nodeId: "other" }, 1)).toMatchObject({ reason: "run" });
  expect(b.reserve({ ...r, runId: "other" }, 1)).toHaveProperty("id");
  expect(b.reserve({ ...r, runId: "third" }, 2)).toMatchObject({ reason: "month" });
});
