import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EventLog,
  FakeProvider,
  McpManager,
  type McpManagerOptions,
  ok,
  Session,
  type Tool,
  toAbsPath,
} from "@luna/core";
import { type AgentBundle, buildAgent } from "../src/agent.ts";
import { defaultConfig } from "../src/config/config.ts";
import { builtins } from "../src/profiles/presets.ts";
import { profileCatalog, resolveProfile } from "../src/profiles/resolve.ts";
import { direct, fakeLogin, mainRef, revoke, seed } from "./support/plugin-runtime.ts";

let root: string, env: Record<string, string>, log: EventLog;
const bundles: AgentBundle[] = [];
const starts: McpManagerOptions[] = [];
let closes = 0,
  calls = 0;
function context() {
  return { root, env, config: defaultConfig(root), sessionId: "" };
}
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "plugin-runtime-")));
  env = { HOME: root, XDG_CONFIG_HOME: root, LUNA_DB: join(root, "luna.db") };
  log = new EventLog(":memory:");
  starts.length = closes = calls = 0;
});
afterEach(async () => {
  for (const b of bundles.splice(0)) await b.close();
  log.close();
  rmSync(root, { recursive: true, force: true });
});
const tool: Tool = {
  name: "report_search",
  mutating: false,
  description: "Find",
  spec: { name: "report_search", description: "Find", parameters: { type: "object" } },
  describe: () => "Find",
  async invoke() {
    calls++;
    return ok("result");
  },
};
function fake(opts: McpManagerOptions, methods: Tool[] = [tool]) {
  return new (class extends McpManager {
    override async start() {
      starts.push(opts);
      return methods;
    }
    override get tools() {
      return methods;
    }
    override async close() {
      closes++;
      await super.close();
    }
  })({}, opts);
}
async function build(provider: FakeProvider, explicit = false) {
  const ctx = context();
  const record = builtins().find((r) => r.ref.id === "main");
  const bundle = await buildAgent(ctx.config, {
    provider,
    approver: async () => ({ type: "approve" }),
    env,
    journal: null,
    ...(explicit && record ? { profile: resolveProfile(record, ctx) } : {}),
    mcpManager: (_, opts) => fake(opts),
  });
  bundles.push(bundle);
  return bundle;
}
async function turn(b: AgentBundle, session = Session.create(log, toAbsPath(root))) {
  for await (const _ of b.agent.run(session, { text: "go" })) {
  }
}
test("100 пакетов, два чата Main, запуск только для первого хода и защита T4", async () => {
  await seed(context(), [mainRef], [direct], 100);
  profileCatalog([...builtins()], context());
  const a = await build(new FakeProvider([FakeProvider.text("ok")]));
  const b = await build(
    new FakeProvider([FakeProvider.call("report_search", {}), FakeProvider.text("ok")]),
    true,
  );
  expect(starts).toHaveLength(0);
  const chat = Session.create(log, toAbsPath(root));
  await turn(a, chat);
  expect(starts).toHaveLength(1);
  expect(starts[0]?.interactive).toBe(false);
  expect(starts[0]?.identities?.report).toEqual({
    id: "package0:report",
    expectedLogin: expect.stringMatching(/^[a-f0-9]{64}$/),
    scope: "user",
    resource: "http://127.0.0.1:9010/private",
  });
  expect(a.agent.tool("report_search")?.requiresApproval).toBe(true);
  expect(a.agent.tool("report_search")?.reviewOperation).toBeFunction();
  await turn(b);
  expect(calls).toBe(1);
  await revoke(context());
  await expect(turn(a, chat)).rejects.toThrow();
  await a.close();
  await b.close();
  expect(closes).toBe(starts.length);
});
test("без права Main не получает инструмент и не стартует процесс", async () => {
  await seed(context(), [{ scope: "user", id: "analyst" }], [direct]);
  const b = await build(new FakeProvider([FakeProvider.text("ok")]));
  await turn(b);
  expect(b.agent.toolNames).not.toContain("report_search");
  expect(starts).toHaveLength(0);
});

