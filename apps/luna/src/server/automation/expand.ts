import { createHash } from "node:crypto";
import { AutomationStoreError, remapExpression, stabilizeGraph } from "@luna/core";
import {
  AutomationGraph,
  type AutomationNode,
  type AutomationVersion,
  BlockRef,
} from "@luna/protocol";
import type { ServerState } from "../app.ts";
import { blockLibrary } from "./library.ts";

function invalid(): never {
  throw new AutomationStoreError(422, "invalid_block");
}
export function referenceOf(node: AutomationNode) {
  if (node.type === "block")
    return BlockRef.parse({
      blockId: node.config.blockId,
      version: node.version,
      digest: node.config.digest,
    });
  if (!node.type.startsWith("block.")) return;
  const [, blockId, digest, extra] = node.type.split(".");
  if (extra !== undefined) invalid();
  return BlockRef.parse({ blockId, digest, version: node.version });
}
export function pinBlocks(content: AutomationVersion) {
  const dependencies = new Map<string, BlockRef>();
  for (const node of content.graph.nodes) {
    const ref = referenceOf(node);
    if (!ref) continue;
    const old = dependencies.get(ref.blockId);
    if (old && (old.version !== ref.version || old.digest !== ref.digest)) invalid();
    dependencies.set(ref.blockId, ref);
  }
  return { ...content, dependencies: [...dependencies.values()] };
}
/** Оригинальные ссылки остаются на холсте. В план попадают только проверенные снимки. */
export function expand(
  state: ServerState,
  sid: string,
  content: AutomationVersion,
): AutomationVersion {
  if (!content.graph.nodes.some((n) => n.type === "block" || n.type.startsWith("block.")))
    return content;
  const lib = blockLibrary(state, sid);
  const graph = structuredClone(content.graph);
  const depth = new Map<string, number>();
  for (let i = 0; i < 256; i++) {
    const index = graph.nodes.findIndex((n) => n.type === "block" || n.type.startsWith("block."));
    const call = graph.nodes[index];
    if (!call) return { ...content, graph: AutomationGraph.parse(graph) };
    const ref = referenceOf(call);
    const level = depth.get(call.nodeId) ?? 0;
    if (!ref || level >= 8) invalid();
    const draft = lib.read(ref);
    if (draft.source.kind !== "graph") invalid();
    const inner = stabilizeGraph(draft.source.graph);
    if (
      inner.nodes.length + graph.nodes.length > 257 ||
      inner.edges.length + graph.edges.length > 512
    )
      invalid();
    const ids = new Map(
      inner.nodes.map((n) => [
        n.nodeId,
        "i_" +
          createHash("sha256")
            .update(JSON.stringify([call.nodeId, n.nodeId]))
            .digest("hex"),
      ]),
    );
    const rename = (id: string) => ids.get(id) ?? invalid();
    const entry = inner.nodes.filter((n) => !inner.edges.some((e) => e.to.nodeId === n.nodeId));
    const exit = inner.nodes.filter((n) => !inner.edges.some((e) => e.from.nodeId === n.nodeId));
    function mapPort(direction: "from" | "to", port: string) {
      const output = direction === "from";
      const p = (output ? draft.outputs : draft.inputs).find((p) => p.name === port);
      if (p) return { nodeId: rename(p.nodeId), port: p.port };
      const fallback = output ? exit : entry;
      if (fallback.length !== 1 || !fallback[0]) invalid();
      return { nodeId: rename(fallback[0].nodeId), port };
    }
    for (const node of graph.nodes)
      for (const [name, input] of Object.entries(node.inputs)) {
        if (input.kind === "field" && input.nodeId === call.nodeId)
          Object.assign(input, {
            nodeId: mapPort("from", input.field).nodeId,
            field: mapPort("from", input.field).port,
          });
        if (input.kind === "expression")
          node.inputs[name] = remapExpression(input, (id, port) => {
            if (id !== call.nodeId) return;
            if (port !== undefined) return mapPort("from", port);
            if (exit.length !== 1 || !exit[0]) invalid();
            return { nodeId: rename(exit[0].nodeId) };
          });
      }
    for (const edge of graph.edges)
      for (const dir of ["from", "to"] as const)
        if (edge[dir].nodeId === call.nodeId) edge[dir] = mapPort(dir, edge[dir].port);
    for (const edge of inner.edges)
      graph.edges.push({
        from: { ...edge.from, nodeId: rename(edge.from.nodeId) },
        to: { ...edge.to, nodeId: rename(edge.to.nodeId) },
      });
    for (const n of inner.nodes) {
      if (
        [
          "manual",
          "schedule",
          "interval",
          "delay",
          "file",
          "table",
          "rss",
          "web",
          "telegram",
          "signal",
          "webhook",
          "form",
        ].includes(n.type)
      )
        invalid();
      n.nodeId = rename(n.nodeId);
      depth.set(n.nodeId, level + 1);
      for (const [name, input] of Object.entries(n.inputs)) {
        if (input.kind === "field") input.nodeId = rename(input.nodeId);
        if (input.kind === "expression")
          n.inputs[name] = remapExpression(input, (id, port) => ({ nodeId: rename(id), port }));
      }
    }
    for (const [name, value] of Object.entries(call.inputs)) {
      const dest = mapPort("to", name);
      const n = inner.nodes.find((n) => n.nodeId === dest.nodeId);
      if (!n) invalid();
      n.inputs[dest.port] = value;
    }
    graph.nodes.splice(index, 1, ...inner.nodes);
  }
  return invalid();
}
