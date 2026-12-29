import { describe, expect, test } from "bun:test";
import { AutomationGraph, type AutomationNode } from "@luna/protocol";
import { automationCatalog } from "../src/automation/catalog.ts";
import { compileAutomation, stabilizeGraph } from "../src/automation/compile.ts";
import { resolveInputs } from "../src/automation/expressions.ts";

function node(nodeId: string, type: string): AutomationNode {
  return { nodeId, type, version: 1, config: {}, inputs: {} };
}
const edge = (from: string, to: string, port = "out") => ({
  from: { nodeId: from, port },
  to: { nodeId: to, port: "in" },
});
const errors = (graph: AutomationGraph, catalog = automationCatalog()) => {
  const result = compileAutomation(graph, catalog);
  if (!Array.isArray(result)) throw new Error("expected invalid graph");
  return result.map((e) => e.code).sort();
};

describe("automation compiler", () => {
  test("ten contracts use one compiled condition with a strict threshold in kopecks", () => {
    const highValue = node("b", "transform");
    highValue.inputs.accepted = { kind: "expression", text: "{{a.amount > 100000000}}" };
    const graph = {
      nodes: [node("a", "manual"), highValue, node("c", "collect"), node("d", "notify")],
      edges: [edge("a", "b"), edge("b", "c"), edge("c", "d")],
    };
    const before = JSON.stringify(graph);
    const result = compileAutomation(graph, automationCatalog());
    if (Array.isArray(result)) throw new Error(JSON.stringify(result));
    expect(result.order).toEqual(["a", "b", "c", "d"]);
    expect(result.triggers).toEqual(["a"]);
    expect(result.next.get("b")?.map((e) => e.to.nodeId)).toEqual(["c"]);
    expect(result.available.get("d")?.has("b")).toBe(false);
    const amounts = [
      0, 10, 99999999, 100000000, 100000001, 200000000, 90000000, 100000050, 99, 123456789,
    ];
    const bindings = result.bindings.get("b");
    expect(bindings?.has("accepted")).toBe(true);
    const accepted = amounts.map(
      (amount, index) =>
        resolveInputs(
          highValue.inputs,
          { id: String(index), fields: { a: { amount } } },
          { nodes: [{ nodeId: "a" }] },
          bindings,
        ).accepted,
    );
    expect(accepted).toEqual([false, false, false, false, true, true, false, true, false, true]);
    expect(JSON.stringify(graph)).toBe(before);
  });
  test("rejects unstructured cycles, duplicate ids, unreachable nodes, invalid ports", () => {
    const nodes = [node("a", "manual"), node("b", "transform"), node("c", "transform")];
    expect(errors({ nodes, edges: [edge("a", "b"), edge("b", "c"), edge("c", "b")] })).toContain(
      "cycle",
    );
    expect(errors({ nodes: [...nodes, node("b", "notify")], edges: [] })).toContain(
      "duplicate_node",
    );
    expect(errors({ nodes, edges: [edge("a", "b")] })).toContain("unreachable");
    expect(errors({ nodes, edges: [edge("a", "b", "typo"), edge("b", "c")] })).toContain(
      "invalid_port",
    );
  });
  test("guarded split requires an explicit join and does not leak a sibling output", () => {
    const nodes = [
      node("a", "manual"),
      node("b", "if"),
      node("left", "transform"),
      node("right", "transform"),
      node("d", "notify"),
    ];
    const edges = [
      edge("a", "b"),
      edge("b", "left", "yes"),
      edge("b", "right", "no"),
      edge("left", "d"),
      edge("right", "d"),
    ];
    expect(errors({ nodes, edges })).toContain("implicit_join");
  });
  test("rejects expansion over limits before traversing or running tools", () => {
    expect(
      errors({
        nodes: Array.from({ length: 257 }, (_, i) => node(String(i), "manual")),
        edges: [],
      }),
    ).toContain("graph_limit");
    expect(
      errors({
        nodes: [node("a", "manual")],
        edges: Array.from({ length: 513 }, () => edge("a", "a")),
      }),
    ).toContain("graph_limit");
  });
});

