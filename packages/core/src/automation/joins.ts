import type { AutomationValue } from "@luna/protocol";

type Arrival = { value: AutomationValue } | { error: string } | { skipped: true };
export interface JoinState {
  mode: "all" | "first" | "each";
  active: string[];
  arrivals: { branch: string; result: Arrival }[];
  closed: boolean;
}
export function openJoin(mode: JoinState["mode"], order: string[], active: string[]): JoinState {
  const selected = new Set(active);
  if (
    order.length > 512 ||
    new Set(order).size !== order.length ||
    active.some((x) => !order.includes(x))
  )
    throw new Error("invalid_branches");
  return {
    mode,
    active: order.filter((x) => selected.has(x)),
    arrivals: [],
    closed: !active.length,
  };
}

/** Persist the updated join and its continuation together with the step outcome. */
export function joinArrival(state: JoinState, branch: string, result: Arrival) {
  if (
    state.closed ||
    !state.active.includes(branch) ||
    state.arrivals.some((a) => a.branch === branch)
  )
    return null;
  state.arrivals.push({ branch, result });
  const complete = state.active.length === state.arrivals.length;
  const won = state.mode === "first" && "value" in result;
  state.closed = complete || won;
  if (!state.closed && state.mode !== "each") return null;
  const arrived = new Map(state.arrivals.map((a) => [a.branch, a.result]));
  const values: AutomationValue[] = [],
    failed: string[] = [],
    cancel: string[] = [];
  for (const id of state.active) {
    if (state.mode === "each" && id !== branch) continue;
    const entry = arrived.get(id);
    if (!entry) cancel.push(id);
    else if ("error" in entry) failed.push(id);
    else if ("value" in entry) values.push(entry.value);
  }
  return { continuation: state.mode === "each" ? branch : "joined", values, failed, cancel };
}
