import { afterAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { LunaClient } from "@luna/client";
import { toAbsPath } from "@luna/core";
import { AutomationVersion } from "@luna/protocol";
import { configPath } from "../src/config/config.ts";
import { shutdown } from "../src/server/app.ts";
import { reviewOf } from "../src/server/automation/suggestions.ts";
import { cleanup, makeApp, makeEnv, until } from "./support/server.ts";

const { tmp, env } = makeEnv();
mkdirSync(dirname(configPath(env)), { recursive: true });
writeFileSync(configPath(env), "[network]\noffline=true\n");
const app = makeApp({ ...env, LUNA_AUTOMATIONS_V1: "1" });
afterAll(async () => {
  await shutdown(app);
  cleanup(tmp);
});
const enabled = app.state.automations;
if (!enabled) throw Error("automations disabled");
const api = enabled;
const sid = (await app.state.runtimes.get("inbound", toAbsPath(tmp))).id;

test("В режиме без интернета каталог различает локальные блоки и недоступные подключения", async () => {
  const client = new LunaClient({
    baseUrl: "http://local",
    token: "t",
    fetch: async (url, init) => app.fetch(new Request(url, init)),
  });
  try {
    const cards = await client.automations(sid).catalog();
    const find = (type: string) => cards.find((c) => c.type === type);
    for (const type of ["request", "web", "rss"]) expect(find(type)?.unavailable).toContain("Сеть");
    expect(find("signal")?.telegramUnavailable).toBe(true);
    expect(find("form")?.unavailable).toBeUndefined();
    expect(find("records")?.unavailable).toBeUndefined();
    expect(find("model")).toBeUndefined();
    expect(find("ai")?.setup).toContain("модель");
  } finally {
    client.close();
  }
});
function publish(type: "webhook" | "form", fields = "name,amount") {
  const content = AutomationVersion.parse({
    schemaVersion: 1,
    settings: {},
    permissions: [],
    dependencies: [],
    graph: {
      nodes: [
        {
          nodeId: "start",
          type,
          label: "Заказ <img>",
          version: 1,
          config: type === "form" ? { fields } : {},
          inputs: {},
        },
        {
          nodeId: "finish",
          type: "transform",
          version: 1,
          config: {},
          inputs: { amount: { kind: "field", nodeId: "start", field: "amount" } },
        },
      ],
      edges: [{ from: { nodeId: "start" }, to: { nodeId: "finish" } }],
    },
  });
  const draft = api.save(sid, {
    title: "Заказы",
    content,
    expectedRevision: 0,
    baseVersion: 0,
    expectedDraftRevision: 0,
    requestId: crypto.randomUUID(),
  });
  api.publish(sid, draft.draftId, {
    ...reviewOf(draft),
    confirmed: true,
    requestId: crypto.randomUUID(),
  });
  return draft.automationId;
}
const post = (url: string, payload: unknown, origin?: string) =>
  fetch(url, {
    method: "POST",
    body: JSON.stringify(payload),
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": "order-42",
      ...(origin ? { Origin: origin } : {}),
    },
  });
test("loopback offline webhook deduplicates concurrent deliveries, rejects references, old grants and cross-origin requests", async () => {
  const id = publish("webhook");
  const link = (action: "status" | "rotate" | "revoke") =>
    api.intake.manage(sid, id, "start", 1, action);
  expect(link("status").enabled).toBe(false);
  const url = link("rotate").url;
  if (!url) throw Error("missing url");
  expect(link("status").enabled).toBe(true);
  expect((await post(url, { amount: 20 }, "https://example.org")).status).toBe(404);
  expect((await post(url, { a: { kind: "file", ref: "x", version: 2 } })).status).toBe(422);
  expect((await post(url, { token: "unused" })).status).toBe(422);
  expect(
    (await Promise.all([post(url, { amount: 20 }), post(url, { amount: 20 })]))
      .map((r) => r.status)
      .sort(),
  ).toEqual([200, 202]);
  await until(() => api.execution.history(sid, id)[0]?.finishedAt != null);
  expect(api.execution.history(sid, id)[0]?.status).toBe("ok");
  expect(api.execution.history(sid, id)).toHaveLength(1);
  link("rotate");
  expect((await post(url, { amount: 50 })).status).toBe(404);
  expect(link("revoke").enabled).toBe(false);
});
test("form escapes markup, enforces schema and accepts one submission", async () => {
  const id = publish("form");
  const url = api.intake.manage(sid, id, "start", 1, "rotate").url;
  if (!url) throw Error("missing url");
  const page = await (await fetch(url)).text();
  expect(page).toContain("&lt;img&gt;");
  const submissionId = page.match(/name="submissionId" value="([^"]+)"/)?.[1] ?? "";
  expect(submissionId).toHaveLength(36);
  const send = (amount: string) =>
    fetch(url, {
      method: "POST",
      body: new URLSearchParams({ submissionId, name: "Нина", amount }),
    });
  expect((await send("")).status).toBe(422);
  expect((await send("17")).status).toBe(200);
  expect((await send("17")).status).toBe(200);
  await until(() => api.execution.history(sid, id)[0]?.finishedAt != null);
  expect(api.execution.history(sid, id)[0]?.status).toBe("ok");
  expect(api.execution.history(sid, id)).toHaveLength(1);
  expect(() => publish("form", "name,__proto__")).toThrow();
});
