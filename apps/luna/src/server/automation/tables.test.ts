import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { LunaClient } from "@luna/client";
import { type AutomationNode, AutomationTableCommand } from "@luna/protocol";
import { cleanup, makeApp, makeEnv } from "../../../test/support/server.ts";
import { shutdown } from "../app.ts";
import { makeTrustCheck } from "../trust.ts";
import { executeRecords, recordsPermissions, recordsScope, validateRecords } from "./tables.ts";
import { tableStore } from "./tables-store.ts";

const scope = { ownerId: "local", projectId: "project" };
const table = "Заказы";
const key = "Z-018";
const value = { amount: 120, paid: false };
function block(operation: string, options: AutomationNode["config"] = {}): AutomationNode {
  const inputs: AutomationNode["inputs"] = {};
  if (operation !== "list") inputs.key = { kind: "literal", value: key };
  if (operation === "upsert") inputs.value = { kind: "literal", value };
  return {
    nodeId: "orders",
    type: "records",
    version: 1,
    config: { table, operation, ...options },
    inputs,
  };
}

let db: Database;
beforeEach(() => {
  db = new Database(":memory:");
});
afterEach(() => db.close());

test("повтор заказа не меняет ревизию, чтение изолировано по таблице, владельцу и проекту", () => {
  const node = block("upsert");
  executeRecords(db, scope, node, { key, value }, false);
  const original = tableStore(db, scope, { operation: "list", table });
  executeRecords(db, scope, node, { key, value: { paid: false, amount: 120 } }, false);
  expect(tableStore(db, scope, { operation: "list", table })).toEqual(original);
  expect(original.rows).toHaveLength(1);
  for (const other of [
    { ...scope, ownerId: "other" },
    { ...scope, projectId: "other" },
  ]) {
    expect(executeRecords(db, other, block("get"), { key }, false).found).toBe(false);
    executeRecords(db, other, node, { key, value: null }, false);
    expect(executeRecords(db, other, block("get"), { key }, false)).toEqual({
      key,
      found: true,
      value: null,
    });
    executeRecords(db, other, block("delete"), { key }, false);
  }
  expect(executeRecords(db, scope, block("get", { table: "Другое" }), { key }, false).found).toBe(
    false,
  );
  expect(executeRecords(db, scope, block("get"), { key }, false).value).toEqual(value);
  executeRecords(db, scope, node, { key, value: 0 }, false);
  expect(executeRecords(db, scope, block("get"), { key }, false).value).toBe(0);
  expect(executeRecords(db, scope, block("delete"), { key }, false).deleted).toBe(true);
  expect(executeRecords(db, scope, block("delete"), { key }, false).deleted).toBe(false);
  expect(executeRecords(db, scope, block("list"), {}, false)).toMatchObject({ count: 0, rows: [] });
});

test("проба не создаёт схему, не показывает рабочие строки, откат шага отменяет запись", () => {
  const save = () => executeRecords(db, scope, block("upsert"), { key, value }, false);
  expect(executeRecords(db, scope, block("upsert"), { key, value }, true).saved).toBe(false);
  expect(db.query("SELECT name FROM sqlite_schema").all()).toEqual([]);
  expect(
    db.transaction(() => {
      save();
      throw Error("expired_lease");
    }),
  ).toThrow("expired_lease");
  expect(db.query("SELECT name FROM sqlite_schema").all()).toEqual([]);
  save();
  expect(executeRecords(db, scope, block("get"), { key }, true).found).toBe(false);
  expect(executeRecords(db, scope, block("list"), {}, true).rows).toEqual([]);
  executeRecords(db, scope, block("delete"), { key }, true);
  expect(executeRecords(db, scope, block("get"), { key }, false).value).toEqual(value);
});

