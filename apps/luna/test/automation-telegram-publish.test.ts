import { afterAll, expect, spyOn, test } from "bun:test";
import { LunaClient } from "@luna/client";
import { type ToolContext, toAbsPath } from "@luna/core";
import { AutomationVersion } from "@luna/protocol";
import { type ChannelReply, handleAutomation } from "../src/channels/automations.ts";
import { ChannelRoutes } from "../src/channels/routes.ts";
import { automationTools } from "../src/extensions/automations.ts";
import { shutdown } from "../src/server/app.ts";
import { reviewOf } from "../src/server/automation/suggestions.ts";
import { automationMenu } from "../src/tui/management/automations.ts";
import type { Host } from "../src/tui/management/host.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

const { tmp, env } = makeEnv();
const app = makeApp({ ...env, LUNA_AUTOMATIONS_V1: "1" });
afterAll(async () => {
  await shutdown(app);
  cleanup(tmp);
});
async function fixture(name: string, text = "Готово", target = "telegram") {
  const binding = crypto.randomUUID().replaceAll("-", "").padEnd(48, "a");
  const { state } = app;
  const root = toAbsPath(tmp);
  const routes = new ChannelRoutes(state);
  routes.init(binding);
  routes.configure(binding, [{ path: root, access: "edit", chats: true }]);
  routes.setControl(binding, "ask");
  Object.assign(state.channels.delivery, {
    resolve: (id: string, dir: string, shared: boolean) =>
      routes.destination(binding, id, dir, shared),
    historyVersion: (address: { version: string }) =>
      routes.grants(binding).find((g) => g.version === address.version)?.chatVersion,
  });
  const { id: sessionId, session } = await state.runtimes.get(name, root);
  const scopeFor = (id: string) => {
    const info = state.log.info(id);
    return info ? routes.scope(binding, info) : null;
  };
  const selected = scopeFor(sessionId);
  const api = state.automations;
  if (!selected || !api) throw Error("fixture");
  const scope = selected;
  const content = AutomationVersion.parse({
    schemaVersion: 1,
    settings: {},
    permissions: [],
    dependencies: [],
    graph: {
      nodes: [
        { nodeId: "start", type: "manual", version: 1, config: {}, inputs: {} },
        {
          nodeId: "out",
          type: "notify",
          version: 1,
          config: { target, text },
          inputs: {},
        },
      ],
      edges: [{ from: { nodeId: "start" }, to: { nodeId: "out" } }],
    },
  });
  const ctx = { state, sessionId, allowed: () => true };
  const channel = {
    ...ctx,
    scope,
    scopeFor,
    routes,
    binding,
    control: "ask" as const,
    command: "/automations",
    arg: "",
    reply() {},
  };
  const draft = api.save(sessionId, {
    title: "Сводка",
    content,
    baseVersion: 0,
    expectedRevision: 0,
    expectedDraftRevision: 0,
    requestId: crypto.randomUUID(),
  });
  const validation = api.validate(sessionId, draft.draftId, reviewOf(draft));
  const revision = validation.telegram?.revision;
  // Получатель из раскрытого блока отсутствует в исходном графе.
  if (validation.telegram) validation.telegram.recipients.push("nested");
  const validate = spyOn(api, "validate").mockImplementation(() => structuredClone(validation));
  const publish = spyOn(api, "publish");
  const click = (menu: ChannelReply, label: string) => {
    const arg = menu.buttons.find((b) => b.label.includes(label))?.data.split(" ")[1];
    if (!arg) throw Error(menu.text);
    return handleAutomation(channel, { arg });
  };
  return {
    ctx,
    session,
    api,
    draft,
    validation,
    revision,
    publish,
    click,
    open: async () => click(await handleAutomation(channel, { arg: "" }), "Сводка"),
    change() {
      if (!validation.telegram) throw Error("no binding");
      validation.telegram.revision = "b".repeat(64);
    },
    [Symbol.dispose]() {
      validate.mockRestore();
      publish.mockRestore();
    },
  };
}

