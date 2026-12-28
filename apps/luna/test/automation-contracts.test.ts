import { expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalPath, type FakeProvider } from "@luna/core";
import { AutomationVersion } from "@luna/protocol";
import { shutdown } from "../src/server/app.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

const names = Array.from({ length: 10 }, (_, i) => `contract-${i}.txt`);
function edge(from: string, to: string, port = "out") {
  return { from: { nodeId: from, port }, to: { nodeId: to, port: "in" } };
}
function contracts() {
  // Сервер выдаёт право чтения на конкретный путь при публикации.
  const routes = names.map((name, i) => ({
    name,
    port: `file${i}`,
    read: `read${i}`,
    check: `check${i}`,
  }));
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
          nodeId: "route",
          type: "switch",
          version: 1,
          config: { cases: routes.map((r) => r.port) },
          inputs: Object.fromEntries(
            routes.map(({ name, port }) => [
              port,
              { kind: "expression", text: `{{files.name == "${name}"}}` },
            ]),
          ),
        },
        ...routes.flatMap(({ name, read, check }) => [
          {
            nodeId: read,
            type: "read",
            version: 1,
            inputs: {},
            config: { path: `inbox/${name}`, extract: "amount" },
          },
          {
            nodeId: check,
            type: "if",
            version: 1,
            config: {},
            inputs: { condition: { kind: "field", nodeId: read, field: "overMillion" } },
          },
        ]),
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
        edge("files", "route"),
        ...routes.flatMap(({ port, read, check }) => [
          edge("route", read, port),
          edge(read, check),
          edge(check, "group", "yes"),
        ]),
        edge("group", "summary"),
      ],
    },
  });
}

test("планировщик читает десять договоров и отправляет одну сводку без модели", async () => {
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
        content: contracts(),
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
      await tick();
      expect(rows("SELECT revision FROM automation_sources")).toEqual([{ revision: 1 }]);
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
        rows(`SELECT json_extract(body,'$.nodeId') AS node FROM automation_steps
              WHERE node LIKE 'read%' AND status='succeeded' ORDER BY node`),
      ).toEqual(names.map((_, i) => ({ node: `read${i}` })));
      expect(rows("SELECT count,state FROM automation_groups")).toEqual([
        { count: 3, state: "sent" },
      ]);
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
    } finally {
      await shutdown(app);
    }
  } finally {
    clock.mockRestore();
    cleanup(tmp);
  }
});
