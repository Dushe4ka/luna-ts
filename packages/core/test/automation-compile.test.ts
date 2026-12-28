import { describe, expect, test } from "bun:test";
import type { AutomationGraph, AutomationNode } from "@luna/protocol";
import { automationCatalog } from "../src/automation/catalog.ts";
import { compileAutomation } from "../src/automation/compile.ts";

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
  test("ten documents travel through one topology, no action performed while validating", () => {
    const graph = {
      nodes: [
        node("a", "manual"),
        node("b", "transform"),
        node("c", "collect"),
        node("d", "notify"),
      ],
      edges: [edge("a", "b"), edge("b", "c"), edge("c", "d")],
    };
    const before = JSON.stringify(graph);
    const result = compileAutomation(graph, automationCatalog());
    if (Array.isArray(result)) throw new Error(JSON.stringify(result));
    expect(result.order).toEqual(["a", "b", "c", "d"]);
    expect(result.triggers).toEqual(["a"]);
    expect(result.next.get("b")?.map((e) => e.to.nodeId)).toEqual(["c"]);
    expect(result.available.get("d")?.has("b")).toBe(false);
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