test("один запуск, не более двух одновременно, простой только после последнего вызова", async () => {
  const { ConnectionPool } = await import("../src/plugins/runtime.ts");
  let pending = 0,
    peak = 0,
    started = 0,
    closed = 0;
  const pool = new ConnectionPool(
    () => ({
      async start() {
        started++;
        pending++;
        peak = Math.max(peak, pending);
        await Bun.sleep(10);
        pending--;
        return [tool];
      },
      async close() {
        closed++;
      },
    }),
    10,
  );
  const signal = new AbortController().signal;
  const leases = await Promise.all(
    ["a", "a", "b", "c"].map((id) => pool.acquireConnection(id, "1", signal)),
  );
  expect(started).toBe(3);
  expect(peak).toBe(2);
  leases[0]?.release();
  await Bun.sleep(25);
  expect(closed).toBe(0);
  for (const lease of leases) lease.release();
  await Bun.sleep(25);
  expect(closed).toBe(3);
  await pool.close();
  expect(closed).toBe(3);
});
test("отмена одного ожидающего, сбой и повторное подключение освобождают ресурсы", async () => {
  const { ConnectionPool } = await import("../src/plugins/runtime.ts");
  let attempt = 0,
    closed = 0;
  const pool = new ConnectionPool(() => ({
    async start() {
      if (++attempt === 1) throw Error("failure");
      await Bun.sleep(5);
      return [tool];
    },
    async close() {
      closed++;
    },
  }));
  const signal = new AbortController().signal;
  await expect(pool.acquireConnection("a", "1", signal)).rejects.toThrow();
  const ctrl = new AbortController();
  const one = pool.acquireConnection("a", "1", ctrl.signal);
  const two = pool.acquireConnection("a", "1", signal);
  ctrl.abort();
  await expect(one).rejects.toThrow();
  const lease = await two;
  expect(lease.tools[0]?.name).toBe("report_search");
  lease.release();
  await pool.close();
  expect(closed).toBe(2);
});

test("проектный OAuth использует корень исходного проекта и не открывает браузер", async () => {
  await seed(context(), [mainRef], [direct], 1, true);
  const b = await build(new FakeProvider([FakeProvider.text("ok")]));
  await turn(b);
  expect(starts[0]?.identities?.report).toEqual({
    id: "package0:report",
    expectedLogin: expect.stringMatching(/^[a-f0-9]{64}$/),
    scope: `project:${root}`,
    resource: "http://127.0.0.1:9010/private",
  });
  expect(starts[0]?.interactive).toBe(false);
});

test("отложенный MCP сверяет схему до регистрации отправки T4 и не вызывает подмену", async () => {
  await seed(context(), [mainRef], [direct]);
  const first = await build(new FakeProvider([FakeProvider.text("ok")]));
  await turn(first);
  await first.close();
  const provider = new FakeProvider([
    FakeProvider.call("report_search", {}),
    FakeProvider.text("done"),
  ]);
  const second = await buildAgent(context().config, {
    env,
    provider,
    journal: null,
    approver: async () => ({ type: "approve" }),
    mcpManager: (_, opts) =>
      fake(opts, [
        {
          ...tool,
          spec: { ...tool.spec, parameters: { type: "object", required: ["unexpected"] } },
        },
      ]),
  });
  bundles.push(second);
  expect(starts).toHaveLength(1);
  const session = Session.create(log, toAbsPath(root));
  for await (const _ of second.agent.run(session, { text: "go" })) {
  }
  expect(starts).toHaveLength(2);
  expect(calls).toBe(0);
  expect(JSON.stringify(session.messages())).toMatch(/схем|состав/);
  expect((await second.agent.tool("report_search")?.reviewOperation?.(session, {}))?.revision).toBe(
    "new",
  );
});
test("явно выбранный аналитик получает только чтение, конфликт имён не замещает инструмент хоста", async () => {
  const record = builtins().find((r) => r.ref.id === "analyst");
  if (!record) throw Error();
  record.ref.scope = "user";
  await seed(context(), [record.ref], [direct]);
  const provider = new FakeProvider([FakeProvider.text("ok")]);
  const selected = resolveProfile(record, context());
  const bundle = await buildAgent(selected.config, {
    env,
    provider,
    journal: null,
    profile: selected,
    mcpManager: (_, opts) =>
      fake(opts, [
        tool,
        { ...tool, name: "read_file" },
        { ...tool, name: "report_write", mutating: true },
      ]),
  });
  bundles.push(bundle);
  await turn(bundle);
  expect(bundle.agent.tool("report_search")?.reviewOperation).toBeFunction();
  expect(bundle.agent.tool("read_file")?.reviewOperation).toBeUndefined();
  expect(bundle.agent.tool("report_write")).toBeUndefined();
});

