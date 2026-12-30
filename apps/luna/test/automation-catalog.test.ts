import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  type AutomationLease,
  EventLog,
  FakeProvider,
  LocalSandbox,
  McpManager,
  newToolState,
  ok,
  Session,
  type Tool,
  toAbsPath,
  Workspace,
} from "@luna/core";
import type { AutomationNode } from "@luna/protocol";
import { AutomationCard } from "@luna/protocol";
import { changePlugin, previewChange } from "../src/plugins/lifecycle.ts";
import type { ServerState } from "../src/server/app.ts";
import { shutdown } from "../src/server/app.ts";
import { AIDispatch } from "../src/server/automation/ai-dispatch.ts";
import {
  type ActionSource,
  actionSources,
  catalog,
  dynamicCards,
  extensionDefinitions,
  forgetMethods,
  refreshActions,
  rememberMethods,
  sourceKey,
} from "../src/server/automation/catalog.ts";
import { ExtensionDispatch } from "../src/server/automation/extension-dispatch.ts";
import { callBound } from "../src/server/automation/tools.ts";
import { mainRef, notes, revoke, seed } from "./support/plugin-runtime.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

function fixture() {
  const cwd = toAbsPath(mkdtempSync(join(tmpdir(), "bound-")));
  const log = new EventLog(":memory:");
  const session = Session.create(log, cwd);
  const context = {
    session,
    sessionId: session.id,
    workspace: new Workspace(cwd),
    callId: "c",
    signal: new AbortController().signal,
    sandbox: new LocalSandbox(),
    state: newToolState(),
    emit: () => {},
  };
  const source: ActionSource = {
    id: "pkg1",
    kind: "plugin",
    name: "echo",
    revision: "r",
    profile: "p",
    sessionId: session.id,
  };
  return {
    cwd,
    context,
    source,
    close() {
      log.close();
      rmSync(cwd, { recursive: true, force: true });
    },
  };
}
test("поиск без подключения, разные пакеты, отзыв и смена параметров", async () => {
  const { context, source, close } = fixture();
  let starts = 0,
    calls = 0;
  const other = { ...source, id: "pkg2" };
  const tool: Tool = {
    name: "echo",
    description: "echo",
    mutating: true,
    spec: { name: "echo", description: "echo", parameters: {} },
    describe: () => "echo.echo",
    async invoke() {
      calls++;
      return ok("ok");
    },
  };
  const ctx = {
    context,
    current: () => source,
    connect: async () => {
      starts++;
      return [tool];
    },
    authorize: () => true,
    consumeApproval: () => true,
  };
  try {
    const access = { sources: [source, other] };
    expect(catalog(access)[0]?.unavailable).toContain("Получить");
    for (const s of access.sources) rememberMethods(s, [tool]);
    const cards = catalog(access);
    const binding = cards[0]?.binding;
    if (!binding) throw Error();
    const startsOnSearch = starts;
    tool.spec.parameters = { type: "object" };
    expect((await callBound(binding, {}, ctx)).status).toBe("attention");
    expect([new Set(cards.map((c) => c.type)).size, startsOnSearch, calls]).toEqual([2, 0, 0]);
    tool.spec.parameters = {};
    expect((await callBound(binding, {}, { ...ctx, authorize: () => false })).status).toBe(
      "attention",
    );
    expect((await callBound(binding, {}, { ...ctx, consumeApproval: () => false })).status).toBe(
      "approval",
    );
    expect(
      (await callBound(binding, {}, { ...ctx, current: () => ({ ...source, profile: "new" }) }))
        .status,
    ).toBe("attention");
    forgetMethods(source);
    rememberMethods(source, [tool]);
    expect((await callBound(binding, {}, ctx)).status).toBe("attention");
    expect(calls).toBe(0);
  } finally {
    close();
  }
});
test("stdio echo даёт форму и непрозрачный JSON, повтор требует нового решения", async () => {
  const { context, source, cwd, close } = fixture();
  const m = new McpManager(
    {
      echo: {
        command: process.execPath,
        args: [join(import.meta.dir, "../../../packages/core/test/fixtures/mcp-echo-server.ts")],
      },
    },
    { cwd, env: { HOME: cwd, XDG_CONFIG_HOME: cwd } },
  );
  try {
    const tools = await m.start();
    rememberMethods(source, tools);
    const cards = catalog({ sources: [source] });
    expect(cards.find((c) => c.binding?.name === "echo_echo")?.parameters).toMatchObject({
      required: ["text"],
    });
    const binding = cards.find((c) => c.binding?.name === "echo_structured")?.binding;
    if (!binding) throw Error();
    const ctx = {
      context,
      current: () => source,
      connect: async () => tools,
      authorize: () => true,
      consumeApproval: (digest: string, revision: string) => !!digest && revision === "new",
    };
    expect(await callBound(binding, {}, ctx)).toEqual({
      status: "succeeded",
      value: { answer: 42, word: "мир" },
    });
    expect((await callBound(binding, {}, ctx)).status).toBe("approval");
  } finally {
    await m.close();
    close();
  }
});

