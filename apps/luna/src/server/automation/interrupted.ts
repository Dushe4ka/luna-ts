import { createHash } from "node:crypto";
import type { AutomationLease, AutomationStep } from "@luna/core";
import type { AutomationGraph, AutomationNode } from "@luna/protocol";

const token = (...parts: unknown[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");
/** Пропускаем действия остановленной ветви до первой точки синхронизации. */
export function interruptedPath(
  { step }: AutomationLease,
  nodes: AutomationGraph,
  reason: "failed" | "filtered",
  collect?: (node: AutomationNode, id: string) => void,
) {
  const stack = Array.isArray(step.state) ? step.state : [];
  const inFork = stack.some((f) => f && typeof f === "object" && "kind" in f && f.kind === "fork");
  const paths = new Set([step.nodeId]);
  const next: AutomationStep[] = [];
  for (const id of paths) {
    const node = nodes.nodes.find((n) => n.nodeId === id);
    if (!node) continue;
    if (id !== step.nodeId && node.type === "join" && inFork) {
      next.push({
        nodeId: id,
        stepId: token(step.stepId, id, reason),
        input: step.input,
        branch: reason,
        state: stack,
      });
      continue;
    }
    if (id !== step.nodeId && node.type === "collect") {
      collect?.(node, id);
      continue;
    }
    for (const edge of nodes.edges)
      if (edge.from.nodeId === id && edge.from.port !== "error") paths.add(edge.to.nodeId);
  }
  return next;
}
