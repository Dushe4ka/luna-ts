import type {
  AutomationEdge,
  AutomationGraph,
  AutomationNode,
  AutomationPort,
  AutomationValue,
} from "@luna/protocol";
import {
  type AutomationCatalog,
  type AutomationDefinition,
  type AutomationField,
  automationKey,
} from "./catalog.ts";
import { bind, type Expr, stabilizeExpression } from "./expressions.ts";
import { accepts, timestamp } from "./values.ts";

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

/** Одна и та же область видимости при сохранении черновика и компиляции версии. */
function paths(nodes: Map<string, AutomationNode>, edges: AutomationEdge[]) {
  const next = new Map<string, AutomationEdge[]>();
  const previous = new Map<string, AutomationEdge[]>();
  for (const id of nodes.keys()) {
    next.set(id, []);
    previous.set(id, []);
  }
  for (const edge of edges) {
    if (!nodes.has(edge.from.nodeId) || !nodes.has(edge.to.nodeId)) continue;
    next.get(edge.from.nodeId)?.push(edge);
    previous.get(edge.to.nodeId)?.push(edge);
  }
  const order: string[] = [];
  const degree = new Map<string, number>();
  for (const [id, incoming] of previous) {
    degree.set(id, incoming.length);
    if (!incoming.length) order.push(id);
  }
  const available = new Map<string, Set<string>>();
  const ancestors = new Map<string, Set<string>>();
  for (const nodeId of order) {
    const possible = new Set<string>();
    let guaranteed: Set<string> | undefined;
    for (const { from } of previous.get(nodeId) ?? []) {
      possible.add(from.nodeId);
      const collect = nodes.get(from.nodeId)?.type === "collect";
      if (!collect) for (const a of ancestors.get(from.nodeId) ?? []) possible.add(a);
      const path = collect ? new Set<string>() : new Set(available.get(from.nodeId));
      if (from.port !== "error") path.add(from.nodeId);
      if (!guaranteed) guaranteed = path;
      else for (const id of guaranteed) if (!path.has(id)) guaranteed.delete(id);
    }
    ancestors.set(nodeId, possible);
    available.set(nodeId, guaranteed ?? new Set());
    for (const { to } of next.get(nodeId) ?? []) {
      const left = (degree.get(to.nodeId) ?? 0) - 1;
      degree.set(to.nodeId, left);
      if (!left) order.push(to.nodeId);
    }
  }
  const cycle =
    order.length < nodes.size ? [...degree].find(([, left]) => left > 0)?.[0] : undefined;
  return { order, next, previous, available, ancestors, cycle };
}

/** Перед сохранением фиксирует ссылки на доступные шаги, не изменяя исходный граф. */
export function stabilizeGraph(graph: AutomationGraph): AutomationGraph {
  const copy = structuredClone(graph);
  const nodes = new Map(copy.nodes.map((n) => [n.nodeId, n]));
  const { available } = paths(nodes, copy.edges);
  for (const node of copy.nodes) {
    const ids = available.get(node.nodeId);
    if (!ids) continue;
    const scope = { nodes: copy.nodes.filter((n) => ids.has(n.nodeId)) };
    for (const [name, binding] of Object.entries(node.inputs)) {
      if (binding.kind === "expression") node.inputs[name] = stabilizeExpression(binding, scope);
    }
  }
  return copy;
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
    const edges: AutomationEdge[] = [];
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
      const invalidFrom = !canLeave(def, source, from.port);
      const invalidTo = dest.trigger || !(dest.accept ?? ["in"]).includes(to.port);
      if (invalidFrom)
        problems.push({ code: "invalid_port", nodeId: from.nodeId, field: from.port });
      if (invalidTo) problems.push({ code: "invalid_port", nodeId: to.nodeId, field: to.port });
      if (invalidFrom || invalidTo) continue;
      const id = JSON.stringify([from.nodeId, from.port, to.nodeId, to.port]);
      if (seen.has(id)) {
        problems.push({ code: "duplicate_edge", nodeId: to.nodeId });
        continue;
      }
      seen.add(id);
      edges.push(edge);
    }
    const { order, next, previous, available, ancestors, cycle } = paths(nodes, edges);
    const bindings = new Map<string, Map<string, Expr>>();
    const loopScope = new Map<string, Set<string>>();
    const sources = new Map<string, Set<string>>();
    for (const nodeId of order) {
      const n = nodes.get(nodeId),
        def = defs.get(nodeId);
      if (!n) continue;
      const incoming = previous.get(nodeId) ?? [],
        outgoing = next.get(nodeId) ?? [];
      const roots = new Set<string>();
      if (def?.trigger) roots.add(nodeId);
      let overlap = false;
      const possible = ancestors.get(nodeId) ?? new Set<string>();
      let loops: Set<string> | undefined;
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
      }
      loopScope.set(nodeId, loops ?? new Set());
      if ((n.type === "break" || n.type === "continue") && !loops?.size)
        problems.push({ code: "invalid_loop_control", nodeId });
      sources.set(nodeId, roots);
      const inputs = available.get(nodeId) ?? new Set<string>();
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
    }
    if (cycle !== undefined) problems.push({ code: "cycle", nodeId: cycle });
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