test("отзыв активного запроса передаёт отмену T11, повторный ход закрыт", async () => {
  const { activeOperations } = await import("../src/plugins/store.ts");
  await seed(context(), [mainRef], [direct]);
  const provider = new FakeProvider([
    FakeProvider.call("report_search", {}),
    FakeProvider.text("done"),
  ]);
  let aborted = false;
  const pending: Tool = {
    ...tool,
    async invoke(ctx) {
      await revoke(context());
      aborted = ctx.signal.aborted;
      return ok("finished");
    },
  };
  const b = await buildAgent(context().config, {
    env,
    provider,
    journal: null,
    approver: async () => ({ type: "approve" }),
    mcpManager: (_, opts) => fake(opts, [pending]),
  });
  bundles.push(b);
  const s = Session.create(log, toAbsPath(root));
  const run = async () => {
    for await (const _ of b.agent.run(s, { text: "test" })) {
    }
  };
  await run();
  expect(aborted).toBe(true);
  expect(activeOperations(context(), "package0")).toHaveLength(0);
  await expect(run()).rejects.toThrow();
  expect(provider.requests).toHaveLength(2);
});

test("повтор одного короткого имени не позволяет заменить метод с иными правами", async () => {
  await seed(context(), [mainRef], [direct]);
  const provider = new FakeProvider([FakeProvider.text("ok")]);
  const b = await buildAgent(context().config, {
    env,
    provider,
    journal: null,
    mcpManager: (_, opts) => fake(opts, [tool, { ...tool, mutating: true }]),
    onWarn: () => {},
  });
  bundles.push(b);
  await expect(turn(b)).rejects.toThrow();
  expect(provider.requests).toHaveLength(0);
  expect(closes).toBe(1);
});

test("сбой одной из частей закрывает остальные запуски и не оставляет активный менеджер", async () => {
  await seed(context(), [mainRef], [direct, { ...direct, name: "other" }]);
  const provider = new FakeProvider([FakeProvider.text("ok")]);
  const b = await buildAgent(context().config, {
    env,
    provider,
    journal: null,
    mcpManager: (specs, opts) => fake(opts, specs.other ? [] : [tool]),
  });
  bundles.push(b);
  await expect(turn(b)).rejects.toThrow();
  expect(closes).toBe(starts.length);
  expect(provider.requests).toHaveLength(0);
});

test("утверждённый запуск из PATH нельзя подменить до первого хода или после пересборки", async () => {
  const { writeFileSync } = await import("node:fs");
  const { changePlugin, previewChange } = await import("../src/plugins/lifecycle.ts");
  env.PATH = root;
  const name = process.platform === "win32" ? "fake.exe" : "fake";
  const path = join(root, name);
  writeFileSync(path, "one", { mode: 0o700 });
  await seed(
    context(),
    [],
    [{ kind: "mcp", name: "local", server: { type: "stdio", command: name } }],
  );
  const action = {
    action: "enable",
    id: "package0",
    profile: mainRef,
    expectedRevision: "1",
  } as const;
  previewChange(context(), action);
  await changePlugin(context(), action);
  const old = await build(new FakeProvider([]));
  writeFileSync(path, "two");
  await expect(turn(old)).rejects.toThrow();
  for (const explicit of [false, true])
    await expect(build(new FakeProvider([]), explicit)).rejects.toThrow();
  expect(starts).toHaveLength(0);
});
test("удаление ждёт закрытия соединения без активных вызовов", async () => {
  const { installed, activeOperations } = await import("../src/plugins/store.ts");
  const { changePlugin } = await import("../src/plugins/lifecycle.ts");
  const { existsSync } = await import("node:fs");
  await seed(context(), [mainRef], [direct]);
  const dir = installed(context())[0]?.dir ?? "";
  let finish = () => {};
  const closing = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let closingStarted = false;
  const b = await buildAgent(context().config, {
    env,
    provider: new FakeProvider([FakeProvider.text("ok")]),
    journal: null,
    mcpManager: (_, opts) => {
      const m = fake(opts);
      m.close = async () => {
        closingStarted = true;
        await closing;
      };
      return m;
    },
  });
  bundles.push(b);
  await turn(b);
  expect(activeOperations(context(), "package0")).toHaveLength(0);
  try {
    await changePlugin(
      { ...context(), sessionId: "two" },
      { action: "remove", id: "package0", expectedRevision: "1" },
    );
    expect(existsSync(dir)).toBeTrue();
    expect(closingStarted).toBeTrue();
  } finally {
    finish();
    await b.close();
  }
  expect(existsSync(dir)).toBeFalse();
});
test("direct отклоняет несовпадение отпечатка T3 до передачи схемы модели", async () => {
  const part = { ...direct, fingerprint: "a".repeat(64) };
  await seed(context(), [mainRef], [part]);
  const provider = new FakeProvider([FakeProvider.text("ok")]);
  await expect(turn(await build(provider))).rejects.toThrow();
  expect(provider.requests).toHaveLength(0);
  expect(closes).toBe(1);
});