for (const stale of [false, true]) {
  test(`подтверждение инструмента · смена привязки ${stale}`, async () => {
    using f = await fixture(`tool${stale}`);
    const tool = automationTools(f.ctx, f.session).find((t) => t.name === "propose_automation");
    if (!tool?.reviewOperation) throw Error("tool");
    const args = { action: "publish", automationId: f.draft.automationId };
    const review = await tool.reviewOperation(f.session, args);
    expect(review.description).toContain("Telegram · chat, nested");
    if (stale) f.change();
    await tool.invoke(
      {
        session: f.session,
        sessionId: f.ctx.sessionId,
        callId: "publish",
        signal: new AbortController().signal,
        operationRevision: review.revision,
      } as ToolContext,
      args,
    );
    expect(f.publish).toHaveBeenCalledTimes(stale ? 0 : 1);
    if (!stale) expect(f.publish.mock.calls[0]?.[2].telegramRevision).toBe(f.revision);
    expect(f.api.get(f.ctx.sessionId, f.draft.automationId).definition.currentVersion).toBe(
      stale ? 0 : 1,
    );
  });
  test(`кнопка Telegram · смена привязки ${stale}`, async () => {
    using f = await fixture(`channel${stale}`);
    const menu = await f.open();
    expect(menu.text).toContain("Telegram · chat, nested");
    if (stale) f.change();
    const result = await f.click(menu, "Включить");
    expect(result.text).toContain(stale ? "устарел" : "включена");
    expect(f.publish).toHaveBeenCalledTimes(stale ? 0 : 1);
    if (!stale) expect(f.publish.mock.calls[0]?.[2].telegramRevision).toBe(f.revision);
  });
}
test("Telegram не позволяет подтвердить неполную карточку", async () => {
  using f = await fixture("long", "а".repeat(1400));
  const menu = await f.open();
  expect(menu.text).toContain("Desktop");
  expect(menu.buttons.some((b) => b.label.includes("Включить"))).toBe(false);
});
test("обычная публикация обходится без telegramRevision", async () => {
  using f = await fixture("normal", "Готово", "chat");
  expect((await f.click(await f.open(), "Включить")).text).toContain("включена");
  expect(f.publish.mock.calls[0]?.[2]).not.toHaveProperty("telegramRevision");
});
test("TUI отправляет показанную ревизию один раз при конфликте", async () => {
  using f = await fixture("tui");
  const { sessionId } = f.ctx;
  const { automationId } = f.draft;
  const calls: unknown[] = [];
  const client = new LunaClient({
    baseUrl: "http://localhost",
    token: "fake",
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/automations")) return Response.json(f.api.list(sessionId));
      if (path.endsWith("/validate")) return Response.json(f.validation);
      if (path.endsWith("/publish")) {
        calls.push(JSON.parse(String(init.body)));
        return Response.json({ error: "invalid_telegram" }, { status: 409 });
      }
      return Response.json(f.api.get(sessionId, automationId));
    },
  });
  const choices = [`id:${automationId}`, "publish"];
  const screens: string[] = [];
  const host: Host = {
    env,
    workdir: tmp,
    offline: true,
    closed: true,
    async input() {
      return null;
    },
    async secret() {
      return false;
    },
    open() {},
    async command() {
      throw Error("unexpected command");
    },
    async refresh() {},
    setOffline() {},
    setChannels() {},
    client,
    sessionId,
    pick: async () => choices.shift() ?? null,
    review: async (title: string, body: string, action?: string) => {
      screens.push(title, body);
      if (action) f.change();
      return !!action;
    },
    notice: (text: string) => screens.push(text),
  };
  await automationMenu(host, sessionId);
  expect(screens.join("\n")).toContain("Telegram · chat, nested");
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({
    ...reviewOf(f.draft),
    telegramRevision: f.revision,
    confirmed: true,
  });
  expect(screens).toContain("Данные изменились");
});