test("литеральный поиск и курсор не пропускают строки после удаления на предыдущей странице", () => {
  const quoted = "Заказы ' %_?";
  const keys = ["а%_1", "а%_2", "а%_3", "а11", "б%_4", "в2"];
  for (const k of keys)
    executeRecords(db, scope, block("upsert", { table: quoted }), { key: k, value }, false);
  const options = { table: quoted, search: "%_", limit: 2 };
  const first = executeRecords(db, scope, block("list", options), {}, false);
  expect(first).toMatchObject({ count: 2, next: keys[1] });
  executeRecords(db, scope, block("delete", { table: quoted }), { key: keys[0] ?? "" }, false);
  const last = executeRecords(
    db,
    scope,
    block("list", { ...options, after: String(first.next) }),
    {},
    false,
  );
  expect(last).toMatchObject({ count: 2, next: null, rows: [{ key: keys[2] }, { key: keys[4] }] });
  for (let i = 0; i < 10; i++)
    executeRecords(db, scope, block("upsert"), { key: i, value: "я".repeat(32000) }, false);
  const large = tableStore(db, scope, { operation: "list", table });
  expect(large.rows).toHaveLength(8);
  expect(large.next).toBe("7");
});

test("права на точное имя и действие, отказ до записи при некорректных данных", () => {
  expect(recordsPermissions(block("get"))[0]?.kind).toBe("read");
  expect(recordsPermissions(block("upsert"))[0]?.kind).toBe("write");
  expect(recordsPermissions(block("delete"))).not.toEqual(
    recordsPermissions(block("delete", { table: "Архив" })),
  );
  expect(recordsPermissions({ ...block("list"), type: "table" })).toEqual([]);
  for (const invalid of [
    block("update"),
    block("get", { table: " " }),
    block("list", { ownerId: "other" }),
    block("list", { limit: 101 }),
    block("list", { limit: 0 }),
    { ...block("upsert"), inputs: {} },
  ]) {
    expect(() => validateRecords(invalid)).toThrow("invalid_records");
  }
  for (const bad of ["", " ", "bad\0", {}, 1.2, false, null, "а".repeat(257)]) {
    expect(() => executeRecords(db, scope, block("upsert"), { key: bad, value }, false)).toThrow(
      "invalid_records",
    );
  }
  expect(() => executeRecords(db, scope, block("upsert"), { key }, false)).toThrow();
  expect(() =>
    executeRecords(db, scope, block("upsert"), { key, value: "я".repeat(32768) }, false),
  ).toThrow();
  expect(AutomationTableCommand.safeParse({ operation: "delete", table, key }).success).toBe(false);
  expect(db.query("SELECT name FROM sqlite_schema").all()).toEqual([]);
});

test("ручное редактирование, переименование и удаление защищены от устаревшего снимка", () => {
  const create = tableStore(db, scope, { operation: "create", table });
  const add = { operation: "upsert", table, key, value, expectedRevision: null } as const;
  const row = tableStore(db, scope, add).rows[0];
  if (!row) throw Error("missing_row");
  expect(() => tableStore(db, scope, add)).toThrow("table_changed");
  tableStore(db, scope, { ...add, value: 0, expectedRevision: row.revision });
  const del = { operation: "delete", table, key, expectedRevision: row.revision } as const;
  expect(() => tableStore(db, scope, del)).toThrow("table_changed");
  const drop = {
    operation: "drop",
    table,
    confirmed: true,
    expectedRevision: create.tables[0]?.revision ?? "",
  } as const;
  expect(() => tableStore(db, scope, drop)).toThrow("table_changed");
  const current = tableStore(db, scope, { operation: "tables" }).tables[0];
  if (!current) throw Error("missing_table");
  const renamed = tableStore(db, scope, {
    operation: "rename",
    table,
    name: "Архив",
    expectedRevision: current.revision,
  });
  expect(tableStore(db, scope, { operation: "get", table: "Архив", key }).rows[0]?.value).toBe(0);
  tableStore(db, scope, {
    ...drop,
    table: "Архив",
    expectedRevision: renamed.tables[0]?.revision ?? "",
  });
  expect(tableStore(db, scope, { operation: "tables" }).tables).toEqual([]);
  expect(db.query("SELECT * FROM automation_records").all()).toEqual([]);
});

