import { expect, test } from "bun:test";
import {
  AutomationAcceptedItem,
  AutomationBlockDescriptor,
  AutomationError,
  AutomationGrant,
  AutomationItem,
  AutomationNode,
  AutomationParseError,
  AutomationRun,
  type AutomationVersion,
  parseAcceptedItem,
  parseVersion,
  ScheduleInput,
} from "../src/index.ts";

const file = { kind: "file", ref: "f_1", version: "v1" } as const;
const edge = {
  from: { nodeId: "files", port: "out" },
  to: { nodeId: "read", port: "in" },
};
const draft = {
  schemaVersion: 1,
  graph: {
    nodes: [
      { nodeId: "files", type: "file", version: 1, config: {}, inputs: {} },
      { nodeId: "start", type: "manual", version: 1, config: {}, inputs: {} },
      {
        nodeId: "read",
        type: "read",
        version: 1,
        config: {},
        inputs: { document: { kind: "literal", value: file } },
      },
    ],
    edges: [edge, { ...edge, from: { nodeId: "start", port: "out" } }],
  },
  settings: {},
  dependencies: [],
  permissions: [],
} satisfies AutomationVersion;

function rejected(raw: unknown): AutomationParseError {
  try {
    parseVersion(raw);
  } catch (error) {
    if (error instanceof AutomationParseError) return error;
    throw error;
  }
  throw new Error("Accepted invalid automation");
}

test("preserves independent triggers and a versioned file, distinguishes invalid ports and future formats", () => {
  const valid = parseVersion(draft);
  const bad = rejected({
    ...draft,
    graph: { ...draft.graph, edges: [{ ...edge, to: { nodeId: "read", port: "" } }] },
  });
  const unknown = rejected({ ...draft, schemaVersion: 2 });
  expect([valid.schemaVersion, bad.code, unknown.code]).toEqual([
    1,
    "invalid_port",
    "unsupported_version",
  ]);
  expect(valid).toEqual(draft);
  expect(bad.nodeId).toBe("read");
  expect(bad.field).toBe("graph.edges.0.to.port");
});

test("typed catalog ports distinguish data from transitions, even with identical labels", () => {
  const port = { type: "number", label: "Сумма", required: true, multiple: false } as const;
  const descriptor: AutomationBlockDescriptor = {
    type: "filter",
    version: 1,
    trigger: false,
    inputs: { left: port, right: port, in: { type: "flow" } },
    outputs: { out: { type: "flow" } },
    network: false,
    tools: [],
    effects: [],
    preview: "pure",
  };
  expect(AutomationBlockDescriptor.parse(descriptor)).toEqual(descriptor);
  expect(
    AutomationBlockDescriptor.safeParse({ ...descriptor, outputs: { out: { type: "bogus" } } })
      .success,
  ).toBe(false);
});

test("reference types and bindings round trip but cannot carry paths or raw recipients", () => {
  const recipient = { kind: "recipient", ref: "delivery_1" };
  const bindings = {
    msg: { kind: "field", nodeId: "read", field: "text", default: null },
    title: { kind: "expression", text: "Договор {{files.name}}" },
    extra: { kind: "auto" },
  } satisfies AutomationNode["inputs"];
  const node: AutomationNode = {
    nodeId: "send",
    type: "notify",
    version: 1,
    config: { recipient },
    inputs: bindings,
  };
  const version = { ...draft, graph: { ...draft.graph, nodes: [...draft.graph.nodes, node] } };
  expect(parseVersion(version)).toEqual(version);
  for (const config of [
    { recipient: "@someone" },
    { recipient: 123 },
    { chatId: "-100000" },
    { recipient: { ...recipient, address: "@someone" } },
    { attachment: [{ ...file, path: "/tmp/file" }] },
  ]) {
    expect(AutomationNode.safeParse({ ...node, config }).success).toBe(false);
  }
  const item = { id: "one", fields: { doc: file, data: [null, true, 0, { name: "a" }] } };
  expect(AutomationItem.parse(item)).toEqual(item);
  expect(
    AutomationItem.safeParse({ ...item, fields: { doc: { kind: "file", ref: "f_1" } } }).success,
  ).toBe(false);
});

