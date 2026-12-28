import type { AutomationValue } from "@luna/protocol";

export type AutomationCondition =
  | boolean
  | string
  | { and: AutomationCondition[] }
  | { or: AutomationCondition[] }
  | { not: AutomationCondition };
type Predicate = (id: string) => AutomationValue;
export function checkCondition(condition: AutomationCondition, resolve: Predicate): boolean {
  let budget = 1024;
  function visit(c: AutomationCondition, depth: number): boolean {
    if (depth > 32 || --budget < 0) throw new Error("condition_limit");
    if (typeof c === "boolean") return c;
    if (typeof c === "string") {
      const result = resolve(c);
      if (typeof result !== "boolean") throw new Error("expected_boolean");
      return result;
    }
    if ("and" in c && c.and.length) return c.and.every((item) => visit(item, depth + 1));
    if ("or" in c && c.or.length) return c.or.some((item) => visit(item, depth + 1));
    if ("not" in c) return !visit(c.not, depth + 1);
    throw new Error("invalid_condition");
  }
  return visit(condition, 0);
}

export function selectPorts(
  cases: readonly { port: string; when: AutomationCondition }[],
  mode: "first" | "all",
  resolve: Predicate,
) {
  const selected = new Set<string>();
  for (const c of cases)
    if (checkCondition(c.when, resolve)) {
      selected.add(c.port);
      if (mode === "first") break;
    }
  return selected.size ? [...selected] : ["default"];
}

type LoopPolicy =
  | { kind: "repeat"; count: number }
  | { kind: "each"; items: AutomationValue[] }
  | { kind: "while" }
  | { kind: "until" };
interface Iteration {
  /** Count of completed iterations. Continue consumes one iteration too. */
  index: number;
  steps: number;
  condition: boolean;
  control: "next" | "break" | "continue";
  cancelled: boolean;
}
export function advanceLoop(policy: LoopPolicy, state: Iteration) {
  const { index, steps, condition, control, cancelled } = state;
  if (cancelled) throw new Error("cancelled");
  if (!Number.isSafeInteger(index) || index < 0 || !Number.isSafeInteger(steps) || steps < 0)
    throw new Error("invalid_state");
  if (steps >= 10000) throw new Error("step_limit");
  if (
    policy.kind === "repeat" &&
    (!Number.isSafeInteger(policy.count) || policy.count < 0 || policy.count > 1000)
  )
    throw new Error("iteration_limit");
  if (
    control === "break" ||
    (policy.kind === "while" && !condition) ||
    (policy.kind === "until" && index > 0 && condition) ||
    (policy.kind === "repeat" && index >= policy.count) ||
    (policy.kind === "each" && index >= policy.items.length)
  )
    return { port: "done" as const };
  if (index >= 1000) throw new Error("iteration_limit");
  return {
    port: "body" as const,
    index,
    value: policy.kind === "each" ? policy.items[index] : index,
  };
}