test("a transitive cycle and an input from the other arm are both diagnosed", () => {
  const left = node("left", "transform");
  const right = node("right", "transform");
  right.inputs.value = { kind: "field", nodeId: "left", field: "amount" };
  const graph = {
    nodes: [node("a", "manual"), node("split", "if"), left, right, node("nest", "composite")],
    edges: [
      edge("a", "split"),
      edge("split", "left", "yes"),
      edge("split", "right", "no"),
      edge("left", "nest"),
    ],
  };
  function nested(type: string, child: string) {
    return {
      type,
      title: type,
      category: "test",
      version: 1,
      requires: ["read"],
      ports: ["out"],
      body: { nodes: [node("a", "manual"), node("nested", child)], edges: [edge("a", "nested")] },
    };
  }
  expect(
    errors(graph, automationCatalog([nested("composite", "other"), nested("other", "composite")])),
  ).toEqual(["cycle", "unavailable_input"]);
});

test("required fields, multiplicity and nullable outputs are checked without running tools", () => {
  const input = node("input", "source"),
    sink = node("sink", "sink");
  const catalog = automationCatalog([
    {
      type: "source",
      title: "Source",
      category: "test",
      version: 1,
      trigger: true,
      ports: ["out"],
      requires: [],
      outputs: { value: { type: "number", optional: true } },
    },
    {
      type: "sink",
      title: "Sink",
      category: "test",
      version: 1,
      ports: ["out"],
      requires: ["write"],
      inputs: { amount: { type: "number" } },
    },
  ]);
  const g = { nodes: [input, sink], edges: [edge("input", "sink")] };
  expect(errors(g, catalog)).toEqual(["missing_input"]);
  sink.inputs.amount = { kind: "literal", value: "2" };
  expect(errors(g, catalog)).toEqual(["invalid_type"]);
  sink.inputs.amount = { kind: "field", nodeId: "input", field: "value" };
  expect(errors(g, catalog)).toEqual(["optional_input"]);
  sink.inputs.amount.default = 0;
  expect(compileAutomation(g, catalog)).toMatchObject({ requirements: ["write"] });
});

test("an expression never resolves data in a sibling path, valid references bind to IDs", () => {
  const a = node("start", "manual"),
    x = node("x", "transform"),
    y = node("y", "transform");
  a.label = "source";
  y.inputs.rule = { kind: "expression", text: "{{x.amount}}" };
  const graph = { nodes: [a, x, y], edges: [edge("start", "x"), edge("start", "y")] };
  expect(errors(graph)).toContain("unavailable_input");
  y.inputs.rule.text = "{{source.amount}}";
  const compiled = compileAutomation(graph, automationCatalog());
  if (Array.isArray(compiled)) throw new Error(JSON.stringify(compiled));
  expect(compiled.bindings.get("y")?.get("rule")).toMatchObject({ kind: "field", nodeId: "start" });
});

test("rejects a forward reference even with a default, and break outside a loop", () => {
  const a = node("a", "manual"),
    b = node("b", "transform"),
    c = node("c", "break");
  b.inputs.amount = { kind: "field", nodeId: "c", field: "value", default: 0 };
  expect(errors({ nodes: [a, b, c], edges: [edge("a", "b"), edge("b", "c")] })).toEqual([
    "invalid_loop_control",
    "unavailable_input",
  ]);
});