test("карточки сессии не стартуют MCP и не раскрывают конфигурацию", async () => {
  const { tmp, env } = makeEnv();
  const app = makeApp(env);
  try {
    const session = Session.create(app.state.log, toAbsPath(tmp));
    mkdirSync(join(tmp, ".luna"), { recursive: true });
    const pid = join(tmp, "marker");
    writeFileSync(
      join(tmp, ".luna", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          echo: {
            command: process.execPath,
            args: [
              join(import.meta.dir, "../../../packages/core/test/fixtures/mcp-echo-server.ts"),
              `--pid-file=${pid}`,
            ],
          },
        },
      }),
    );
    const cards = dynamicCards(app.state, session.id).map((c) => AutomationCard.parse(c));
    expect(cards.some((c) => c.title === "echo")).toBeTrue();
    expect(JSON.stringify(cards)).not.toContain(tmp);
    expect(existsSync(pid)).toBeFalse();
    expect(dynamicCards(app.state, "missing")).toEqual([]);
  } finally {
    await shutdown(app);
    cleanup(tmp);
  }
});

const echoFile = join(import.meta.dir, "../../../packages/core/test/fixtures/mcp-echo-server.ts");
test("явное обновление одного MCP возвращает форму, не запускает остальные и учитывает отзыв", async () => {
  const { tmp, env } = makeEnv();
  const app = makeApp(env);
  const { state } = app;
  try {
    const { id } = Session.create(state.log, toAbsPath(tmp));
    mkdirSync(join(tmp, ".luna"), { recursive: true });
    const pid = join(tmp, "other");
    const file = join(tmp, ".luna", "mcp.json");
    writeFileSync(
      file,
      JSON.stringify({
        mcpServers: {
          echo: { command: process.execPath, args: [echoFile] },
          other: { command: process.execPath, args: [echoFile, `--pid-file=${pid}`] },
        },
      }),
    );
    const type = dynamicCards(state, id).find((c) => c.title === "echo")?.type;
    if (!type) throw Error();
    const signal = new AbortController().signal;
    const cards = await refreshActions(state, id, type, signal);
    const echo = cards.find((c) => c.title.endsWith(" · echo_echo"));
    expect(echo?.parameters).toMatchObject({ required: ["text"] });
    expect(echo).not.toHaveProperty("binding");
    if (!echo) throw Error();
    await approvedEcho(state, id, echo.type);
    expect(extensionDefinitions(state, id).some((d) => d.type === echo?.type)).toBeTrue();
    expect(existsSync(pid)).toBeFalse();
    writeFileSync(file, "{}");
    expect(extensionDefinitions(state, id)).toEqual([]);
    await expect(refreshActions(state, id, type, signal)).rejects.toThrow();
  } finally {
    await shutdown(app);
    cleanup(tmp);
  }
});

