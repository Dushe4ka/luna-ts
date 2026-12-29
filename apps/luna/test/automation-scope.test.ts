import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LunaClient } from "@luna/client";
import { isConversation, toAbsPath } from "@luna/core";
import { AutomationVersion, userMessage } from "@luna/protocol";
import { dynamicCards } from "../src/server/automation/catalog.ts";
import { automationChatRecipient } from "../src/server/automation/scope.ts";
import { pluginCatalogContext } from "../src/server/plugins.ts";
import { makeTrustCheck } from "../src/server/trust.ts";
import { mainRef, notes, seed } from "./support/plugin-runtime.ts";
import { cleanup, type Env, makeApp, makeEnv, type Served, serve } from "./support/server.ts";

let tmp: string, env: Env, app: ReturnType<typeof makeApp>, server: Served, client: LunaClient;
const built: string[] = [];
function start() {
  app = makeApp(env, { trustCheck: makeTrustCheck(env), built });
  server = serve(app);
  client = new LunaClient({ baseUrl: server.base, token: "t" });
}
beforeEach(() => {
  ({ tmp, env } = makeEnv("automation-scope-"));
  env.LUNA_AUTOMATIONS_V1 = "1";
  env.LUNA_PLUGIN_MODE = "local";
  built.length = 0;
  start();
});
afterEach(async () => {
  await server.close();
  cleanup(tmp);
});

const personal = { kind: "personal" } as const;
const input = {
  requestId: "create",
  expectedRevision: 0,
  expectedDraftRevision: 0,
  baseVersion: 0,
  title: "Локальная сводка",
  content: AutomationVersion.parse({
    schemaVersion: 1,
    settings: {},
    permissions: [],
    dependencies: [],
    graph: {
      nodes: [
        { type: "manual", nodeId: "start", version: 1, config: {}, inputs: {} },
        { type: "log", nodeId: "result", version: 1, config: { text: "Готово" }, inputs: {} },
      ],
      edges: [{ from: { nodeId: "start" }, to: { nodeId: "result" } }],
    },
  }),
};

async function project(name: string) {
  const path = join(tmp, name);
  mkdirSync(path);
  const { workdir } = await client.addProject(path);
  return { kind: "project" as const, workdir };
}

test("личная область переживает перезапуск, выполняется офлайн и не создаёт чатов", async () => {
  const scope = await client.automationScope(personal);
  const { sessionId, workdir } = scope;
  expect(scope.legacy).toEqual([]);
  expect(await client.automationScope(personal)).toEqual(scope);
  expect(app.state.environment.localOnly).toBe(true);
  const api = client.automations(sessionId);
  const d = await api.createDraft(input);
  await api.publish(d.draftId, {
    automationId: d.automationId,
    baseVersion: 0,
    expectedRevision: d.definitionRevision,
    expectedDraftRevision: d.revision,
    requestId: "publish",
    confirmed: true,
  });
  await server.close();
  start();
  expect(await client.automationScope(personal)).toEqual(scope);
  const reopened = client.automations(sessionId);
  await reopened.action(d.automationId, { action: "run", expectedRevision: 2, requestId: "run" });
  for (let n = 0; n < 10; n++) await new Promise<void>((done) => setImmediate(done));
  expect(await reopened.runs(d.automationId)).toMatchObject([{ status: "ok" }]);
  expect(await client.listSessions(workdir)).toEqual([]);
  expect(await (await server.fetch("/sessions?all=1")).json()).toEqual({ sessions: [] });
  expect(app.state.log.list()).toEqual([]);
  expect(app.state.status.snapshot()).toEqual([]);
  expect(app.state.log.records(sessionId)).toEqual([]);
  expect(app.state.runtimes.all()).toHaveLength(0);
  expect(built).toEqual([]);
  expect(app.state.log.prune(-1)).toBe(0);
  const info = app.state.log.info(sessionId);
  expect(info && isConversation(info)).toBe(false);
  expect(info?.meta).toMatchObject({ kind: "automation", access: "ask" });
});

test("смена и удаление обычного чата не меняют область проекта или её черновик", async () => {
  const target = await project("отчёты");
  const a = await client.createSession(target.workdir);
  await client.renameSession(a, "Старое поручение");
  const old = await client.automations(a).createDraft(input);
  const scope = await client.automationScope(target);
  expect(scope.legacy).toEqual([{ sessionId: a, title: "Старое поручение" }]);
  const api = client.automations(scope.sessionId);
  expect((await api.snapshot()).items).toEqual([]);
  const draft = await api.createDraft(input);
  expect(draft.sessionId).not.toBe(a);
  const b = await client.createSession(target.workdir);
  await client.deleteSession(b);
  expect(await client.automationScope(target)).toEqual(scope);
  expect((await client.automations(a).details(old.automationId)).draft).toEqual(old);
  await client.deleteSession(a);
  expect(await client.automationScope(target)).toEqual({ ...scope, legacy: [] });
  expect((await api.details(draft.automationId)).draft).toEqual(draft);
  expect(app.state.log.list()).toHaveLength(0);
});

