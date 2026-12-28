import { expect, spyOn, test } from "bun:test";
import { mkdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalPath, type FakeProvider } from "@luna/core";
import { AutomationVersion } from "@luna/protocol";
import { shutdown } from "../src/server/app.ts";
import { acceptObservation, automationSource } from "../src/server/automation/sources.ts";
import { filePermissions } from "../src/server/automation/workspace.ts";
import { version } from "../src/server/events/files-workspace.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

function edge(from: string, to: string, port = "out") {
  return { from: { nodeId: from, port }, to: { nodeId: to, port: "in" } };
}
function contracts() {
  return AutomationVersion.parse({
    schemaVersion: 1,
    settings: {},
    permissions: [],
    dependencies: [],
    graph: {
      nodes: [
        {
          nodeId: "files",
          type: "file",
          version: 1,
          inputs: {},
          config: { folder: "inbox", pattern: "*.txt", event: "written", intervalSeconds: 10 },
        },
        {
          nodeId: "read",
          type: "read",
          version: 1,
          inputs: {},
          config: { sourceId: "files", extract: "amount" },
        },
        {
          nodeId: "check",
          type: "if",
          version: 1,
          config: {},
          inputs: { condition: { kind: "field", nodeId: "read", field: "overMillion" } },
        },
        { nodeId: "group", type: "collect", version: 1, config: {}, inputs: {} },
        {
          nodeId: "summary",
          type: "notify",
          version: 1,
          config: { target: "chat" },
          inputs: {
            text: { kind: "expression", text: "Договоров свыше 1 млн ₽: {{group.count}}" },
          },
        },
      ],
      edges: [
        edge("files", "read"),
        edge("read", "check"),
        edge("check", "group", "yes"),
        edge("group", "summary"),
      ],
    },
  });
}

test("наблюдаемый read не принимает путь, ссылку или версию через настройки и входы", () => {
  const read = contracts().graph.nodes.find((n) => n.type === "read");
  if (!read) throw Error();
  for (const key of ["path", "file", "expectedVersion"]) {
    expect(() =>
      filePermissions({ ...read, config: { ...read.config, [key]: "outside.txt" } }),
    ).toThrow();
    expect(() =>
      filePermissions({
        ...read,
        inputs: { [key]: { kind: "field", nodeId: "model", field: key } },
      }),
    ).toThrow();
  }
});

async function fixture(content = contracts()) {
  const { tmp, env } = makeEnv("contracts-watch-");
  let now = 1_800_000_000_000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const providers = new Map<string, FakeProvider>();
  try {
    const project = join(tmp, "project");
    const inbox = join(project, "inbox");
    mkdirSync(inbox, { recursive: true });
    const app = makeApp(
      { ...env, LUNA_AUTOMATIONS_V1: "1", LUNA_PLUGIN_MODE: "local" },
      { providers },
    );
    try {
      const { state } = app;
      const session = "contracts";
      await state.runtimes.get(session, canonicalPath(project));
      const api = state.automations;
      if (!api) throw Error("Нет сервиса автоматизаций");
      const draft = api.save(session, {
        title: "Договоры",
        requestId: "create",
        expectedRevision: 0,
        expectedDraftRevision: 0,
        baseVersion: 0,
        content,
      });
      api.publish(session, draft.draftId, {
        automationId: draft.automationId,
        baseVersion: 0,
        expectedRevision: draft.definitionRevision,
        expectedDraftRevision: draft.revision,
        requestId: "publish",
        confirmed: true,
      });
      const rows = (sql: string) => state.log.automationStore((db) => db.query(sql).all());
      const runs = () => rows("SELECT status FROM automation_runs");
      async function tick() {
        now += 10_000;
        state.planner.tick(state, now);
        await settle();
      }
      async function settle() {
        for (let i = 0; i < 10_000; i++) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (
            !rows("SELECT id FROM automation_polls").length &&
            !rows("SELECT runId FROM automation_runs WHERE finishedAt IS NULL").length
          )
            return;
        }
        throw Error(JSON.stringify(runs()));
      }
      return {
        state,
        api,
        id: draft.automationId,
        session,
        project,
        inbox,
        providers,
        rows,
        runs,
        tick,
        settle,
        async [Symbol.asyncDispose]() {
          try {
            await shutdown(app);
          } finally {
            clock.mockRestore();
            cleanup(tmp);
          }
        },
      };
    } catch (error) {
      await shutdown(app);
      throw error;
    }
  } catch (error) {
    clock.mockRestore();
    cleanup(tmp);
    throw error;
  }
}