function portOf(field: AutomationField): AutomationPort {
  return {
    type: field.type,
    multiple: !!field.many,
    required: !field.optional,
    nullable: !!field.optional,
  };
}

/** Проверяет дерево без выполнения. Сохраняет объявленные типы для проверки данных шага. */
function checkExpression(
  expr: Expr,
  slot: AutomationField | undefined,
  defs: Map<string, AutomationDefinition>,
) {
  type Shape = AutomationPort & { literal?: string };
  let problem: "invalid_type" | "missing_field" | "optional_input" | undefined;
  function invalid(code: NonNullable<typeof problem> = "invalid_type"): Shape {
    problem ??= code;
    return { type: "any" };
  }
  function scalar(value: Shape, ...types: AutomationPort["type"][]) {
    return !value.multiple && (value.type === "any" || types.includes(value.type));
  }
  function compatible(a: Shape, b: Shape) {
    if (a.type === "any" || b.type === "any") return true;
    if (!!a.multiple !== !!b.multiple) return false;
    if (a.type === b.type) return true;
    const literal = a.type === "date" ? b.literal : b.type === "date" ? a.literal : undefined;
    return literal !== undefined && Number.isFinite(timestamp(literal));
  }
  function infer(node: Expr, fallback = false): Shape {
    switch (node.kind) {
      case "literal": {
        if (node.value === null) return { type: "null" };
        if (typeof node.value === "string") return { type: "string", literal: node.value };
        return { type: typeof node.value === "number" ? "number" : "boolean" };
      }
      case "field": {
        const outputs = defs.get(node.nodeId)?.outputs;
        if (!outputs) return { type: "any" };
        const key = node.path[0];
        if (!key || !Object.hasOwn(outputs, key)) return invalid("missing_field");
        const declared = outputs[key];
        if (!declared) return invalid("missing_field");
        if (declared.optional && !fallback && !(node === expr && slot?.optional))
          return invalid("optional_input");
        node.port = portOf(declared);
        let shape: Shape = node.port;
        for (const part of node.path.slice(1)) {
          if (shape.multiple || shape.type === "list" || shape.type === "table") {
            if (!/^(0|[1-9]\d*)$/.test(part)) return invalid("missing_field");
            shape = {
              type: shape.multiple ? shape.type : shape.type === "table" ? "object" : "any",
            };
          } else if (shape.type === "object" || shape.type === "any") shape = { type: "any" };
          else return invalid("missing_field");
        }
        return shape;
      }
      case "template":
        for (const part of node.parts) {
          if (!scalar(infer(part), "number", "boolean", "string", "date")) return invalid();
        }
        return { type: "string" };
      case "unary": {
        const type = node.op === "!" ? "boolean" : "number";
        return scalar(infer(node.arg), type) ? { type } : invalid();
      }
      case "binary": {
        const { op } = node;
        const a = infer(node.left, op === "??"),
          b = infer(node.right);
        if (op === "??") {
          if (a.type === "null" || a.type === "any") return b;
          if (!compatible(a, b)) return invalid();
          return a;
        }
        if (op === "&&" || op === "||")
          return scalar(a, "boolean") && scalar(b, "boolean") ? { type: "boolean" } : invalid();
        if (op === "==" || op === "!=")
          return [a, b].every((v) => scalar(v, "string", "date", "number", "boolean", "null"))
            ? { type: "boolean" }
            : invalid();
        if (op === "<" || op === ">" || op === "<=" || op === ">=")
          return compatible(a, b) && [a, b].every((v) => scalar(v, "number", "string", "date"))
            ? { type: "boolean" }
            : invalid();
        return scalar(a, "number") && scalar(b, "number") ? { type: "number" } : invalid();
      }
      case "call": {
        const [arg, needle] = node.args.map((arg) => infer(arg));
        if (!arg) return invalid();
        const list = arg.multiple || scalar(arg, "list", "table");
        switch (node.name) {
          case "contains":
            return needle && (list || (scalar(arg, "string") && scalar(needle, "string")))
              ? { type: "boolean" }
              : invalid();
          case "length":
            return list || scalar(arg, "string") ? { type: "number" } : invalid();
          case "timestamp":
            return scalar(arg, "date", "string") ? { type: "number" } : invalid();
          case "lower":
          case "upper":
          case "trim":
            return scalar(arg, "string") ? { type: "string" } : invalid();
        }
      }
    }
  }
  const result = infer(expr);
  if (slot && !(result.type === "null" && slot.optional) && !compatible(result, portOf(slot)))
    invalid();
  return problem;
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
    const compatible = (v: AutomationValue) =>
      !slot || slot.type === "any" || accepts(portOf(slot), v);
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
        const parsed = bind(
          binding.text,
          {
            nodes: Array.from(available, (nodeId) => ({ nodeId, label: nodes.get(nodeId)?.label })),
          },
          binding.refs,
        );
        if ("code" in parsed) {
          issue(parsed.code === "missing" ? "unavailable_input" : parsed.code);
          break;
        }
        const problem = checkExpression(parsed, slot, defs);
        if (problem) issue(problem);
        else expressions.set(field, parsed);
        break;
      }
    }
  }
}