// На Windows создание снимков пакета и запуск дочерних MCP могут занять больше 5 с.
const packageTimeout = process.platform === "win32" ? 15_000 : 5_000;
test(
  "пакетный MCP доступен после выдачи прав и исчезает при отзыве",
  async () => {
    const { tmp, env } = makeEnv();
    const app = makeApp(env);
    const { state } = app;
    try {
      const { id } = Session.create(state.log, toAbsPath(tmp));
      const ctx = { root: tmp, env, sessionId: id };
      env.PATH = dirname(process.execPath);
      await seed(
        ctx,
        [],
        [
          notes,
          {
            kind: "mcp",
            name: "pack",
            server: { type: "stdio", command: basename(process.execPath), args: [echoFile] },
          },
        ],
      );
      const card = () => dynamicCards(state, id).find((c) => c.title.endsWith(" · pack"));
      const signal = new AbortController().signal;
      expect(card()?.unavailable).toContain("права");
      await expect(refreshActions(state, id, card()?.type ?? "", signal)).rejects.toThrow();
      const action = {
        action: "enable",
        id: "package0",
        profile: mainRef,
        expectedRevision: "1",
      } as const;
      previewChange(ctx, action);
      await changePlugin(ctx, action);
      const cards = await refreshActions(state, id, card()?.type ?? "", signal);
      expect(cards.some((c) => c.title.endsWith(" · pack_echo") && c.parameters)).toBeTrue();
      const echo = cards.find((c) => c.title.endsWith(" · pack_echo"));
      if (!echo) throw Error();
      await approvedEcho(state, id, echo.type);
      await revoke(ctx);
      expect(extensionDefinitions(state, id)).toEqual([]);
    } finally {
      await shutdown(app);
      cleanup(tmp);
    }
  },
  packageTimeout,
);

function published(
  state: ServerState,
  sessionId: string,
  type: string,
  config: AutomationNode["config"] = {},
) {
  const info = state.log.info(sessionId);
  if (!info) throw Error();
  const db = state.log.automationStore((db) => db);
  const ai = new AIDispatch(state, db);
  const dispatch = new ExtensionDispatch(state, db, ai);
  const node = { type, nodeId: "action", version: 1, config, inputs: {} };
  const store = state.log.automations();
  const owner = {
    sessionId,
    ownerId: "local",
    projectId: createHash("sha256").update(info.workdir).digest("hex"),
  };
  const draft = store.draft({
    ...owner,
    requestId: "draft",
    baseVersion: 0,
    expectedRevision: 0,
    expectedDraftRevision: 0,
    title: "test",
    content: { graph: { nodes: [node], edges: [] } },
  });
  const { automationId, draftId, content } = draft;
  const permissions = dispatch.permissions(info, node, content);
  store.publish(
    {
      ...owner,
      automationId,
      draftId,
      requestId: "publish",
      expectedRevision: draft.definitionRevision,
      expectedDraftRevision: draft.revision,
      baseVersion: 0,
      ticketId: "t",
      ticketExpiresAt: Date.now() + 60000,
    },
    { ...owner, id: "grant", revision: 2, automationId, version: 1, mode: "full", permissions },
  );
  const work: Pick<AutomationLease, "run" | "step"> = {
    run: {
      runId: "run",
      sessionId,
      automationId,
      version: 1,
      grantId: "grant",
      grantRevision: 2,
      trigger: { type: "manual", nodeId: "start" },
    },
    step: {
      runId: "run",
      nodeId: "action",
      stepId: "step",
      generation: 1,
      attempt: 1,
      status: "running",
      input: { id: "item", fields: {} },
      worker: null,
      expiresAt: null,
      result: null,
      continuation: null,
      effectKey: null,
    },
  };
  const signal = new AbortController().signal;
  const run = (
    approval?: Parameters<ExtensionDispatch["run"]>[6],
    inputs: Record<string, number> = {},
  ) => dispatch.run(work, node, inputs, content, signal, () => true, approval);
  return { run, work, close: () => ai.stop() };
}

async function approvedEcho(state: ServerState, id: string, type: string) {
  const f = published(state, id, type, { args: { text: "привет" } });
  try {
    f.work.run.grantRevision++;
    await expect(f.run()).rejects.toThrow();
    f.work.run.grantRevision--;
    const { ticket } = await f.run();
    if (!ticket) throw Error("approval required");
    const approval = { ticket, decision: "approve" as const, wake: () => true };
    await expect(f.run(approval, { text: 42 })).rejects.toThrow();
    await expect(f.run({ ...approval, wake: () => false })).rejects.toThrow();
    await f.run(approval);
    await expect(f.run(approval)).rejects.toThrow();
    expect((await f.run()).value).toBe("привет");
    expect(
      state.log.automationStore((db) =>
        db.query("SELECT state FROM automation_effects WHERE sessionId=?").all(id),
      ),
    ).toEqual([{ state: "confirmed" }]);
    await expect(f.run()).rejects.toThrow();
  } finally {
    f.close();
  }
}