test("grants, sources and run outcomes keep version, source and delivery independent", () => {
  const grant: AutomationGrant = {
    id: "g1",
    automationId: "a",
    version: 3,
    revision: 1,
    ownerId: "owner",
    projectId: "p",
    sessionId: "s",
    mode: "ask",
    permissions: [{ kind: "read", resource: "inbox" }],
  };
  expect(AutomationGrant.parse(grant)).toEqual(grant);
  expect(AutomationGrant.safeParse({ ...grant, mode: "yolo" }).success).toBe(false);
  const trigger = { nodeId: "files", type: "file" } as const;
  const run: AutomationRun = {
    id: "r",
    automationId: "a",
    version: 3,
    trigger,
    startedAt: 1,
    status: "partial",
    finishedAt: 2,
    delivery: "unknown",
  };
  expect(AutomationRun.parse(run)).toEqual(run);
  expect(AutomationRun.safeParse({ ...run, status: "running" }).success).toBe(false);
  expect(AutomationRun.safeParse({ ...run, trigger: { ...trigger, type: "notify" } }).success).toBe(
    false,
  );
});

test("an unfinished draft is valid, missing transition names use out/in, explicit invalid names fail", () => {
  const empty = { ...draft, graph: { nodes: [], edges: [] } };
  expect(parseVersion(empty)).toEqual(empty);
  const graph = { ...draft.graph, edges: [{ from: { nodeId: "files" }, to: { nodeId: "read" } }] };
  expect(parseVersion({ ...draft, graph }).graph.edges).toEqual([edge]);
  for (const port of [null, 5, " ", "out\n", "x".repeat(257)]) {
    const edges = [{ ...edge, from: { ...edge.from, port } }];
    expect(rejected({ ...draft, graph: { ...graph, edges } })).toMatchObject({
      code: "invalid_port",
      field: "graph.edges.0.from.port",
      nodeId: "files",
    });
  }
});

test("rejects unknown fields and client claims of authority at strict boundaries", () => {
  const node = { nodeId: "x", type: "manual", version: 1, config: {}, inputs: {} };
  for (const raw of [
    { ...draft, ownerId: "injected" },
    { ...draft, settings: { admin: true } },
    { ...draft, graph: { ...draft.graph, positions: [] } },
    { ...draft, graph: { nodes: [{ ...node, network: false }], edges: [] } },
    { ...draft, graph: { ...draft.graph, edges: [{ ...edge, unsafe: true }] } },
    {
      ...draft,
      graph: { ...draft.graph, edges: [{ ...edge, to: { ...edge.to, label: "name" } }] },
    },
    { ...draft, dependencies: [{ blockId: "b", version: 2, digest: "v2", allowed: true }] },
    { ...draft, permissions: [{ kind: "read", resource: "inbox", mode: "full" }] },
  ])
    expect(rejected(raw).code).toBe("unknown_field");

  const raw = { ...draft, graph: { nodes: [{ ...node, secret: "never-echo-this" }], edges: [] } };
  const error = rejected(raw);
  expect(error).toMatchObject({ status: 422, field: "graph.nodes.0.secret", nodeId: "x" });
  expect(JSON.stringify(error)).not.toContain("never-echo-this");
});

test("limits apply to the wire graph, dependencies pin actual versions and settings cannot carry grants", () => {
  const pin = { blockId: "my-block", version: 1, digest: "sha256:abc" };
  const content = {
    ...draft,
    dependencies: [pin],
    settings: { miss: "queue", maxConcurrent: 3 },
  } as const;
  expect(parseVersion(content).dependencies).toEqual([pin]);
  for (const raw of [
    null,
    "{}",
    { ...draft, schemaVersion: "1" },
    { ...draft, schemaVersion: 1.5 },
    { ...draft, graph: { ...draft.graph, nodes: Array(257).fill(draft.graph.nodes[0]) } },
    { ...draft, graph: { ...draft.graph, edges: Array(513).fill(edge) } },
    { ...draft, settings: { maxConcurrent: 0 } },
    { ...draft, dependencies: [{ ...pin, version: "latest" }] },
    { ...draft, dependencies: [{ blockId: "b", version: 1 }] },
    { ...draft, permissions: [{ kind: "notify", recipient: "@someone" }] },
  ])
    expect(rejected(raw).code).toBe("invalid_version");
  expect(rejected({ schemaVersion: 99, future: true }).code).toBe("unsupported_version");
});