test("офлайн через LunaClient: проба, публикация, два запуска заказа, сверка прав и перезапуск", async () => {
  const { env, tmp } = makeEnv("luna-records-");
  const local = { ...env, LUNA_AUTOMATIONS_V1: "1", LUNA_PLUGIN_MODE: "local" };
  const built: string[] = [];
  let external = 0;
  const options = {
    built,
    providerFetch: async () => {
      external++;
      throw Error("offline");
    },
  };
  let app = makeApp(local, options);
  const connect = () =>
    new LunaClient({
      baseUrl: "http://localhost",
      token: "t",
      fetch: async (url, init) => {
        if (new URL(url).origin !== "http://localhost") return options.providerFetch();
        return app.fetch(new Request(url, init));
      },
    });
  let client = connect();
  try {
    expect(app.state.environment.localOnly).toBe(true);
    const { sessionId: session, workdir } = await client.automationScope({
      kind: "project",
      workdir: tmp,
    });
    const api = client.automations(session);
    const read = { operation: "list", table } as const;
    const node = block("upsert");
    node.inputs.key = { kind: "field", nodeId: "start", field: "order" };
    node.inputs.value = { kind: "field", nodeId: "start", field: "amount" };
    const draft = await api.createDraft({
      title: table,
      requestId: "create",
      expectedRevision: 0,
      expectedDraftRevision: 0,
      baseVersion: 0,
      content: {
        schemaVersion: 1,
        settings: {},
        permissions: [],
        dependencies: [],
        graph: {
          nodes: [
            { nodeId: "start", type: "manual", version: 1, config: {}, inputs: {} },
            node,
            {
              ...block("get"),
              nodeId: "verify",
              inputs: { key: { kind: "field", nodeId: "orders", field: "key" } },
            },
          ],
          edges: [
            { from: { nodeId: "start", port: "out" }, to: { nodeId: "orders", port: "in" } },
            { from: { nodeId: "orders", port: "out" }, to: { nodeId: "verify", port: "in" } },
          ],
        },
      },
    });
    const { draftId, automationId } = draft;
    const review = {
      automationId,
      expectedRevision: draft.definitionRevision,
      expectedDraftRevision: draft.revision,
      baseVersion: 0,
    };
    expect(await api.validate(draftId, review)).toMatchObject({ valid: true, issues: [] });
    const trial = await api.debug(automationId, {
      action: "run",
      version: 0,
      draftRevision: draft.revision,
      source: "start",
      input: { id: "example", fields: { order: key, amount: 999 } },
    });
    expect(trial.status).toBe("ok");
    expect((await api.table(read)).tables).toEqual([]);
    const version = await api.publish(draftId, {
      ...review,
      requestId: "publish",
      confirmed: true,
    });
    const grant = app.state.log.automations().grant(session, automationId, version.version);
    expect(grant?.permissions).toContainEqual(recordsPermissions(node)[0]);
    if (!grant) throw Error("missing_grant");
    const lease = {
      run: {
        sessionId: session,
        automationId,
        version: version.version,
        runId: "test",
        grantId: grant.id,
        grantRevision: grant.revision,
        trigger: { type: "manual" as const, nodeId: "start" },
      },
    };
    expect(() => recordsScope(app.state, lease, block("upsert", { table: "Архив" }))).toThrow(
      "not_found",
    );
    lease.run.grantRevision++;
    expect(() => recordsScope(app.state, lease, node)).toThrow("not_found");
    const run = (requestId: string) =>
      api.action(automationId, {
        action: "run",
        expectedRevision: version.revision,
        requestId,
        items: [{ id: "order", fields: { order: key, amount: 120 } }],
      });
    let revision: string | undefined;
    for (const requestId of ["once", "repeat"]) {
      const answer = await run(requestId);
      expect(await run(requestId)).toEqual(answer);
      for (let i = 0; i < 50; i++) {
        if (
          (await api.runs(automationId)).some((r) => r.runId === answer.runId && r.status === "ok")
        )
          break;
        await Bun.sleep(5);
      }
      expect((await api.runs(automationId)).find((r) => r.runId === answer.runId)?.status).toBe(
        "ok",
      );
      const page = await api.table(read);
      expect(page.rows).toHaveLength(1);
      expect(page.rows[0]).toMatchObject({ key, value: 120 });
      if (revision) expect(page.rows[0]?.revision).toBe(revision);
      revision = page.rows[0]?.revision;
    }
    expect(await api.runs(automationId)).toHaveLength(2);
    const sibling = await client.createSession(workdir);
    expect((await client.automations(sibling).table(read)).rows[0]?.revision).toBe(revision);
    const other = join(tmp, "other");
    mkdirSync(other);
    const otherApi = client.automations(await client.createSession(other));
    expect((await otherApi.table(read)).rows).toEqual([]);
    const spoof = await app.request(`/sessions/${session}/automations/tables`, {
      method: "POST",
      headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
      body: JSON.stringify({ ...read, ownerId: "local", projectId: grant?.projectId }),
    });
    expect(spoof.status).toBe(422);
    if (!revision) throw Error("missing_revision");
    const edit = {
      operation: "upsert",
      table,
      key,
      value: 125,
      expectedRevision: revision,
    } as const;
    expect((await api.table(edit)).rows[0]?.value).toBe(125);
    await expect(api.table(edit)).rejects.toMatchObject({ status: 409 });
    await run("once");
    expect((await api.table(read)).rows[0]?.value).toBe(125);
    client.close();
    await shutdown(app);
    app = makeApp(local, options);
    client = connect();
    const restored = client.automations(session);
    const row = (await restored.table({ operation: "get", table, key })).rows[0];
    expect(row?.value).toBe(125);
    if (!row) throw Error("missing_row");
    await restored.table({ operation: "delete", table, key, expectedRevision: row.revision });
    expect((await restored.table(read)).rows).toEqual([]);
    app.state.runtimes.deleting.add(session);
    await expect(restored.table(read)).rejects.toMatchObject({ status: 404 });
    expect(external).toBe(0);
    expect(built).toEqual([]);
  } finally {
    client.close();
    await shutdown(app);
    cleanup(tmp);
  }
});