test("навык пакета передаётся агенту, отзыв прав блокирует новый вызов", async () => {
  const { tmp, env } = makeEnv();
  const fake = new FakeProvider([FakeProvider.text("готово")]);
  const app = makeApp(env, { wrap: () => fake });
  const { state } = app;
  try {
    const { id } = Session.create(state.log, toAbsPath(tmp));
    const ctx = { root: tmp, env, sessionId: id };
    await seed(ctx, [mainRef], [notes]);
    const card = dynamicCards(state, id).find((c) => c.title.endsWith(" · notes"));
    if (!card) throw Error();
    const f = published(state, id, card.type);
    try {
      expect((await f.run()).value).toBe("готово");
      expect(JSON.stringify(fake.requests)).toContain("PRIVATE_BODY");
      await revoke(ctx);
      await expect(f.run()).rejects.toThrow();
      expect(fake.requests.length).toBe(1);
    } finally {
      f.close();
    }
  } finally {
    await shutdown(app);
    cleanup(tmp);
  }
});

test("неверная форма и запрет в правилах не запускают даже подключение", async () => {
  const { tmp, env } = makeEnv();
  const app = makeApp(env);
  const { state } = app;
  try {
    const { id } = Session.create(state.log, toAbsPath(tmp));
    mkdirSync(join(tmp, ".luna"), { recursive: true });
    const pid = join(tmp, "calls");
    writeFileSync(
      join(tmp, ".luna", "mcp.json"),
      JSON.stringify({
        mcpServers: { echo: { command: process.execPath, args: [echoFile, `--pid-file=${pid}`] } },
      }),
    );
    const source = dynamicCards(state, id).find((c) => c.title === "echo");
    if (!source) throw Error();
    const cards = await refreshActions(state, id, source.type, new AbortController().signal);
    const card = cards.find((c) => c.title.endsWith(" · echo_echo"));
    if (!card) throw Error();
    writeFileSync(pid, "");
    const f = published(state, id, card.type, { args: { text: "ok" } });
    try {
      await expect(f.run(undefined, { text: 42 })).rejects.toThrow();
      expect(readFileSync(pid, "utf8")).toBe("");
      writeFileSync(join(tmp, ".luna", "permissions.toml"), 'deny = ["echo_echo"]');
      await expect(f.run()).rejects.toThrow();
      expect(readFileSync(pid, "utf8")).toBe("");
    } finally {
      f.close();
    }
  } finally {
    await shutdown(app);
    cleanup(tmp);
  }
});