test("a notification cannot bypass a fixed server recipient through bindings, aliases or raw secrets", () => {
  const node = { nodeId: "n", type: "notify", version: 1, config: {}, inputs: {} };
  for (const patch of [
    { config: { recipient: { kind: "recipient", ref: "-100000" } } },
    { config: { recipient: { kind: "recipient", ref: "name@example.test" } } },
    { config: { recipient: { kind: "recipient", ref: "{{item.id}}" } } },
    { config: { chat_id: "123" } },
    { config: { to: "@someone" } },
    { config: { recipientId: "123" } },
    { config: { recipientRef: "@someone" } },
    { config: { token: "never-echo-this" } },
    { config: { nested: { apiKey: "never-echo-this" } } },
    { inputs: { recipient: { kind: "literal", value: "@someone" } } },
    { inputs: { recipient: { kind: "field", nodeId: "files", field: "id" } } },
  ]) {
    const raw = { ...draft, graph: { nodes: [{ ...node, ...patch }], edges: [] } };
    const error = rejected(raw);
    expect(error.nodeId).toBe("n");
    expect(JSON.stringify(error)).not.toContain("never-echo-this");
  }
});

test("arbitrary values stay serializable, including malformed references inside lists", () => {
  const cyclic: unknown[] = [];
  cyclic.push(cyclic);
  let deep: unknown = 0;
  for (let i = 0; i < 2000; ++i) deep = [deep];
  for (const value of [
    NaN,
    Infinity,
    -Infinity,
    1n,
    undefined,
    new Date(0),
    { ...file, ref: "../report" },
    { ...file, version: "" },
    { kind: "recipient", ref: "@name" },
    cyclic,
    deep,
  ]) {
    const fields = { a: [1, { b: value }] };
    expect(AutomationItem.safeParse({ id: "one", fields }).success).toBe(false);
  }
});

test("the full parser reports invalid recursive inputs and never silently drops keys", () => {
  const recursive: Record<string, unknown> = {};
  recursive.self = recursive;
  const reserved = JSON.parse('{"__proto__":"ignored"}');
  for (const patch of [
    { config: recursive },
    { inputs: { document: { kind: "literal", value: recursive } } },
    { config: reserved },
    { inputs: reserved },
    { config: { delivery: { chatId: 123 } } },
    { config: { delivery: { recipient: "name@example.test" } } },
  ]) {
    const node = { nodeId: "n", type: "notify", version: 1, config: {}, inputs: {}, ...patch };
    const raw = { ...draft, graph: { nodes: [node], edges: [] } };
    expect(rejected(raw)).toMatchObject({ code: "invalid_version", nodeId: "n" });
  }
  expect(AutomationItem.safeParse({ id: "i", fields: reserved }).success).toBe(false);
});

test("waiting needs a reason, completion needs a timestamp, an unknown effect is not a failure", () => {
  const run = {
    id: "r",
    automationId: "a",
    version: 1,
    startedAt: 1,
    trigger: { nodeId: "source", type: "table" },
  };
  expect(AutomationRun.safeParse({ ...run, status: "waiting", reason: "approval" }).success).toBe(
    true,
  );
  expect(AutomationRun.safeParse({ ...run, status: "waiting" }).success).toBe(false);
  expect(AutomationRun.safeParse({ ...run, status: "failed" }).success).toBe(false);
  expect(
    AutomationRun.safeParse({ ...run, status: "uncertain", delivery: "unknown" }).success,
  ).toBe(true);
});