test("личные таблицы изолированы, отзыв доверия запрещает чтение и запись без перезапуска", async () => {
  const { env, tmp } = makeEnv("luna-records-access-");
  env.LUNA_AUTOMATIONS_V1 = "1";
  env.LUNA_PLUGIN_MODE = "local";
  const app = makeApp(env, { trustCheck: makeTrustCheck(env) });
  const client = new LunaClient({
    baseUrl: "http://localhost",
    token: "t",
    fetch: async (url, init) => app.fetch(new Request(url, init)),
  });
  try {
    const path = join(tmp, "data");
    mkdirSync(path);
    const { workdir } = await client.addProject(path);
    const target = await client.automationScope({ kind: "project", workdir });
    const api = client.automations(target.sessionId);
    const personal = client.automations(
      (await client.automationScope({ kind: "personal" })).sessionId,
    );
    const get = { operation: "get", table, key } as const;
    const save = { operation: "upsert", table, key, value, expectedRevision: null } as const;
    await api.table(save);
    expect((await personal.table(get)).rows).toEqual([]);
    await personal.table({ ...save, value: false });
    expect((await api.table(get)).rows[0]?.value).toEqual(value);
    await client.removeProject(workdir);
    await expect(api.table(get)).rejects.toMatchObject({ status: 404 });
    await expect(api.table({ ...save, key: "Other" })).rejects.toMatchObject({ status: 404 });
    expect((await personal.table(get)).rows[0]?.value).toBe(false);
  } finally {
    client.close();
    await shutdown(app);
    cleanup(tmp);
  }
});