test("stabilizeGraph saves aliases once and preserves them across reload, rename and reassignment", () => {
  const first = { ...node("a", "manual"), label: "analysis" };
  const second = { ...node("b", "transform"), label: "other" };
  const sink = node("c", "notify");
  sink.inputs.score = { kind: "expression", text: "{{analysis.amount}}" };
  sink.inputs.title = {
    kind: "expression",
    text: '{{analysis.amount + other.amount}} {{analysis.amount}} {{"{{analysis.amount}}"}}',
  };
  const original = { nodes: [first, second, sink], edges: [edge("a", "b"), edge("b", "c")] };
  const before = JSON.stringify(original);
  const saved = stabilizeGraph(original);
  expect(JSON.stringify(original)).toBe(before);
  const reloaded = AutomationGraph.parse(JSON.parse(JSON.stringify(saved)));
  const [a, b, c] = reloaded.nodes;
  if (!a || !b || !c) throw new Error("missing nodes");
  a.label = "new";
  b.label = "analysis";
  expect(stabilizeGraph(reloaded)).toEqual(reloaded);
  const plan = compileAutomation(reloaded, automationCatalog());
  if (Array.isArray(plan)) throw new Error(JSON.stringify(plan));
  const item = { id: "i", fields: { a: { amount: 1 }, b: { amount: 2 } } };
  for (const bindings of [undefined, plan.bindings.get("c")]) {
    expect(resolveInputs(c.inputs, item, { nodes: [a, b] }, bindings)).toEqual({
      score: 1,
      title: "3 1 {{analysis.amount}}",
    });
  }
  reloaded.edges = [edge("b", "c")];
  b.type = "manual";
  expect(errors(stabilizeGraph(reloaded))).toContain("unavailable_input");
});

test("compile checks expression fields, result types, optionality and fallback operands", () => {
  const source = node("input", "contracts");
  const sink = node("target", "numeric");
  const graph = { nodes: [source, sink], edges: [edge("input", "target")] };
  const base = { category: "test", version: 1, ports: ["out"], requires: [] };
  const catalog = automationCatalog([
    {
      ...base,
      type: "contracts",
      title: "Contracts",
      trigger: true,
      outputs: {
        amount: { type: "number" },
        discount: { type: "number", optional: true },
        name: { type: "string" },
        prices: { type: "number", many: true },
      },
    },
    { ...base, type: "numeric", title: "Numeric", inputs: { amount: { type: "number" } } },
  ]);
  for (const [text, code] of [
    ["{{true}}", "invalid_type"],
    ["{{input.missing}}", "missing_field"],
    ["{{input.discount}}", "optional_input"],
    ["{{input.name}}", "invalid_type"],
    ["{{input.discount + 5}}", "optional_input"],
    ["{{input.prices}}", "invalid_type"],
    ["{{input.amount > 10}}", "invalid_type"],
    ["Итог {{input.amount}}", "invalid_type"],
    ['{{input.discount ?? "0"}}', "invalid_type"],
    ['{{input.amount + "2"}}', "invalid_type"],
    ["{{input.missing ?? 0}}", "missing_field"],
    ["{{input.discount ?? input.discount}}", "optional_input"],
    ["{{(input.discount + 1) ?? 0}}", "optional_input"],
    ["{{length(input.amount)}}", "invalid_type"],
    ["{{input.amount.nonexistent}}", "missing_field"],
    ["{{input.discount ?? false}}", "invalid_type"],
  ] as const) {
    sink.inputs.amount = { kind: "expression", text };
    expect(compileAutomation(graph, catalog)).toEqual([
      { nodeId: "target", field: "amount", code },
    ]);
  }
  for (const text of [
    "{{input.discount ?? 0}}",
    "{{input.amount - (input.discount ?? 0)}}",
    "{{length(input.prices)}}",
    "{{input.prices[0]}}",
  ]) {
    sink.inputs.amount = { kind: "expression", text };
    expect(compileAutomation(graph, catalog)).toMatchObject({ order: ["input", "target"] });
  }
  sink.inputs.amount = { kind: "expression", text: "{{input.discount ?? 0}}" };
  const plan = compileAutomation(graph, catalog);
  if (Array.isArray(plan)) throw new Error(JSON.stringify(plan));
  const run = (input: Record<string, number | string | null>) =>
    resolveInputs(
      sink.inputs,
      { id: "i", fields: { input } },
      { nodes: [source] },
      plan.bindings.get("target"),
    );
  expect(run({})).toEqual({ amount: 0 });
  expect(run({ discount: null })).toEqual({ amount: 0 });
  expect(() => run({ discount: "bad" })).toThrow("type");
});

