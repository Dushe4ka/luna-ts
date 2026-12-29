import { expect, test } from "bun:test";
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { LunaClient } from "@luna/client";
import { canonicalPath, FakeProvider, PathLocks, toAbsPath, Workspace } from "@luna/core";
import { AutomationItem, AutomationVersion } from "@luna/protocol";
import { plannerCommand } from "../src/channels/channel-planner.ts";
import type { Button } from "../src/channels/menu.ts";
import { ChannelRoutes } from "../src/channels/routes.ts";
import { shutdown } from "../src/server/app.ts";
import { runLocal } from "../src/server/automation/local.ts";
import { automationSource } from "../src/server/automation/sources.ts";
import { version } from "../src/server/events/files-workspace.ts";
import { EventWatcher } from "../src/server/events/watcher.ts";
import { automationMenu } from "../src/tui/management/automations.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

for (const keyed of [true, false])
  test(`чат → Desktop → проба в TUI → владелец Telegram → перезапуск · clientMessageId ${keyed}`, async () => {
    const fixture = makeEnv("d94-");
    try {
      const project = join(fixture.tmp, "project");
      mkdirSync(project);
      const { publishedVersions, realEffects, previewEffects, repeatedEffects } =
        await exerciseDelivery({ ...fixture, tmp: project, keyed });
      expect([publishedVersions, realEffects, previewEffects, repeatedEffects]).toEqual([
        1, 1, 0, 0,
      ]);
    } finally {
      cleanup(fixture.tmp);
    }
  });

export type AcceptanceFixture = ReturnType<typeof makeEnv> & { keyed?: boolean };
export type AcceptanceReport = {
  publishedVersions: number;
  realEffects: number;
  previewEffects: number;
  repeatedEffects: number;
};
const title = "Сводка";
const message = "Договоры проверены";
const content = {
  schemaVersion: 1,
  permissions: [],
  dependencies: [],
  settings: {},
  graph: {
    nodes: [
      { nodeId: "start", type: "manual", version: 1, config: {}, inputs: {} },
      {
        nodeId: "out",
        type: "notify",
        version: 1,
        config: { target: "chat", text: "Исходное сообщение" },
        inputs: {},
      },
    ],
    edges: [{ from: { nodeId: "start", port: "out" }, to: { nodeId: "out", port: "in" } }],
  },
};

type State = ReturnType<typeof makeApp>["state"];
async function confirmOwner(state: State, sessionId: string, tmp: string) {
  const binding = "a".repeat(48);
  const routes = new ChannelRoutes(state);
  routes.init(binding);
  routes.configure(binding, [{ path: toAbsPath(tmp), access: "edit", chats: true }]);
  routes.setControl(binding, "ask");
  Object.assign(state.channels.delivery, {
    resolve: (id: string, dir: string, shared: boolean) =>
      routes.destination(binding, id, dir, shared),
    historyVersion: (address: { version: string }) =>
      routes.grants(binding).find((g) => g.version === address.version)?.chatVersion,
  });
  const scopeFor = (id: string) => {
    const info = state.log.info(id);
    return info ? routes.scope(binding, info) : null;
  };
  const scope = scopeFor(sessionId);
  if (!scope) throw Error("Нет доступа к проекту");
  const send = async (data: string, owner = binding) => {
    const [command = "", arg = ""] = data.split(" ");
    let text = "";
    const buttons: Button[] = [];
    expect(
      await plannerCommand({
        state,
        binding: owner,
        sessionId,
        scope,
        scopeFor,
        routes,
        control: "ask",
        command,
        arg,
        allowed: () => true,
        reply: (s, b = []) => {
          text = s;
          buttons.push(...b);
        },
      }),
    ).toBe(true);
    return {
      text,
      button(label: string) {
        const button = buttons.find((b) => b.label.includes(label));
        if (!button) throw Error(`${text} · ${label}`);
        return button.data;
      },
    };
  };
  const menu = await send("/automations");
  const card = await send(menu.button(title));
  expect(card.text).toContain(message);
  const publish = card.button("Включить");
  await send(publish, "b".repeat(48));
  expect(state.automations?.list(sessionId, "", 0).items[0]?.currentVersion).toBe(0);
  await send(publish);
  expect((await send(publish)).text).toContain("устарел");
}