test("only validation errors carry coordinates, access failures do not expose resource details", () => {
  const error = rejected({
    ...draft,
    graph: { ...draft.graph, edges: [{ ...edge, from: { nodeId: "files", port: " " } }] },
  });
  const wire = JSON.parse(JSON.stringify(error));
  expect(AutomationError.parse(wire)).toEqual({
    status: 422,
    code: "invalid_port",
    nodeId: "files",
    field: "graph.edges.0.from.port",
  });
  expect(AutomationError.safeParse({ status: 404, code: "not_found" }).success).toBe(true);
  expect(AutomationError.safeParse({ status: 409, code: "revision_conflict" }).success).toBe(true);
  for (const invalid of [
    { status: 409, code: "invalid_port" },
    { status: 404, code: "not_found", nodeId: "private" },
    { ...wire, message: "unfiltered" },
  ])
    expect(AutomationError.safeParse(invalid).success).toBe(false);
});

test("a D9.3 event reminder preserves its strict format and cannot be confused with a graph", () => {
  const reminder: ScheduleInput = {
    kind: "reminder",
    title: "Новости",
    text: "Новые публикации",
    rule: {
      type: "event",
      source: { type: "web", url: "https://news.invalid/", mode: "posts" },
      condition: { type: "semantic", text: "Вышла новая модель" },
      intervalSeconds: 60,
    },
    zone: "Europe/Moscow",
    miss: "once",
    notify: true,
    delivery: "telegram",
    expectedBinding: "paired",
  };
  expect(ScheduleInput.parse(reminder)).toEqual(reminder);
  expect(ScheduleInput.safeParse({ ...reminder, graph: draft.graph }).success).toBe(false);
  expect(rejected(reminder).code).toBe("invalid_version");
});

test("malformed property names cannot inject payload into a diagnostic path", () => {
  for (const key of ["header\nnever-echo-this", "a".repeat(10000)]) {
    const error = rejected({ ...draft, settings: { [key]: true } });
    expect(error.code).toBe("unknown_field");
    expect(error.field).toBe("settings");
  }
});

test("accepted items require provenance, version, type and state while steps can stay minimal", () => {
  const step = { id: "contract-1", fields: { amount: 0 } };
  expect(AutomationItem.parse(step)).toEqual(step);
  expect(AutomationAcceptedItem.safeParse(step).success).toBe(false);
  const full: AutomationAcceptedItem = {
    ...step,
    sourceId: "files",
    version: 0,
    type: "contract",
    status: "ready",
    files: [file],
  };
  expect(parseAcceptedItem(full)).toEqual(full);
  for (const key of ["sourceId", "version", "type", "status"]) {
    expect(() => parseAcceptedItem({ ...full, [key]: undefined })).toThrow(
      expect.objectContaining({
        code: "invalid_item",
        field: key,
      }),
    );
  }
  expect(
    AutomationAcceptedItem.safeParse({ ...full, files: [{ ...file, path: "private" }] }).success,
  ).toBe(false);
  expect(() => parseAcceptedItem({ ...full, sourceId: "private value" })).toThrow(/^invalid_item$/);
});

test("version serialization preserves strict expression references and accepts legacy text", () => {
  const original = { kind: "expression", text: "Договор {{analysis.amount}}" } as const;
  const ref = { name: "analysis", nodeId: "files" };
  function content(refs: unknown) {
    const n = { ...draft.graph.nodes[2], inputs: { title: { ...original, refs } } };
    return { ...draft, graph: { ...draft.graph, nodes: [draft.graph.nodes[0], n], edges: [edge] } };
  }
  const roundTrip = (refs: unknown) =>
    parseVersion(JSON.parse(JSON.stringify(content(refs)))).graph.nodes[1]?.inputs.title;
  expect(roundTrip([ref])).toEqual({ ...original, refs: [ref] });
  expect(roundTrip(undefined)).toEqual(original);
  for (const invalid of [
    null,
    {},
    [ref, ref],
    [{ ...ref, nodeId: "bad id" }],
    [{ ...ref, name: "a.b" }],
    [{ ...ref, code: "bad" }],
  ]) {
    expect(rejected(content(invalid)).nodeId).toBe("read");
  }
});
