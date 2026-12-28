import type { AutomationLease, CompiledAutomation } from "@luna/core";
import type { AutomationNode, AutomationVersion } from "@luna/protocol";
import type { AIDispatch } from "./ai-dispatch.ts";
import {
  classifyFailure,
  decideFailure,
  type Failure,
  type FailurePolicy,
  requestAssistance,
  type Transition,
} from "./failures.ts";

function strategy(value: unknown): NonNullable<FailurePolicy["strategy"]> {
  switch (value) {
    case undefined:
      return "smart";
    case "smart":
    case "skip":
    case "stop":
    case "branch":
    case "retry":
    case "ask":
    case "ai":
      return value;
    default:
      return "stop";
  }
}

export function failureRoute(
  lease: AutomationLease,
  cause: Failure | string,
  content: AutomationVersion,
  plan: CompiledAutomation,
  startedAt: number,
) {
  const { step } = lease;
  const config = content.graph.nodes.find((n) => n.nodeId === step.nodeId)?.config ?? {};
  const edges = (plan.next.get(step.nodeId) ?? []).filter((e) => e.from.port === "error");
  const assistant =
    edges.length === 1
      ? content.graph.nodes.find(
          (n) =>
            n.nodeId === edges[0]?.to.nodeId &&
            (n.type === "ai" || n.type === "model" || n.type === "extract"),
        )
      : undefined;
  const tokens = assistant?.config.maxTokens;
  const limits = assistant?.config.limits;
  const block = limits && typeof limits === "object" && "block" in limits ? limits.block : null;
  const quota = block && typeof block === "object" && "tokens" in block ? block.tokens : null;
  const frames = Array.isArray(step.state) ? step.state : [];
  const depth = frames.filter(
    (f) => f && typeof f === "object" && "kind" in f && f.kind === "error",
  ).length;
  const failure =
    typeof cause === "string"
      ? classifyFailure(
          { code: cause },
          { input: step.input, nodeId: step.nodeId, attempt: step.attempt, safe: false },
        )
      : cause;
  const timeout = config.timeoutMs;
  const policy = {
    strategy: strategy(config.onError),
    strict:
      config.strict === true &&
      !content.graph.nodes.some((n) => n.nodeId === step.nodeId && n.type === "collect"),
    depth,
    hasBranch: edges.length > 0,
    waits: step.attempt - 1,
    remainingMs: typeof timeout === "number" ? startedAt + timeout - Date.now() : Infinity,
    aiRemaining:
      typeof tokens === "number" && typeof quota === "number" ? Math.min(tokens, quota) : 0,
  };
  const transition = decideFailure(failure, policy);
  const { code, message, nodeId, itemId, attempt, version } = failure;
  const data = {
    code: typeof cause === "string" ? cause : code,
    message,
    nodeId,
    itemId,
    attempt,
    strategy: transition.kind,
    ...(failure.files ? { files: failure.files } : {}),
    ...(version === undefined ? {} : { version }),
  };
  return { transition, data, edges, frames, assistant };
}

/** Only a schema-constrained proposal, never run the assistant's graph successors. */
export async function diagnoseFailure(
  ai: AIDispatch,
  lease: AutomationLease,
  node: AutomationNode,
  version: AutomationVersion,
  transition: Transition,
  signal: AbortSignal,
  current: () => boolean,
) {
  return requestAssistance(transition, async (job) => {
    const item = job.items[0];
    if (!item) throw Error("missing_diagnosis");
    const out = await ai.run(
      lease,
      {
        ...node,
        type: "extract",
        inputs: {},
        config: {
          ...node.config,
          prompt: job.instruction,
          fields: { proposal: "string" },
          cache: false,
          maxTokens: job.diagnosis.maxTokens,
        },
      },
      { diagnosis: item.value },
      version,
      signal,
      current,
    );
    if (!("reason" in out) || typeof out.reason !== "string" || out.value === undefined)
      throw Error("invalid_diagnosis");
    return { status: "proposal", rows: [{ id: item.id, reason: out.reason, value: out.value }] };
  });
}