test("адресат выбирается явно в своей области и перепроверяется после удаления", async () => {
  const target = await project("таблицы");
  const { sessionId } = await client.automationScope(target);
  const chat = await client.createSession(target.workdir);
  const other = await client.createPersonalSession();
  for (const id of [chat, other.id])
    app.state.log.append(id, "user", { message: userMessage("задача") });
  const { items } = await client.automationRecipients(sessionId);
  expect(items).toHaveLength(1);
  const recipient = items[0]?.recipient;
  expect(automationChatRecipient(app.state, sessionId, undefined)).toBeNull();
  expect(automationChatRecipient(app.state, sessionId, recipient)?.id).toBe(chat);
  expect(automationChatRecipient(app.state, chat, undefined)?.id).toBe(chat);
  expect(
    automationChatRecipient(app.state, sessionId, { kind: "recipient", ref: `chat_${other.id}` }),
  ).toBeNull();
  await client.deleteSession(chat);
  expect(automationChatRecipient(app.state, sessionId, recipient)).toBeNull();
  expect((await client.automationRecipients(sessionId)).items).toEqual([]);
});

test("публикация из области закрепляет получателя, доставка идёт только в выбранный чат", async () => {
  const target = await project("заказы");
  const { sessionId } = await client.automationScope(target);
  const selected = await client.createSession(target.workdir);
  const other = await client.createSession(target.workdir);
  const privateChat = await client.createPersonalSession();
  const { log } = app.state;
  for (const id of [selected, other, privateChat.id])
    log.append(id, "user", { message: userMessage("Начало") });
  await client.renameSession(selected, "Отчёты");
  const { items } = await client.automationRecipients(sessionId);
  const recipient = items.find((item) => item.title === "Отчёты")?.recipient;
  const personalScope = await client.automationScope(personal);
  const foreign = (await client.automationRecipients(personalScope.sessionId)).items[0]?.recipient;
  if (!recipient || !foreign) throw Error("Нет получателей");
  const api = client.automations(sessionId);
  async function notification(requestId: string, address?: typeof recipient) {
    const content = structuredClone(input.content);
    content.graph.nodes[1] = {
      nodeId: "result",
      type: "notify",
      version: 1,
      inputs: {},
      config: { target: "chat", text: "Принят заказ", ...(address && { recipient: address }) },
    };
    const d = await api.createDraft({ ...input, requestId, content });
    const cmd = {
      automationId: d.automationId,
      expectedRevision: d.definitionRevision,
      baseVersion: 0,
      expectedDraftRevision: d.revision,
      requestId: `publish-${requestId}`,
      confirmed: true as const,
    };
    return api.publish(d.draftId, cmd);
  }
  await expect(notification("unbound")).rejects.toMatchObject({ status: 422 });
  await expect(notification("foreign", foreign)).rejects.toMatchObject({ status: 422 });
  const { automationId, revision } = await notification("selected", recipient);
  expect(log.automations().grant(sessionId, automationId, 1)?.permissions).toEqual([
    { kind: "notify", recipient },
  ]);
  const run = async (requestId: string) => {
    await api.action(automationId, { action: "run", expectedRevision: revision, requestId });
    for (let n = 0; n < 5; n++) await new Promise<void>((done) => setImmediate(done));
  };
  await run("once");
  await run("once");
  const notices = (id: string) => log.records(id).filter((r) => r.type === "luna_notice");
  expect(notices(selected)).toMatchObject([{ payload: { text: "Принят заказ" } }]);
  expect(await api.runs(automationId)).toMatchObject([{ status: "ok" }]);
  await client.deleteSession(selected);
  await run("after-delete");
  expect((await api.runs(automationId)).some((r) => r.status === "failed")).toBe(true);
  expect(log.info(selected)).toBeNull();
  for (const id of [sessionId, privateChat.id, other]) expect(notices(id)).toEqual([]);
  expect((await api.details(automationId)).definition.sessionId).toBe(sessionId);
  expect(built).toEqual([]);
});