test("планировщик читает десять договоров и отправляет одну сводку без модели", async () => {
  await using f = await fixture();
  const { tick, rows, runs, project, inbox, session, providers } = f;
  await tick();
  expect(rows("SELECT revision FROM automation_sources")).toEqual([{ revision: 1 }]);
  const names = Array.from(
    { length: 10 },
    (_, i) => `Договор ${i} - ${crypto.randomUUID().slice(0, 8)}.txt`,
  );
  writeFileSync(join(inbox, "skip.csv"), "Сумма: 2000000 ₽");
  writeFileSync(join(project, "outside.txt"), "Сумма: 2000000 ₽");
  const high = [1, 6, 9];
  for (const [i, name] of names.entries()) {
    const amount = high.includes(i) ? "1 000 000,01" : i === 2 ? "1 000 000,00" : "500 000,00";
    writeFileSync(join(inbox, name), `Сумма: ${amount} ₽`);
  }
  await tick();
  expect(runs()).toEqual([]);
  await tick();
  expect(runs()).toEqual([{ status: "ok" }, { status: "ok" }]);
  await tick();
  expect(runs()).toHaveLength(2);
  expect(
    rows(
      "SELECT stepId FROM automation_steps WHERE json_extract(body,'$.nodeId')='read' AND status='succeeded'",
    ),
  ).toHaveLength(10);
  expect(rows("SELECT count,state FROM automation_groups")).toEqual([{ count: 3, state: "sent" }]);
  expect(
    rows(
      "SELECT json_extract(payload,'$.fields.name') AS name FROM automation_members WHERE status='ok' ORDER BY name",
    ),
  ).toEqual(high.map((i) => ({ name: names[i] })));
  expect(
    rows(
      "SELECT session_id,json_extract(payload,'$.text') AS text FROM events WHERE type='luna_notice'",
    ),
  ).toEqual([{ session_id: session, text: "Договоров свыше 1 млн ₽: 3" }]);
  expect(providers.size).toBe(0);
});

test("после приёма снимка повторно проверяет маску, папку, версию, запреты, ссылки и запуск", async () => {
  const content = contracts();
  const read = content.graph.nodes.find((n) => n.type === "read");
  if (!read) throw Error();
  // Отказ в доступе нельзя превратить в обычную ошибку с переходом на другую ветку.
  read.config.onError = "skip";
  await using f = await fixture(content);
  const { state, api, id, session, project, inbox, rows } = f;
  const ref = automationSource(state.log, session, id, "files");
  const paths = [
    "inbox/valid.txt",
    "inbox/change.txt",
    "inbox/deny.txt",
    "inbox/skip.csv",
    "outside.txt",
    "inbox/credentials.txt",
  ];
  if (process.platform !== "win32") paths.push("inbox/link.txt");
  const items = paths.map((path) => {
    const abs = join(project, path);
    writeFileSync(abs, "Сумма: 2000000 ₽");
    return { path, label: path, id: version(path, statSync(abs)) };
  });
  const [batch] = acceptObservation(state.log, ref, 0, { items, cursor: "initial" }, Date.now());
  if (!batch) throw Error("Нет пакета");
  const valid = state.log.automationStore((db) =>
    db
      .query<{ stepId: string }, [string]>(
        "SELECT stepId FROM automation_steps WHERE runId=? AND json_extract(body,'$.input.fields.path')='inbox/valid.txt'",
      )
      .get(batch.runId),
  );
  if (!valid) throw Error("Нет входа");
  const input = api.execution.runs.step(batch.runId, valid.stepId)?.input;
  if (!input) throw Error("Нет входа");
  writeFileSync(join(inbox, "change.txt"), "Сумма: 3000000,50 ₽");
  mkdirSync(join(project, ".luna"), { recursive: true });
  writeFileSync(
    join(project, ".luna", "permissions.toml"),
    'deny = ["read_file:inbox/deny.txt"]\n',
  );
  if (process.platform !== "win32") {
    unlinkSync(join(inbox, "link.txt"));
    symlinkSync(join(project, "outside.txt"), join(inbox, "link.txt"));
  }
  api.action(session, id, {
    action: "run",
    requestId: "copy",
    expectedRevision: api.get(session, id).definition.revision,
    items: [input],
  });
  await f.settle();
  expect(
    rows(
      "SELECT runId FROM automation_steps WHERE json_extract(body,'$.nodeId')='read' AND status='succeeded'",
    ),
  ).toEqual([{ runId: batch.runId }]);
  expect(
    rows(
      "SELECT stepId FROM automation_steps WHERE json_extract(body,'$.nodeId')='read' AND status='failed'",
    ),
  ).toHaveLength(paths.length);
  expect(
    rows(
      "SELECT json_extract(payload,'$.fields.name') AS name FROM automation_members WHERE status='ok'",
    ),
  ).toEqual([{ name: "valid.txt" }]);
  expect(f.providers.size).toBe(0);
});

test("недостижимый или удалённый источник отклоняется при публикации до чтения", async () => {
  for (const deleted of [false, true]) {
    const content = contracts();
    const file = content.graph.nodes.find((n) => n.type === "file");
    const read = content.graph.nodes.find((n) => n.type === "read");
    if (!file || !read) throw Error();
    if (deleted) file.config.event = "deleted";
    else read.config.sourceId = "orphan";
    const publish = async () => {
      await using f = await fixture(content);
      return f.id;
    };
    await expect(publish()).rejects.toThrow("invalid_graph");
  }
});