test("error branches retain earlier data but never guarantee the failed step's output", () => {
  const start = node("a", "manual"),
    read = node("b", "read"),
    handler = node("c", "catch"),
    next = node("d", "transform");
  const graph = {
    nodes: [start, read, handler, next],
    edges: [edge("a", "b"), edge("b", "c", "error"), edge("c", "d")],
  };
  handler.inputs.value = { kind: "field", nodeId: "b", field: "data" };
  next.inputs.value = { kind: "expression", text: "{{b.data}}" };
  expect(errors(graph)).toEqual(["unavailable_input", "unavailable_input"]);
  handler.inputs.value = { kind: "field", nodeId: "a", field: "file" };
  next.inputs.value = { kind: "expression", text: "{{a.file}}" };
  const compiled = compileAutomation(graph, automationCatalog());
  if (Array.isArray(compiled)) throw new Error(JSON.stringify(compiled));
  expect([...(compiled.available.get("c") ?? [])]).toEqual(["a"]);
  expect(compiled.available.get("d")?.has("b")).toBe(false);
});

test("port diagnostics point to the defective endpoint", () => {
  const nodes = [node("a", "manual"), node("b", "transform")];
  for (const [from, to, id, port] of [
    ["typo", "in", "a", "typo"],
    ["out", "wrong", "b", "wrong"],
  ] as const) {
    const edges = [{ from: { nodeId: "a", port: from }, to: { nodeId: "b", port: to } }];
    const result = compileAutomation({ nodes, edges }, automationCatalog());
    if (!Array.isArray(result)) throw new Error("expected invalid port");
    expect(result.filter((e) => e.code === "invalid_port")).toEqual([
      { code: "invalid_port", nodeId: id, field: port },
    ]);
  }
});

test("stabilization uses only the step's path, preserves draft errors and removes unused names", () => {
  const first = { ...node("a", "manual"), label: "analysis" };
  const unrelated = { ...node("b", "manual"), label: "analysis" };
  const sink = node("c", "transform");
  sink.inputs.amount = { kind: "expression", text: "{{analysis.total}}" };
  sink.inputs.draft = { kind: "expression", text: "{{incomplete." };
  const graph = stabilizeGraph({ nodes: [sink, unrelated, first], edges: [edge("a", "c")] });
  expect(graph.nodes[0]?.inputs.amount).toEqual({
    ...sink.inputs.amount,
    refs: [{ name: "analysis", nodeId: "a" }],
  });
  expect(graph.nodes[0]?.inputs.draft).toEqual(sink.inputs.draft);
  const binding = graph.nodes[0]?.inputs.amount;
  if (binding?.kind !== "expression") throw new Error("missing expression");
  binding.text = "{{42}}";
  expect(stabilizeGraph(graph).nodes[0]?.inputs.amount).toEqual({
    kind: "expression",
    text: "{{42}}",
  });
});

test("saving a draft pins resolvable names even if a second reference is unfinished", () => {
  const first = { ...node("a", "manual"), label: "analysis" };
  const sink = node("c", "transform");
  const text = "{{future.tax + analysis.amount}}";
  sink.inputs.total = { kind: "expression", text };
  const graph = stabilizeGraph({ nodes: [first, sink], edges: [edge("a", "c")] });
  expect(graph.nodes[1]?.inputs.total).toEqual({
    kind: "expression",
    text,
    refs: [{ name: "analysis", nodeId: "a" }],
  });
  expect(errors(graph)).toEqual(["unavailable_input"]);
});