async function preview(client: LunaClient, sessionId: string, id: string, workdir: string) {
  const keys = [`id:${id}`, "validate", "preview", "exit"];
  const screens: string[] = [];
  await automationMenu(
    {
      client,
      sessionId,
      workdir,
      env: {},
      offline: false,
      closed: false,
      async pick(_, options) {
        if (options.some(([id]) => id === "exit"))
          screens.push(...options.map(([, label]) => label));
        const key = keys.shift() ?? null;
        if (key) expect(options.map(([value]) => value)).toContain(key);
        return key;
      },
      async review(name, body) {
        screens.push(`${name} · ${body}`);
        return false;
      },
      notice(text) {
        throw Error(text);
      },
      async input() {
        return null;
      },
      async secret() {
        return false;
      },
      open() {},
      async command() {
        throw Error("slash");
      },
      async refresh() {},
      setOffline() {},
      setChannels() {},
    },
    sessionId,
  );
  expect(screens[0]).toContain("Проверка · Проверка пройдена");
  expect(screens).toContain("start · результат");
  expect(screens).toContain("out · имитация");
  expect(keys).toEqual([]);
}

function connect(app: ReturnType<typeof makeApp>) {
  return new LunaClient({
    baseUrl: "http://localhost",
    token: "t",
    fetch: async (url, init) => app.fetch(new Request(url, init)),
  });
}

export async function exerciseDelivery({
  env,
  tmp,
  keyed = true,
}: AcceptanceFixture): Promise<AcceptanceReport> {
  const profile = { ...env, LUNA_AUTOMATIONS_V1: "1" };
  const app = makeApp(profile, {
    default: [
      FakeProvider.call("propose_automation", { action: "draft", intent: { title, content } }),
      FakeProvider.text("Черновик готов"),
    ],
  });
  let closed = false;
  try {
    const chat = connect(app);
    const session = await chat.createSession(tmp);

    for await (const event of chat.send(
      session,
      "Создай черновик Сводка с ручной отправкой сообщения в этот чат",
      { workdir: tmp, ...(keyed ? { clientMessageId: crypto.randomUUID() } : {}) },
    )) {
      if (event.event === "tool_finished") expect(event.ok, event.detail).toBe(true);
      if (event.event === "approval_needed")
        for (const request of event.value.action_requests) {
          expect(request.name).toBe("propose_automation");
          await chat.decide(session, request.call_id, { type: "approve" });
        }
    }
    const desktop = connect(app).automations(session);
    const { items } = await desktop.snapshot();
    expect(items).toHaveLength(1);
    const id = items[0]?.automationId;
    if (!id) throw Error("Нет сценария");
    const { draft } = await desktop.details(id);
    if (!draft) throw Error("Нет черновика");
    const node = draft.content.graph.nodes.find((n) => n.nodeId === "out");
    if (!node) throw Error("Нет блока сообщения");
    node.config.text = message;
    const edit = {
      automationId: id,
      expectedRevision: draft.definitionRevision,
      expectedDraftRevision: draft.revision,
      baseVersion: draft.baseVersion,
      title,
      content: draft.content,
      requestId: "edit",
    };
    await desktop.updateDraft(draft.draftId, edit);
    await expect(
      desktop.updateDraft(draft.draftId, { ...edit, requestId: "stale", title: "Конфликт" }),
    ).rejects.toThrow();
    await preview(connect(app), session, id, tmp);
    const previewEffects = notices(app.state, session).length;
    expect(await desktop.runs(id)).toEqual([]);
    await confirmOwner(app.state, session, tmp);
    const { definition } = await desktop.details(id);
    expect(definition.state).toBe("active");
    const run = {
      action: "run",
      requestId: "manual",
      expectedRevision: definition.revision,
    } as const;
    const first = await desktop.action(id, run);
    await waitForRun(chat, session, id);
    const delivered = notices(app.state, session);
    expect(JSON.stringify(delivered)).toContain(message);
    const realEffects = delivered.length - previewEffects;
    await shutdown(app);
    closed = true;
    const restored = makeApp(profile);
    try {
      const history = connect(restored).automations(session);
      expect(await history.action(id, run)).toEqual(first);
      expect(await history.runs(id)).toMatchObject([{ status: "ok" }]);
      const publishedVersions = (await history.versions(id)).length;
      const repeatedEffects = notices(restored.state, session).length - delivered.length;
      return { publishedVersions, realEffects, previewEffects, repeatedEffects };
    } finally {
      await shutdown(restored);
    }
  } finally {
    if (!closed) await shutdown(app);
  }
}