test("маршрут каталога → публикация → отдельное решение → один вызов stdio", async () => {
  const { tmp, env } = makeEnv();
  const app = makeApp({ ...env, LUNA_AUTOMATIONS_V1: "1" });
  const { state } = app;
  try {
    const { id } = Session.create(state.log, toAbsPath(tmp));
    mkdirSync(join(tmp, ".luna"), { recursive: true });
    writeFileSync(
      join(tmp, ".luna", "mcp.json"),
      JSON.stringify({ mcpServers: { echo: { command: process.execPath, args: [echoFile] } } }),
    );
    const request = (suffix: string, body?: unknown) =>
      app.request(`/sessions/${id}/automations${suffix}`, {
        headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
        ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
      });
    const initial = await request("/catalog");
    const source = ((await initial.json()) as { items: AutomationCard[] }).items.find(
      (c) => c.title === "echo",
    );
    if (!source) throw Error();
    expect((await request("/catalog/refresh", { type: source.type })).status).toBe(422);
    const refreshed = await request("/catalog/refresh", { type: source.type, confirmed: true });
    const method = ((await refreshed.json()) as { items: AutomationCard[] }).items.find((c) =>
      c.title.endsWith(" · echo_echo"),
    );
    if (!method) throw Error();
    expect(method.unavailable).toBeUndefined();
    expect(method).toMatchObject({ parameters: { required: ["text"] } });
    const graph = {
      nodes: [
        { type: "manual", nodeId: "start", config: {}, inputs: {}, version: 1 },
        {
          type: method.type,
          nodeId: "call",
          config: {},
          inputs: { text: { kind: "field", nodeId: "start", field: "message" } },
          version: 1,
        },
      ],
      edges: [{ from: { nodeId: "start", port: "out" }, to: { nodeId: "call", port: "in" } }],
    };
    const saved = await request("/drafts", {
      requestId: "draft",
      baseVersion: 0,
      expectedRevision: 0,
      expectedDraftRevision: 0,
      title: "Echo",
      content: { schemaVersion: 1, graph, permissions: [], settings: {}, dependencies: [] },
    });
    expect(saved.status).toBe(200);
    const draft = (await saved.json()) as import("@luna/protocol").AutomationDraft;
    const { automationId } = draft;
    expect(
      (
        await request(`/drafts/${draft.draftId}/publish`, {
          requestId: "publish",
          baseVersion: 0,
          expectedRevision: draft.definitionRevision,
          expectedDraftRevision: draft.revision,
          automationId,
          confirmed: true,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await request(`/${automationId}/actions`, {
          requestId: "run",
          action: "run",
          expectedRevision: 2,
          items: [{ id: "row", fields: { message: "Проверка" } }],
        })
      ).status,
    ).toBe(200);
    const api = state.automations;
    if (!api) throw Error();
    async function wait(status: string) {
      for (let i = 0; i < 200; i++) {
        if (state.automations?.execution.history(id, automationId)[0]?.status === status) return;
        await Bun.sleep(5);
      }
      expect(state.automations?.execution.history(id, automationId)).toMatchObject([{ status }]);
    }
    await wait("waiting");
    const row = state.log.automationStore((db) =>
      db
        .query<{ runId: string; stepId: string; reviewId: string; revision: number }, []>(
          "SELECT runId,stepId,json_extract(continuation,'$.data.reviewId') reviewId,json_extract(continuation,'$.data.revision') revision FROM automation_steps WHERE status='waiting'",
        )
        .get(),
    );
    if (!row) throw Error();
    await api.resolveAIApproval(
      id,
      row.runId,
      row.stepId,
      { reviewId: row.reviewId, revision: row.revision },
      "approve",
    );
    await wait("ok");
    expect(
      state.log.automationStore((db) =>
        db.query("SELECT state FROM automation_effects WHERE sessionId=?").all(id),
      ),
    ).toEqual([{ state: "confirmed" }]);
  } finally {
    await shutdown(app);
    cleanup(tmp);
  }
});

test("после перезапуска схема восстанавливается без запуска MCP", async () => {
  const { tmp, env } = makeEnv();
  env.LUNA_AUTOMATIONS_V1 = "1";
  let app = makeApp(env);
  try {
    const { id } = Session.create(app.state.log, toAbsPath(tmp));
    mkdirSync(join(tmp, ".luna"), { recursive: true });
    const pid = join(tmp, "pid");
    writeFileSync(
      join(tmp, ".luna", "mcp.json"),
      JSON.stringify({
        mcpServers: { echo: { command: process.execPath, args: [echoFile, `--pid-file=${pid}`] } },
      }),
    );
    // Отменённое первое чтение каталога не должно помечать таблицу созданной.
    expect(() =>
      app.state.log.transaction(() => {
        actionSources(app.state, id);
        throw Error("cancel");
      }),
    ).toThrow("cancel");
    const source = actionSources(app.state, id).find((s) => s.name === "echo");
    if (!source) throw Error();
    const cards = await refreshActions(
      app.state,
      id,
      `action.${sourceKey(source)}`,
      new AbortController().signal,
    );
    const method = cards.find((c) => c.title.endsWith(" · echo_echo"));
    if (!method) throw Error();
    await shutdown(app);
    forgetMethods(source);
    writeFileSync(pid, "");
    app = makeApp(env);
    expect(dynamicCards(app.state, id)).toContainEqual(method);
    expect(readFileSync(pid, "utf8")).toBe("");
  } finally {
    await shutdown(app);
    cleanup(tmp);
  }
});
