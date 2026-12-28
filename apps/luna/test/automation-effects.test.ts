import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { AutomationEffects } from "@luna/core";
import { type AutomationAction, AutomationDelivery } from "../src/server/automation/effects.ts";

const databases: Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});
const effect: AutomationAction = {
  sessionId: "s",
  automationId: "graph",
  version: 2,
  runId: "r",
  itemId: "i",
  stepId: "notify",
  continuation: "left/1",
  recipient: "telegram:owner",
  payload: "Пора проверить отчёт",
};
function setup() {
  const db = new Database(":memory:");
  databases.push(db);
  const store = new AutomationEffects(db);
  let active = true;
  const deliveries: string[] = [];
  const service = new AutomationDelivery(store, {
    current: () => active,
    send: async (action) => {
      deliveries.push(action.recipient);
      if (action.recipient === "telegram:owner") throw new Error("lost response");
      return "confirmed";
    },
  });
  return {
    store,
    service,
    deliveries,
    stop: () => {
      active = false;
    },
  };
}
test("indeterminate send to Telegram does not suppress an independent local receipt", async () => {
  const { service, deliveries, stop } = setup();
  const uncertain = await service.submit(effect);
  const local = { ...effect, recipient: "local" };
  await service.submit(local);
  await service.submit(local);
  await service.submit(effect);
  stop();
  await expect(service.submit({ ...effect, recipient: "changed" })).rejects.toThrow("revoked");
  expect([
    deliveries.filter((x) => x.startsWith("telegram")).length,
    deliveries.filter((x) => x === "local").length,
    uncertain.state,
  ]).toEqual([1, 1, "unknown"]);
});
test("owner decision preserves unknown receipt, excludes simultaneous retry, never resends", async () => {
  for (const answer of ["verified", "abandon"] as const) {
    const { service, store, deliveries } = setup();
    const receipt = await service.submit(effect);
    expect(service.resolveUnknown(receipt, answer, "s")).toBe(true);
    expect(service.resolveUnknown(receipt, "retry", "s")).toBe(false);
    expect(store.read(receipt.key)).toMatchObject({ state: "unknown", decision: answer });
    await service.submit(effect);
    expect(deliveries).toHaveLength(1);
  }
});
test("per-arrival fan-in has two independent effects, all/first have one", async () => {
  const counts: number[] = [];
  for (const continuation of [
    ["join", "join"],
    ["winner", "winner"],
    ["left", "right"],
  ]) {
    const { service, deliveries } = setup();
    await Promise.all(
      continuation.map((id) => service.submit({ ...effect, recipient: "chat", continuation: id })),
    );
    counts.push(deliveries.length);
  }
  expect(counts).toEqual([1, 1, 2]);
});
test("acknowledgement arriving after revocation cannot become confirmed", async () => {
  const { service, deliveries, stop } = setup();
  const attempt = service.submit({ ...effect, recipient: "chat" });
  stop();
  expect((await attempt).state).toBe("unknown");
  expect(deliveries).toEqual(["chat"]);
});
test("do not send while an outer transaction could rewind the receipt", async () => {
  const { service, deliveries } = setup();
  const db = databases[0];
  if (!db) throw Error("db");
  const request = db.transaction(() => service.submit(effect))();
  await expect(request).rejects.toThrow("uncommitted_effect");
  expect(deliveries).toEqual([]);
  await service.submit(effect);
  expect(deliveries).toHaveLength(1);
});