test("локально без модели · десять договоров, три превышения, одна сводка", async () => {
  const fixture = makeEnv("contracts-");
  try {
    expect(await contracts(fixture)).toEqual({ above: 3, notices: 1, providers: 0 });
  } finally {
    cleanup(fixture.tmp);
  }
});

async function contracts({ env, tmp }: AcceptanceFixture) {
  const workdir = join(tmp, "contracts");
  mkdirSync(workdir);
  const ctx = {
    workspace: new Workspace(workdir),
    locks: new PathLocks(),
    signal: new AbortController().signal,
  };
  const items = [];
  for (let i = 0; i < 10; i++) {
    const path = `${i}.txt`;
    const abs = join(workdir, path);
    writeFileSync(
      abs,
      `Сумма: ${i < 3 ? "1 000 000,01" : i === 3 ? "1 000 000,00" : "500 000,00"} ₽`,
    );
    const outcome = await runLocal(
      {
        node: { nodeId: "read", type: "read", config: { extract: "amount" } },
        input: { id: path, version: version(path, statSync(abs)), type: "file", fields: { path } },
        inputs: {},
      },
      ctx,
    );
    if (outcome.status !== "succeeded") throw Error(outcome.failure.code);
    expect(outcome.result.overMillion).toBe(i < 3);
    items.push({ id: String(i), fields: outcome.result });
  }
  const providers = new Map<string, FakeProvider>();
  const app = makeApp(
    { ...env, LUNA_AUTOMATIONS_V1: "1", LUNA_PLUGIN_MODE: "local" },
    { providers },
  );
  try {
    const client = connect(app);
    const session = await client.createSession(workdir);
    const api = client.automations(session);
    const edge = (a: string, b: string, port = "out") => ({
      from: { nodeId: a, port },
      to: { nodeId: b, port: "in" },
    });
    const draft = await api.createDraft({
      title,
      expectedRevision: 0,
      expectedDraftRevision: 0,
      baseVersion: 0,
      requestId: "draft",
      content: AutomationVersion.parse({
        ...content,
        graph: {
          nodes: [
            content.graph.nodes[0],
            {
              nodeId: "check",
              type: "if",
              version: 1,
              config: {},
              inputs: { condition: { kind: "field", nodeId: "start", field: "overMillion" } },
            },
            { nodeId: "group", type: "collect", version: 1, config: {}, inputs: {} },
            {
              nodeId: "out",
              type: "notify",
              version: 1,
              config: { target: "chat", text: "Превышения по договорам" },
              inputs: {},
            },
          ],
          edges: [edge("start", "check"), edge("check", "group", "yes"), edge("group", "out")],
        },
      }),
    });
    const id = draft.automationId;
    await api.publish(draft.draftId, {
      automationId: id,
      baseVersion: 0,
      expectedDraftRevision: draft.revision,
      expectedRevision: draft.definitionRevision,
      confirmed: true,
      requestId: "publish",
    });
    const { definition } = await api.details(id);
    await api.action(id, {
      action: "run",
      expectedRevision: definition.revision,
      requestId: "batch",
      items,
    });
    await waitForRun(client, session, id, 2);
    const groups = app.state.log.automationStore((db) =>
      db.query("SELECT count,state FROM automation_groups").all(),
    );
    expect(groups).toEqual([{ count: 3, state: "sent" }]);
    return {
      above: items.filter((x) => x.fields.overMillion).length,
      notices: notices(app.state, session).length,
      providers: providers.size,
    };
  } finally {
    await shutdown(app);
  }
}

function notices(state: State, session: string) {
  return state.log.automationStore((db) =>
    db.query("SELECT payload FROM events WHERE session_id=? AND type='luna_notice'").all(session),
  );
}

