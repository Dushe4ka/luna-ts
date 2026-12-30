import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import * as core from "@luna/core";
import type { AutomationCard } from "@luna/protocol";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import { reviewOf } from "../src/server/automation/suggestions.ts";
import { cleanup, type Env, makeApp, makeEnv, seed, until } from "./support/server.ts";

const headers = { Authorization: "Bearer t" };
const built: string[] = [];
let tmp: string, env: Env, app: LunaApp;

function observe() {
  return {
    catalog: spyOn(core, "automationCatalog"),
    network: spyOn(globalThis, "fetch").mockRejectedValue(Error("Сеть запрещена")),
  };
}
let calls: ReturnType<typeof observe>;

beforeEach(() => {
  ({ tmp, env } = makeEnv("lazy-catalog-"));
  env.LUNA_PLUGIN_MODE = "local";
  built.length = 0;
  calls = observe();
  app = makeApp({ ...env }, { built });
});

afterEach(async () => {
  try {
    await shutdown(app);
    expect(calls.network).not.toHaveBeenCalled();
    expect(built).toEqual([]);
  } finally {
    calls.catalog.mockRestore();
    calls.network.mockRestore();
    cleanup(tmp);
  }
});

function service() {
  const api = app.state.automations;
  if (!api) throw Error("Автоматизации выключены");
  return api;
}

test("пустой профиль и обычный планировщик не собирают каталог", async () => {
  const { state } = app;
  state.planner.start(state);
  const count = await app.request("/planner/count?features=1", { headers });
  expect(await count.json()).toEqual({ count: 0, automationsV1: true });
  const legacy = await app.request("/planner", { headers });
  expect(await legacy.json()).toEqual({ tasks: [], history: [] });
  const modern = await app.request("/planner?features=1", { headers });
  expect(await modern.json()).toEqual({ tasks: [], history: [], automationsV1: true });
  state.planner.tick(state, Date.now());
  await service().stop();
  expect(calls.catalog).not.toHaveBeenCalled();
});

async function cards(sid: string) {
  const response = await app.request(`/sessions/${sid}/automations/catalog`, { headers });
  expect(response.status).toBe(200);
  const { items } = (await response.json()) as { items: AutomationCard[] };
  return items;
}

test("повторное чтение карточек использует каталог экземпляра", async () => {
  const api = service();
  const sid = seed(app.state.log, tmp, "Каталог");
  expect(app.state.environment.publicNetwork).toBeFalse();
  expect(calls.catalog).not.toHaveBeenCalled();
  const items = await cards(sid);
  expect(items.find((c) => c.type === "web")?.unavailable).toContain("Сеть отключена");
  expect(items.some((c) => c.type === "model")).toBeFalse();
  const first = api.catalog;
  expect(first.has("model@1")).toBeTrue();
  expect(api.cards().some((c) => c.type === "manual")).toBeTrue();
  expect(api.catalog).toBe(first);
  expect(calls.catalog).toHaveBeenCalledTimes(1);
});

function saveReminder() {
  const api = service();
  const sid = seed(app.state.log, tmp, "Напоминание");
  return api.save(sid, {
    title: "Напоминание",
    requestId: "draft",
    expectedRevision: 0,
    expectedDraftRevision: 0,
    baseVersion: 0,
    content: {
      schemaVersion: 1,
      settings: {},
      dependencies: [],
      permissions: [],
      graph: {
        nodes: [
          { nodeId: "start", type: "delay", version: 1, config: { seconds: 60 }, inputs: {} },
          {
            nodeId: "message",
            type: "notify",
            version: 1,
            config: { target: "chat", text: "Готово" },
            inputs: {},
          },
        ],
        edges: [{ from: { nodeId: "start", port: "out" }, to: { nodeId: "message", port: "in" } }],
      },
    },
  });
}

test("профиль с черновиком собирает каталог только по запросу и не опрашивает внутренний адрес", async () => {
  const { sessionId, automationId, draftId } = saveReminder();
  await shutdown(app);
  calls.catalog.mockClear();

  const policy = join(tmp, "policy.json");
  const targets = { result: ["https://office.test/reports"] };
  writeFileSync(policy, JSON.stringify({ mode: "intranet", targets }));
  app = makeApp(
    { ...env, LUNA_PLUGIN_MODE: "intranet", LUNA_PLUGIN_POLICY_FILE: policy },
    { built },
  );
  expect(app.state.environment.publicNetwork).toBeFalse();
  expect(service().get(sessionId, automationId).draft?.draftId).toBe(draftId);
  expect(calls.catalog).not.toHaveBeenCalled();
  const items = await cards(sessionId);
  expect(items.find((c) => c.type === "request")?.setup).toContain("внутреннее подключение");
  expect(items.find((c) => c.type === "rss")?.unavailable).toContain("Сеть отключена");
  expect(calls.catalog).toHaveBeenCalledTimes(1);
});

test("после рестарта опубликованная схема запускается без обращения клиента к каталогу", async () => {
  const api = service();
  const draft = saveReminder();
  const sid = draft.sessionId;
  api.publish(sid, draft.draftId, { ...reviewOf(draft), requestId: "publish", confirmed: true });
  const first = api.catalog;
  expect(api.execution.catalogFor(draft.content)).toBe(first);
  expect(calls.catalog).toHaveBeenCalledTimes(1);
  await shutdown(app);

  app = makeApp({ ...env }, { built });
  const { state } = app;
  expect(calls.catalog).toHaveBeenCalledTimes(2);
  state.planner.start(state);
  state.planner.tick(state, Date.now() + 61_000);
  const notices = () => state.log.records(sid).filter((r) => r.type === "luna_notice");
  await until(() => notices().length > 0);
  expect(notices().map((event) => event.payload.text)).toEqual(["Готово"]);
  expect(service().execution.history(sid, draft.automationId)).toMatchObject([
    { status: "ok", version: 1 },
  ]);
  expect(service().catalog).not.toBe(first);
  expect(calls.catalog).toHaveBeenCalledTimes(2);
});

test.each(["0", "", "invalid"])(
  "при явном отключении или неверном флаге планировщик работает без D9.4 %#",
  async (flag) => {
    await shutdown(app);
    app = makeApp({ ...env, LUNA_AUTOMATIONS_V1: flag }, { built });
    expect(app.state.automations).toBeUndefined();
    const count = await app.request("/planner/count?features=1", { headers });
    expect(await count.json()).toEqual({ count: 0, automationsV1: false });
    const list = await app.request("/planner?features=1", { headers });
    expect(await list.json()).toEqual({ tasks: [], history: [], automationsV1: false });
    expect(calls.catalog).not.toHaveBeenCalled();
  },
);
