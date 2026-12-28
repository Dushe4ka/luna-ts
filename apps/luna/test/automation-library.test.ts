import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { EventLog, toAbsPath } from "@luna/core";
import { AutomationBlocks } from "../../../packages/core/src/store/automation-blocks.ts";
import {
  exportBlock,
  fromCode,
  fromDescription,
  importBlock,
  pack,
} from "../src/server/automation/library.ts";

const scope = { sessionId: "chat", ownerId: "user", projectId: "project" };
const meta = {
  name: "Сумма",
  description: "Сложить",
  icon: "plus",
  category: "Данные",
  scope: "project" as const,
  favorite: true,
};
const node = (nodeId: string) => ({
  nodeId,
  type: "calculate",
  config: {},
  version: 1,
  inputs: {},
});
const edge = (a: string, b: string) => ({
  from: { nodeId: a, port: "out" },
  to: { nodeId: b, port: "in" },
});
test("выделение сохраняет внутренние связи и строит порты", () => {
  const draft = pack({
    ...meta,
    graph: {
      nodes: ["a", "b", "c", "d"].map(node),
      edges: [edge("a", "b"), edge("b", "c"), edge("c", "d")],
    },
    selection: ["b", "c"],
  });
  expect(draft.inputs).toEqual([{ name: "in", nodeId: "b", port: "in" }]);
  expect(draft.outputs).toEqual([{ name: "out", nodeId: "c", port: "out" }]);
  expect(draft.source).toEqual({
    kind: "graph",
    graph: { nodes: [node("b"), node("c")], edges: [edge("b", "c")] },
  });
  expect(importBlock(exportBlock(draft))).toEqual(draft);
});
function publishedBlocks(log: EventLog) {
  log.create(toAbsPath(tmpdir()), { id: scope.sessionId });
  const lib = log.automationStore((db) => new AutomationBlocks(db, scope));
  const v1 = lib.publish(fromDescription(meta));
  const v2 = lib.publish(fromDescription({ ...meta, description: "Сложить два числа" }), v1);
  const a = log.automations();
  const ids = Array.from({ length: 15 }, (_, i) => {
    const d = a.draft({
      ...scope,
      requestId: `create${i}`,
      expectedRevision: 0,
      baseVersion: 0,
      expectedDraftRevision: 0,
      title: "test",
      content: {
        dependencies: [v1],
        graph: { nodes: [{ ...node("x"), type: "block", config: { ...v1 } }], edges: [] },
      },
    });
    const cmd = {
      ...scope,
      automationId: d.automationId,
      draftId: d.draftId,
      baseVersion: 0,
      expectedRevision: d.definitionRevision,
      expectedDraftRevision: d.revision,
      requestId: `publish${i}`,
      ticketId: `ticket${i}`,
      ticketExpiresAt: 4000000000000,
    };
    return a.publish(cmd, {
      ...scope,
      id: `g${i}`,
      automationId: d.automationId,
      version: 1,
      revision: 1,
      mode: "ask",
      permissions: [],
    }).automationId;
  });
  return { lib, v1, v2, a, ids };
}

test("подтверждение не переносится на пересозданный черновик той же ревизии", () => {
  const log = new EventLog(":memory:");
  try {
    const { lib, v2, a, ids } = publishedBlocks(log);
    const [first, automationId] = ids;
    if (!first || !automationId) throw Error();
    const base = {
      ...scope,
      automationId,
      expectedRevision: 2,
      baseVersion: 1,
      expectedDraftRevision: 0,
    };
    const old = a.draft({ ...base, requestId: "old" });
    const command = {
      ref: v2,
      requestId: "upgrade",
      confirmed: true as const,
      automationIds: [first, automationId],
      revisions: [
        {
          automationId: first,
          expectedRevision: 2,
          expectedDraftId: null,
          expectedDraftRevision: 0,
        },
        {
          automationId,
          expectedRevision: 2,
          expectedDraftId: old.draftId,
          expectedDraftRevision: old.revision,
        },
      ],
    };
    a.discard({
      ...base,
      requestId: "discard",
      draftId: old.draftId,
      expectedDraftRevision: old.revision,
    });
    const replacement = a.draft({ ...base, requestId: "replacement", title: "Новая работа" });
    expect(replacement.draftId).not.toBe(old.draftId);
    expect(replacement.revision).toBe(old.revision);
    expect(() => lib.proposeUpgrade(command)).toThrow("block_changed");
    expect(a.get("chat", first)?.draftId).toBeNull();
    expect(a.getDraft("chat", replacement.draftId)).toEqual(replacement);
  } finally {
    log.close();
  }
});