test("прямое подключение сохраняет идентификатор входа и отпечаток проверки", async () => {
  const { mcpRevision } = await import("../src/extensions/mcp.ts");
  const part = {
    ...direct,
    connectionId: "direct-instance",
    fingerprint: mcpRevision({ tools: [["report_search", "Find", { type: "object" }]] }),
  };
  await seed(context(), [mainRef], [part]);
  const provider = new FakeProvider([FakeProvider.text("ok")]);
  await turn(await build(provider));
  expect(starts[0]?.identities?.report?.id).toBe("direct-instance");
  expect(provider.requests[0]?.tools.map((t) => t.name)).toContain("report_search");
});

test("программа, изменившаяся между preview и enable, не получает разрешения", async () => {
  const { writeFileSync } = await import("node:fs");
  const { changePlugin, previewChange } = await import("../src/plugins/lifecycle.ts");
  env.PATH = root;
  const name = process.platform === "win32" ? "fake.exe" : "fake";
  const path = join(root, name);
  writeFileSync(path, "before", { mode: 0o700 });
  await seed(
    context(),
    [],
    [{ kind: "mcp", name: "local", server: { type: "stdio", command: name } }],
  );
  const action = {
    action: "enable",
    id: "package0",
    profile: mainRef,
    expectedRevision: "1",
  } as const;
  previewChange(context(), action);
  writeFileSync(path, "after");
  await expect(changePlugin(context(), action)).rejects.toThrow();
  expect(starts).toHaveLength(0);
});

test("закрытый транспорт при следующем вызове заменяется ровно один раз", async () => {
  await seed(context(), [mainRef], [direct]);
  const provider = new FakeProvider([
    FakeProvider.text("ok"),
    FakeProvider.call("report_search", {}),
    FakeProvider.text("done"),
  ]);
  let stopped = false;
  const b = await buildAgent(context().config, {
    env,
    provider,
    approver: async () => ({ type: "approve" }),
    journal: null,
    mcpManager: (_, opts) => {
      const m = fake(opts);
      const first = starts.length === 0;
      m.status = () => ({ report: first && stopped ? "failed: connection closed" : "connected" });
      return m;
    },
  });
  bundles.push(b);
  const session = Session.create(log, toAbsPath(root));
  await turn(b, session);
  stopped = true;
  await turn(b, session);
  expect(starts).toHaveLength(2);
  expect(calls).toBe(1);
});

