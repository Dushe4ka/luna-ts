import type { AutomationEdge, AutomationGraph, AutomationNode } from "@luna/protocol";
import { type AutomationCatalog, type AutomationDefinition, automationKey } from "./catalog.ts";

import { bind, type Expr } from "./expressions.ts";
export interface AutomationProblem {
  code: string;
  nodeId?: string;
  field?: string;
}
export interface CompiledAutomation {
  order: string[];
  triggers: string[];
  next: Map<string, AutomationEdge[]>;
  previous: Map<string, AutomationEdge[]>;
  available: Map<string, Set<string>>;
  requirements: string[];
  bindings: Map<string, Map<string, Expr>>;
}

function canLeave(d: AutomationDefinition, n: AutomationNode, port: string) {
  if (d.ports.includes(port) || (!d.trigger && port === "error")) return true;
  const branches =
    n.type === "switch" ? n.config.cases : n.type === "parallel" ? n.config.branches : null;
  return (
    Array.isArray(branches) &&
    branches.some((b) =>
      typeof b === "string"
        ? b === port
        : b !== null && typeof b === "object" && "port" in b && b.port === port,
    )
  );
}

/** Check all control paths, including nested definitions, without executing any node. */
export function compileAutomation(
  graph: AutomationGraph,
  catalog: AutomationCatalog,
): CompiledAutomation | AutomationProblem[] {
  const problems: AutomationProblem[] = [];
  const required = new Set<string>();
  let nodesLeft = 256,
    edgesLeft = 512;
  function visit(g: AutomationGraph, parents: string[]): CompiledAutomation | undefined {
    nodesLeft -= g.nodes.length;
    edgesLeft -= g.edges.length;
    if (nodesLeft < 0 || edgesLeft < 0 || parents.length > 8) {
      problems.push({ code: "graph_limit" });
      return;
    }
    const next = new Map<string, AutomationEdge[]>(),
      previous = new Map<string, AutomationEdge[]>();
    const defs = new Map<string, AutomationDefinition>();
    const nodes = new Map<string, AutomationNode>();
    const triggers: string[] = [];
    for (const n of g.nodes) {
      const { nodeId } = n;
      if (nodes.has(nodeId)) {
        problems.push({ code: "duplicate_node", nodeId });
        continue;
      }
      nodes.set(nodeId, n);
      next.set(nodeId, []);
      previous.set(nodeId, []);
      const key = automationKey(n.type, n.version);
      const def = catalog.get(key);
      if (!def || def.unavailable) {
        problems.push({ code: "unavailable_block", nodeId });
        continue;
      }
      defs.set(nodeId, def);
      if (def.trigger) triggers.push(nodeId);
      for (const permission of def.requires) required.add(permission);
      if (def.body) {
        if (parents.includes(key)) problems.push({ code: "cycle", nodeId });
        else visit(def.body, [...parents, key]);
      }
    }
    if (!triggers.length) problems.push({ code: "missing_trigger" });
    const seen = new Set<string>();
    for (const edge of g.edges) {
      const { from, to } = edge;
      const source = nodes.get(from.nodeId),
        dest = defs.get(to.nodeId),
        def = defs.get(from.nodeId);
      if (!nodes.has(to.nodeId) || !source) {
        problems.push({ code: "missing_node", nodeId: source ? to.nodeId : from.nodeId });
        continue;
      }
      if (!def || !dest) continue;
      if (
        !canLeave(def, source, from.port) ||
        dest.trigger ||
        !(dest.accept ?? ["in"]).includes(to.port)
      ) {
        problems.push({ code: "invalid_port", nodeId: to.nodeId, field: to.port });
        continue;
      }
      const id = JSON.stringify([from.nodeId, from.port, to.nodeId, to.port]);
      if (seen.has(id)) {
        problems.push({ code: "duplicate_edge", nodeId: to.nodeId });
        continue;
      }
      seen.add(id);
      next.get(from.nodeId)?.push(edge);
      previous.get(to.nodeId)?.push(edge);
    }
    const order: string[] = [],
      ready: string[] = [],
      degree = new Map<string, number>();
    for (const [id, edges] of previous) {
      degree.set(id, edges.length);
      if (!edges.length) ready.push(id);
    }
    const available = new Map<string, Set<string>>();
    const ancestors = new Map<string, Set<string>>();
    const bindings = new Map<string, Map<string, Expr>>();
    const loopScope = new Map<string, Set<string>>();
    const sources = new Map<string, Set<string>>();
    for (let i = 0; i < ready.length; i++) {
      const nodeId = ready[i];
      if (nodeId === undefined) continue;
      const n = nodes.get(nodeId),
        def = defs.get(nodeId);
      if (!n) continue;
      order.push(nodeId);
      const incoming = previous.get(nodeId) ?? [],
        outgoing = next.get(nodeId) ?? [];
      const roots = new Set<string>();
      if (def?.trigger) roots.add(nodeId);
      let overlap = false;
      const possible = new Set<string>();
      let loops: Set<string> | undefined;
      let guaranteed: Set<string> | undefined;
      for (const { from } of incoming) {
        for (const root of sources.get(from.nodeId) ?? []) {
          if (roots.has(root)) overlap = true;
          roots.add(root);
        }
        const nested = new Set(loopScope.get(from.nodeId));
        if (nodes.get(from.nodeId)?.type === "loop" && from.port === "body")
          nested.add(from.nodeId);
        if (!loops) loops = nested;
        else for (const id of loops) if (!nested.has(id)) loops.delete(id);
        possible.add(from.nodeId);
        if (nodes.get(from.nodeId)?.type !== "collect")
          for (const a of ancestors.get(from.nodeId) ?? []) possible.add(a);
        const path =
          nodes.get(from.nodeId)?.type === "collect"
            ? new Set<string>()
            : new Set(available.get(from.nodeId));
        path.add(from.nodeId);
        if (!guaranteed) guaranteed = path;
        else for (const x of guaranteed) if (!path.has(x)) guaranteed.delete(x);
      }
      ancestors.set(nodeId, possible);
      loopScope.set(nodeId, loops ?? new Set());
      if ((n.type === "break" || n.type === "continue") && !loops?.size)
        problems.push({ code: "invalid_loop_control", nodeId });
      sources.set(nodeId, roots);
      const inputs = guaranteed ?? new Set<string>();
      available.set(nodeId, inputs);
      if (!roots.size) problems.push({ code: "unreachable", nodeId });
      if (overlap && !["join", "collect"].includes(n.type))
        problems.push({ code: "implicit_join", nodeId });
      if (n.type === "join" && (!overlap || !outgoing.length))
        problems.push({ code: "invalid_join", nodeId });
      if (
        n.type === "loop" &&
        (!outgoing.some((e) => e.from.port === "body") ||
          !outgoing.some((e) => e.from.port === "done"))
      )
        problems.push({ code: "invalid_loop", nodeId });
      const expressions = new Map<string, Expr>();
      bindings.set(nodeId, expressions);
      if (def) checkFields(n, def, inputs, defs, problems, possible, nodes, expressions);
      for (const { to } of outgoing) {
        const left = (degree.get(to.nodeId) ?? 0) - 1;
        degree.set(to.nodeId, left);
        if (!left) ready.push(to.nodeId);
      }
    }
    if (order.length !== nodes.size) {
      for (const [nodeId, left] of degree)
        if (left > 0) {
          problems.push({ code: "cycle", nodeId });
          break;
        }
    }
    return {
      order,
      triggers,
      next,
      previous,
      available,
      bindings,
      requirements: [...required].sort(),
    };
  }
  const plan = visit(graph, []);
  return problems.length || !plan ? problems : plan;
}