test("15 опубликованных схем, два новых черновика, без переключения текущих версий", () => {
  const log = new EventLog(":memory:");
  try {
    const { lib, v1, v2, a, ids } = publishedBlocks(log);
    expect(lib.usages(v1)).toHaveLength(15);
    const command = (automationIds: string[]) => ({
      requestId: "upgrade",
      ref: v2,
      confirmed: true as const,
      automationIds,
      revisions: automationIds.map((automationId) => ({
        automationId,
        expectedRevision: 2,
        expectedDraftId: null,
        expectedDraftRevision: 0,
      })),
    });
    expect(() => lib.proposeUpgrade(command([ids[0] ?? "", "foreign"]))).toThrow();
    expect(lib.usages(v2)).toHaveLength(0);
    const changed = lib.proposeUpgrade(command(ids.slice(0, 2)));
    expect(lib.proposeUpgrade(command(ids.slice(0, 2)))).toEqual(changed);
    expect(changed[0]?.content.graph.nodes[0]?.config).toEqual(v2);
    const running = ids.map((id) => a.version("chat", id, 1)?.content.dependencies[0]?.version);
    expect([
      lib.usages(v1).length,
      lib.usages(v2).length,
      running.filter((v) => v !== 1).length,
    ]).toEqual([13, 2, 0]);
    expect(lib.compare(v1, v2)).toContain("description");
    expect(lib.rollback(v1)).toEqual(fromDescription(meta));
    expect(() => lib.publish({ ...fromDescription(meta), dependencies: [v1] }, v2)).toThrow();
    expect(() => lib.publish(fromDescription(meta), v1)).toThrow();
    const other = log.automationStore(
      (db) => new AutomationBlocks(db, { ...scope, projectId: "other" }),
    );
    expect(other.list()).toHaveLength(0);
    lib.publish(fromDescription({ ...meta, scope: "global" }));
    expect(other.list()).toHaveLength(1);
  } finally {
    log.close();
  }
});
test("локальный пакет проверяет целостность, типы, размер и не запускает код", () => {
  const d = fromCode(meta, "javascript", "throw Error('не исполнять')");
  const pkg = exportBlock(d);
  expect(importBlock(pkg)).toEqual(d);
  expect(() => importBlock({ ...pkg, path: "../block.json" })).toThrow();
  expect(() => importBlock({ ...pkg, bytes: new Uint8Array(1048577) })).toThrow();
  expect(() =>
    importBlock({
      ...pkg,
      bytes: Buffer.from(Buffer.from(pkg.bytes).toString().replace("Сумма", "Замена")),
    }),
  ).toThrow();
  for (const description of [
    "/Users/private/data",
    "C:\\private\\data",
    "Bearer abcd",
    "sk-abcdefghijklmnop",
    "password=abc",
  ])
    expect(() => exportBlock({ ...d, description })).toThrow();
  for (const key of ["recipient", "permissions", "samples", "token", "connectionId", "logs"]) {
    expect(() => {
      const dirty = pack({
        ...meta,
        graph: {
          nodes: [{ ...node("x"), config: { [key]: { kind: "recipient", ref: "user" } } }],
          edges: [],
        },
        selection: ["x"],
      });
      exportBlock(dirty);
    }).toThrow();
  }
});

test("вход и выход по ссылкам полей, запрет внешнего адресата и подмены зависимости", () => {
  const graph = {
    nodes: [
      node("x"),
      { ...node("y"), inputs: { price: { kind: "field" as const, nodeId: "x", field: "value" } } },
      { ...node("z"), inputs: { amount: { kind: "field" as const, nodeId: "y", field: "total" } } },
    ],
    edges: [],
  };
  const result = pack({ ...meta, graph, selection: ["y"] });
  expect(result.inputs[0]?.port).toBe("price");
  expect(result.outputs[0]?.port).toBe("total");
  expect(graph.nodes[1]?.inputs).toMatchObject({ price: { kind: "field" } });
  const log = new EventLog(":memory:");
  try {
    const lib = log.automationStore((db) => new AutomationBlocks(db, scope));
    const ref = lib.publish(result);
    const nested = pack({
      ...meta,
      graph: { nodes: [{ ...node("nested"), type: "block", config: { ...ref } }], edges: [] },
      selection: ["nested"],
    });
    const pkg = exportBlock(nested);
    expect(() => importBlock(pkg)).toThrow();
    expect(() => importBlock(pkg, () => fromDescription(meta))).toThrow();
    expect(importBlock(pkg, (r) => lib.read(r))).toEqual(nested);
    expect(() => lib.publish({ ...nested, scope: "global" })).toThrow();
  } finally {
    log.close();
  }
});

import { shutdown } from "../src/server/app.ts";
import { dynamicCards } from "../src/server/automation/catalog.ts";
import { blockLibrary } from "../src/server/automation/library.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

test("динамические карточки включают только актуальную версию своего блока", async () => {
  const { tmp, env } = makeEnv();
  const app = makeApp(env);
  try {
    app.state.log.create(toAbsPath(tmp), { id: "local" });
    const lib = blockLibrary(app.state, "local");
    const v1 = lib.publish(fromDescription(meta));
    const v2 = lib.publish(fromCode(meta, "python", "print(5)"), v1);
    const cards = dynamicCards(app.state, "local").filter((c) => c.title === meta.name);
    expect(cards.map((c) => c.version)).toEqual([2]);
    expect(cards[0]?.type).toContain(v2.digest);
    expect(cards[0]?.unavailable).toContain("изоляц");
  } finally {
    await shutdown(app);
    cleanup(tmp);
  }
});