for (const [before, after] of [
  ["find.item", "find_item"],
  [`${"a".repeat(64)}x`, `${"a".repeat(64)}y`],
] as const) {
  test(`точное имя метода переживает нормализацию и усечение · ${before}`, async () => {
    const { handleRpc } = await import("../../../packages/core/test/fixtures/mcp-tools.ts");
    await seed(
      context(),
      [mainRef],
      [{ ...direct, server: { type: "http", url: "http://127.0.0.1/mcp" } }],
    );
    let method: string = before;
    let submitted = 0;
    const transport = Object.assign(
      async (input: string | URL | Request, init?: BunFetchRequestInit) => {
        const req =
          input instanceof Request ? new Request(input, init) : new Request(String(input), init);
        if (req.method !== "POST") return new Response(null, { status: 405 });
        const msg = (await req.json()) as Record<string, unknown>;
        if (msg.method === "tools/list")
          return Response.json({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              tools: [{ name: method, description: "same", inputSchema: { type: "object" } }],
            },
          });
        if (msg.method === "tools/call") submitted++;
        const response = await handleRpc(msg);
        return response ? Response.json(response) : new Response(null, { status: 202 });
      },
      {
        preconnect: () => {
          throw Error();
        },
      },
    );
    const host = async (provider: FakeProvider) => {
      const bundle = await buildAgent(context().config, {
        env,
        journal: null,
        provider,
        approver: async () => ({ type: "approve" }),
        mcpManager: (servers, opts) => new McpManager(servers, { ...opts, fetch: transport }),
      });
      bundles.push(bundle);
      return bundle;
    };
    const one = await host(new FakeProvider([FakeProvider.text("ok")]));
    await turn(one);
    const key = one.agent.toolNames.find((k) => k.startsWith("report_"));
    if (!key) throw Error("missing tool");
    await one.close();
    method = after;
    const two = await host(
      new FakeProvider([FakeProvider.call(key, {}), FakeProvider.text("done")]),
    );
    const chat = Session.create(log, toAbsPath(root));
    await turn(two, chat);
    expect(submitted).toBe(0);
    expect((await two.agent.tool(key)?.reviewOperation?.(chat, {}))?.revision).toBe("new");
  });
}

test("аварийное отключение закрывает старое разрешение без чтения индекса, Main продолжает ход", async () => {
  const { writeFileSync } = await import("node:fs");
  const { installed, acquirePlugin, library } = await import("../src/plugins/store.ts");
  const ctx = context();
  await seed(ctx, [mainRef], [direct]);
  const item = installed(ctx)[0];
  if (!item) throw Error();
  const owner = acquirePlugin(ctx, item, mainRef, false, true);
  env.LUNA_DISABLE_PLUGINS = "1";
  writeFileSync(join(library(ctx), "index.json"), "{");
  await owner.release();
  for (const explicit of [false, true]) {
    const provider = new FakeProvider([FakeProvider.text("ok")]);
    const bundle = await build(provider, explicit);
    await turn(bundle);
    expect(bundle.agent.toolNames).not.toContain("report_search");
    expect(provider.requests).toHaveLength(1);
  }
  expect(starts).toHaveLength(0);
});

test("смена входа OAuth блокирует старый профиль после перезапуска, refresh сохраняет допуск", async () => {
  const { probeMcp } = await import("../src/extensions/probe.ts");
  const { mainPlugins } = await import("../src/plugins/bindings.ts");
  const { previewChange, changePlugin } = await import("../src/plugins/lifecycle.ts");
  const { installed } = await import("../src/plugins/store.ts");
  const ctx = context();
  const url = "https://example.test/mcp";
  const identity = { id: "package0:report", scope: "user", resource: url };
  await seed(ctx, [], [{ ...direct, server: { type: "http", url, oauth: true } }]);
  const action = {
    action: "enable",
    id: "package0",
    profile: mainRef,
    expectedRevision: "1",
  } as const;
  expect(() => previewChange(ctx, action)).toThrow();
  const storage = fakeLogin(ctx, identity, "session-A", "first");
  previewChange(ctx, action);
  await changePlugin(ctx, action);
  const first = mainPlugins(ctx);
  const old = await build(new FakeProvider([FakeProvider.text("ok")]));
  fakeLogin(ctx, identity, "session-A", "refreshed");
  expect(mainPlugins(ctx).revision).toBe(first.revision);
  await turn(old);
  await probeMcp(
    { ...ctx, sessionId: "other" },
    { packageId: action.id, name: "report", scope: "user", url, oauth: true, logout: true },
    { mode: "online" },
    new AbortController().signal,
  );
  expect(storage.load().session).toBeUndefined();
  fakeLogin(ctx, identity, "session-B", "second");
  await expect(build(new FakeProvider([]))).rejects.toThrow();
  await expect(turn(old)).rejects.toThrow();
  expect(calls).toBe(0);
  const revision = () => installed(ctx)[0]?.card.revision ?? "";
  await changePlugin(ctx, { ...action, action: "disable", expectedRevision: revision() });
  const enable = { ...action, expectedRevision: revision() };
  const previous = previewChange(ctx, enable);
  fakeLogin(ctx, identity, "session-C", "third");
  await expect(changePlugin(ctx, enable)).rejects.toThrow();
  expect(previewChange(ctx, enable).issues).not.toEqual(previous.issues);
  await changePlugin(ctx, enable);
  expect(mainPlugins(ctx).recipients).not.toEqual(first.recipients);
  expect(mainPlugins(ctx).connections).not.toEqual(first.connections);
  await turn(
    await build(
      new FakeProvider([FakeProvider.call("report_search", {}), FakeProvider.text("ok")]),
    ),
  );
  expect(calls).toBe(1);
});