function checkFields(
  n: AutomationNode,
  def: AutomationDefinition,
  available: Set<string>,
  defs: Map<string, AutomationDefinition>,
  problems: AutomationProblem[],
  possible: Set<string>,
  nodes: Map<string, AutomationNode>,
  expressions: Map<string, Expr>,
) {
  const { nodeId } = n;
  for (const [field, slot] of Object.entries(def.inputs ?? {})) {
    if (!slot.optional && !Object.hasOwn(n.inputs, field))
      problems.push({ code: "missing_input", nodeId, field });
  }
  for (const [field, binding] of Object.entries(n.inputs)) {
    const issue = (code: string) => problems.push({ code, nodeId, field });
    const slot = def.inputs && Object.hasOwn(def.inputs, field) ? def.inputs[field] : undefined;
    if (def.inputs && !slot) {
      issue("unexpected_input");
      continue;
    }
    const compatible = (v: unknown): boolean => {
      if (!slot || slot.type === "any") return true;
      if (slot.many) return Array.isArray(v) && v.every(single);
      return single(v);
    };
    function single(v: unknown) {
      if (!slot) return true;
      if (v === null) return !!slot.optional;
      switch (slot.type) {
        case "file":
          return typeof v === "object" && "kind" in v && v.kind === "file";
        case "date":
          return (
            typeof v === "string" && Number.isFinite(Date.parse(v)) && /(Z|[+-]\d\d:\d\d)$/.test(v)
          );
        case "table":
          return (
            Array.isArray(v) &&
            v.every((row) => row !== null && typeof row === "object" && !Array.isArray(row))
          );
        case "list":
          return Array.isArray(v);
        case "object":
          return typeof v === "object" && !Array.isArray(v);
        default:
          return typeof v === slot.type;
      }
    }
    switch (binding.kind) {
      case "field": {
        const producer = defs.get(binding.nodeId);
        if (
          !producer ||
          !possible.has(binding.nodeId) ||
          (!available.has(binding.nodeId) && binding.default === undefined)
        ) {
          issue("unavailable_input");
          break;
        }
        const output =
          producer.outputs && Object.hasOwn(producer.outputs, binding.field)
            ? producer.outputs[binding.field]
            : undefined;
        if (producer.outputs && !output) {
          issue("missing_field");
          break;
        }
        if (binding.default !== undefined && !compatible(binding.default)) issue("invalid_default");
        if (slot && output) {
          if (
            slot.type !== "any" &&
            output.type !== "any" &&
            (slot.type !== output.type || !!slot.many !== !!output.many)
          )
            issue("invalid_type");
          if (!slot.optional && output.optional && binding.default === undefined)
            issue("optional_input");
        }
        break;
      }
      case "literal":
        if (!compatible(binding.value)) issue("invalid_type");
        break;
      case "auto": {
        const candidates = [...available].filter((id) => {
          const out = defs.get(id)?.outputs?.[field];
          return (
            !!out &&
            (!slot ||
              ((slot.type === "any" || slot.type === out.type) &&
                !!slot.many === !!out.many &&
                (!out.optional || slot.optional)))
          );
        });
        if (candidates.length !== 1) issue(candidates.length ? "ambiguous" : "missing_input");
        break;
      }
      case "expression": {
        const parsed = bind(binding.text, {
          nodes: Array.from(available, (nodeId) => ({ nodeId, label: nodes.get(nodeId)?.label })),
        });
        if ("code" in parsed) issue(parsed.code === "missing" ? "unavailable_input" : parsed.code);
        else expressions.set(field, parsed);
        break;
      }
    }
  }
}