async function waitForRun(client: LunaClient, session: string, id: string, count = 1) {
  const api = client.automations(session);
  for (let i = 0; i < 50; i++) {
    const runs = await api.runs(id);
    if (runs.length === count && runs.every((r) => r.status === "ok")) {
      return;
    }
    await new Promise<void>((done) => setImmediate(done));
  }
  throw Error(JSON.stringify(await api.runs(id)));
}
test("наблюдение · три записи, переименование, удаление и восстановление из копии", async () => {
  const fixture = makeEnv("watch-");
  try {
    expect(await observeChanges(fixture)).toEqual(["one.txt", "two.txt", "offline.txt"]);
  } finally {
    cleanup(fixture.tmp);
  }
});

async function observeChanges({ env, tmp }: AcceptanceFixture) {
  const folder = join(tmp, "box");
  mkdirSync(folder);
  const path = join(folder, "one.txt");
  const profile = { ...env, LUNA_AUTOMATIONS_V1: "1", LUNA_PLUGIN_MODE: "local" };
  const session = "watch";
  const root = canonicalPath(tmp);
  const seen: string[] = [];
  const original = makeApp(profile);
  let now = 1_800_000_000_000;
  async function observe(state: State, id: string, watcher: EventWatcher) {
    const runtime = await state.runtimes.get(session, root);
    const ref = automationSource(state.log, session, id, "start");
    now += 10_000;
    const { runs } = await watcher.pollAutomation(state, runtime, ref, now, () => true);
    return runs.flatMap((run) =>
      state.log.automationStore((db) =>
        db
          .query<{ body: string }, [string]>(
            "SELECT body FROM automation_steps WHERE runId=? ORDER BY seq",
          )
          .all(run.runId)
          .map((row) => {
            const { name } = AutomationItem.parse(JSON.parse(row.body).input).fields;
            if (typeof name !== "string") throw Error("Нет имени файла в событии");
            return name;
          }),
      ),
    );
  }
  const watcher = new EventWatcher();
  let id: string;
  try {
    const { state } = original;
    await state.runtimes.get(session, root);
    const api = state.automations;
    if (!api) throw Error("Нет сервиса");
    const register = (event: string) => {
      const draft = api.save(session, {
        title: event,
        requestId: event,
        expectedRevision: 0,
        expectedDraftRevision: 0,
        baseVersion: 0,
        content: AutomationVersion.parse({
          ...content,
          graph: {
            ...content.graph,
            nodes: [
              {
                nodeId: "start",
                type: "file",
                version: 1,
                inputs: {},
                config: { folder: "box", pattern: "*.txt", event, intervalSeconds: 10 },
              },
              content.graph.nodes[1],
            ],
          },
        }),
      });
      api.publish(session, draft.draftId, {
        automationId: draft.automationId,
        baseVersion: 0,
        expectedRevision: draft.definitionRevision,
        expectedDraftRevision: draft.revision,
        requestId: `publish-${event}`,
        confirmed: true,
      });
      return draft.automationId;
    };
    id = register("written");
    const deleted = register("deleted");
    const poll = () => observe(state, id, watcher);
    expect(await poll()).toEqual([]);
    writeFileSync(path, "Сумма");
    expect(await poll()).toEqual([]);
    appendFileSync(path, ": 1");
    expect(await poll()).toEqual([]);
    appendFileSync(path, " 000 ₽");
    expect(await poll()).toEqual([]);
    seen.push(...(await poll()));
    const renamed = join(folder, "two.txt");
    renameSync(path, renamed);
    expect(await poll()).toEqual([]);
    seen.push(...(await poll()));
    await observe(state, deleted, watcher);
    unlinkSync(renamed);
    expect(await observe(state, deleted, watcher)).toEqual(["two.txt"]);
    expect(await poll()).toEqual([]);
  } finally {
    watcher.stop();
    await shutdown(original);
  }
  const copy = join(tmp, "restore.db");
  if (!env.LUNA_DB) throw Error("Нет тестовой базы");
  copyFileSync(env.LUNA_DB, copy);
  writeFileSync(join(folder, "offline.txt"), "Пока сервер выключен");
  const restored = makeApp({ ...profile, LUNA_DB: copy });
  const next = new EventWatcher();
  try {
    for (let i = 0; i < 3; i++) seen.push(...(await observe(restored.state, id, next)));
    return seen;
  } finally {
    next.stop();
    await shutdown(restored);
  }
}