test("область недоступна как чат и не получает доступ к другой папке", async () => {
  const target = await project("выбранная");
  const { sessionId } = await client.automationScope(target);
  const other = await client.automationScope(await project("соседняя"));
  const draft = await client.automations(sessionId).createDraft(input);
  expect(other.sessionId).not.toBe(sessionId);
  expect((await client.automations(other.sessionId).snapshot()).items).toEqual([]);
  await expect(
    client.automations(other.sessionId).details(draft.automationId),
  ).rejects.toMatchObject({ status: 404 });
  for (const [method, path] of [
    ["DELETE", ""],
    ["PATCH", ""],
    ["POST", "/messages"],
    ["GET", "/messages"],
    ["GET", "/state"],
    ["POST", "/command"],
    ["GET", "/queue"],
    ["GET", "/plugins"],
  ] as const) {
    const response = await server.fetch(`/sessions/${sessionId}${path}`, { method });
    expect(response.status).toBe(404);
  }
  await client.removeProject(target.workdir);
  await expect(client.automationScope(target)).rejects.toMatchObject({ status: 403 });
  await expect(client.automations(sessionId).snapshot()).rejects.toMatchObject({ status: 404 });
  expect(app.state.log.list()).toEqual([]);
});

test("после подмены корня ссылкой на другой доверенный проект доступ закрыт", async () => {
  const target = await project("проект");
  const second = await project("второй");
  const scope = await client.automationScope(target);
  renameSync(target.workdir, join(tmp, "прежний"));
  symlinkSync(second.workdir, target.workdir, "junction");
  await expect(client.automationScope(target)).rejects.toMatchObject({ status: 403 });
  await expect(client.automations(scope.sessionId).snapshot()).rejects.toMatchObject({
    status: 404,
  });
});

test("каталог области видит только свои плагины и MCP, не подключаясь к ним", async () => {
  const { workdir, sessionId } = await client.automationScope(await project("каталог"));
  const profile = await client.automationScope(personal);
  const marker = join(tmp, "mcp-started");
  mkdirSync(join(workdir, ".luna"), { recursive: true });
  writeFileSync(
    join(workdir, ".luna", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        scope_echo: {
          command: process.execPath,
          args: [
            join(import.meta.dir, "../../../packages/core/test/fixtures/mcp-echo-server.ts"),
            `--pid-file=${marker}`,
          ],
        },
      },
    }),
  );
  await seed({ root: workdir, env, sessionId }, [mainRef], [notes], 1, true);
  const titles = async (id: string) => (await client.automations(id).catalog()).map((c) => c.title);
  const catalog = await titles(sessionId);
  expect(catalog).toContain("scope_echo");
  expect(catalog).toContain("Reports0 · notes");
  const mine = await titles(profile.sessionId);
  expect(mine).not.toContain("scope_echo");
  expect(mine).not.toContain("Reports0 · notes");
  expect(existsSync(marker)).toBe(false);
  expect(built).toEqual([]);
  const forged = app.state.log.create(toAbsPath(workdir), {
    id: `auto_${"a".repeat(64)}`,
    meta: { kind: "automation", scope: "project" },
  });
  const child = app.state.log.create(toAbsPath(workdir), { meta: { kind: "subagent" } });
  for (const id of [forged, child]) {
    expect(pluginCatalogContext(app.state, id)).toBeNull();
    expect(dynamicCards(app.state, id)).toEqual([]);
  }
  await client.removeProject(workdir);
  expect(pluginCatalogContext(app.state, sessionId)).toBeNull();
  expect(dynamicCards(app.state, sessionId)).toEqual([]);
  await expect(titles(sessionId)).rejects.toMatchObject({ status: 404 });
});

test("авторизация, флаг D9.4 и доверие обязательны, подмена владельца запрещена", async () => {
  const post = (json: unknown) => server.fetch("/automation-scopes", { method: "POST", json });
  expect((await fetch(`${server.base}/automation-scopes`, { method: "POST" })).status).toBe(401);
  expect((await post({ ...personal, ownerId: "x" })).status).toBe(400);
  expect((await post({ ...personal, workdir: tmp })).status).toBe(400);
  expect((await post({ kind: "project", workdir: tmp })).status).toBe(403);
  const scope = await client.automationScope(personal);
  await server.close();
  delete env.LUNA_AUTOMATIONS_V1;
  start();
  expect((await post(personal)).status).toBe(404);
  expect((await server.fetch(`/sessions/${scope.sessionId}/messages`)).status).toBe(404);
  expect((await server.fetch(`/sessions/${scope.sessionId}/automations`)).status).toBe(404);
});