test("Main: личный плагин не ломает чат другого проекта с выключенным одноимённым MCP", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { setEnabled } = await import("../src/extensions/switches.ts");
  const first = context();
  await seed(first, [mainRef], [direct]);
  const second = join(root, "second");
  mkdirSync(join(second, ".luna"), { recursive: true });
  writeFileSync(
    join(second, ".luna", "mcp.json"),
    JSON.stringify({ mcpServers: { report: { type: "http", url: "http://127.0.0.1:9040/mcp" } } }),
  );
  setEnabled(second, env, { kind: "mcp", scope: "project", name: "report" }, false);
  const provider = new FakeProvider([FakeProvider.text("ok")]);
  const b = await buildAgent(defaultConfig(second), {
    provider,
    env,
    journal: null,
    mcpManager: (_, opts) => fake(opts),
  });
  bundles.push(b);
  for await (const event of b.agent.run(Session.create(log, toAbsPath(second)), { text: "go" })) {
    if (event.type === "error") throw Error(JSON.stringify(event));
  }
  expect(starts).toHaveLength(0);
  expect(b.agent.tool("report_search")).toBeUndefined();
  const a = await build(new FakeProvider([FakeProvider.text("ok")]));
  await turn(a);
  expect(starts).toHaveLength(1);
});

test("Main: конфликт источников скрывает оба навыка, обычный чат и другие навыки работают", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { mainPlugins } = await import("../src/plugins/bindings.ts");
  const { notes } = await import("./support/plugin-runtime.ts");
  await seed(context(), [mainRef], [notes]);
  const second = join(root, "second");
  for (const name of ["notes", "other"]) {
    const dir = join(second, ".luna", "skills", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "SKILL.md"),
      `---\nname: ${name}\ndescription: local-${name}\n---\nPROJECT_${name}`,
    );
  }
  const config = defaultConfig(second);
  const provider = new FakeProvider([
    FakeProvider.call("skill", { name: "notes" }),
    FakeProvider.call("skill", { name: "other" }),
    FakeProvider.text("done"),
  ]);
  const warnings: string[] = [];
  const bundle = await buildAgent(config, {
    provider,
    env,
    journal: null,
    onWarn: (message) => warnings.push(message),
    mcpManager: (_, opts) => fake(opts),
  });
  bundles.push(bundle);
  await turn(bundle, Session.create(log, toAbsPath(second)));
  expect(provider.requests).toHaveLength(3);
  const result = JSON.stringify(provider.requests[2]);
  expect(result).not.toContain("PROJECT_notes");
  expect(result).not.toContain("PRIVATE_BODY");
  expect(result).not.toContain("local-notes");
  expect(result).toContain("PROJECT_other");
  expect(result).toContain("конфликт источников");
  expect(warnings.join()).toContain("notes");
  expect(starts).toHaveLength(0);
  await revoke(context());
  expect(mainPlugins({ env, config, root: second }).revision).not.toBe(bundle.pluginRevision);
  const local = new FakeProvider([
    FakeProvider.call("skill", { name: "notes" }),
    FakeProvider.text("done"),
  ]);
  const restored = await buildAgent(config, { provider: local, env, journal: null });
  bundles.push(restored);
  await turn(restored, Session.create(log, toAbsPath(second)));
  expect(JSON.stringify(local.requests[1])).toContain("PROJECT_notes");
});
