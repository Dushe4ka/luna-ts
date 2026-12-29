import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  type AutomationCondition,
  type AutomationLease,
  type AutomationStep,
  advanceLoop,
  type CompiledAutomation,
  checkCondition,
  type JoinState,
  joinArrival,
  openJoin,
  selectPorts,
} from "@luna/core";
import type { AutomationItem, AutomationNode, AutomationValue } from "@luna/protocol";
import { matchLegacyEvent } from "./legacy-condition.ts";

type Frame =
  | { kind: "loop"; id: string; index: number; stop: boolean }
  | { kind: "fork"; id: string; branch: string; active: string[] };
type Fields = AutomationItem["fields"];
function digest(...parts: unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}
function iteration(node: AutomationNode, inputs: Fields) {
  const kind = node.config.kind;
  const count = inputs.count ?? node.config.count;
  if (kind === "repeat" && typeof count === "number") return { kind: "repeat" as const, count };
  if (kind === "each" && Array.isArray(inputs.items))
    return { kind: "each" as const, items: inputs.items };
  if ((kind === "until" || kind === "while") && typeof inputs.condition === "boolean")
    return { kind } as const;
  throw Error("invalid_loop");
}

export class AutomationControl {
  constructor(private db: Database) {
    db.run(
      "CREATE TABLE IF NOT EXISTS automation_join(runId TEXT NOT NULL,id TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(runId,id))",
    );
    db.run(
      "CREATE TRIGGER IF NOT EXISTS automation_join_cleanup AFTER DELETE ON automation_runs BEGIN DELETE FROM automation_join WHERE runId=OLD.runId; END",
    );
  }
  private arrive(
    lease: Pick<AutomationLease, "runId" | "step" | "signal">,
    node: AutomationNode,
    fork: Extract<Frame, { kind: "fork" }>,
  ) {
    const { runId } = lease;
    const id = digest(fork.id, node.nodeId);
    const row = this.db
      .query<{ body: string }, [string, string]>(
        "SELECT body FROM automation_join WHERE runId=? AND id=?",
      )
      .get(runId, id);
    const mode = node.config.mode;
    const join: JoinState = row
      ? JSON.parse(row.body)
      : openJoin(mode === "first" || mode === "each" ? mode : "all", fork.active, fork.active);
    const result = joinArrival(
      join,
      fork.branch,
      lease.step.branch === "filtered"
        ? { skipped: true }
        : lease.step.branch === "failed"
          ? { error: "branch_failed" }
          : { value: lease.step.input.fields },
    );
    this.db.run("INSERT OR REPLACE INTO automation_join VALUES(?,?,?)", [
      runId,
      id,
      JSON.stringify(join),
    ]);
    if (result?.cancel.length) {
      const siblings = this.db
        .query<{ stepId: string; generation: number }, [string, string, string]>(`
        SELECT s.stepId,s.generation FROM automation_steps s
        WHERE s.runId=? AND s.status IN ('ready','waiting','running') AND EXISTS (
         SELECT 1 FROM json_each(s.body,'$.state') f
         WHERE json_extract(f.value,'$.kind')='fork' AND json_extract(f.value,'$.id')=?
         AND json_extract(f.value,'$.branch') IN (SELECT value FROM json_each(?)))`)
        .all(runId, fork.id, JSON.stringify(result.cancel));
      for (const { stepId } of siblings) {
        this.db.run("DELETE FROM automation_waits WHERE runId=? AND stepId=?", [runId, stepId]);
        this.db.run(
          `UPDATE automation_steps SET status=CASE WHEN effectKey IS NULL THEN 'cancelled' ELSE 'uncertain' END,
          worker=NULL,expiresAt=NULL WHERE runId=? AND stepId=?`,
          [runId, stepId],
        );
      }
      return { ...result, abort: siblings };
    }
    return result && { ...result, abort: [] };
  }

  route(
    lease: Pick<AutomationLease, "runId" | "step" | "signal">,
    node: AutomationNode,
    plan: CompiledAutomation,
    inputs: Fields,
    value: AutomationValue,
    port: string,
  ) {
    const { step } = lease;
    const frames: Frame[] = Array.isArray(step.state)
      ? (structuredClone(step.state) as Frame[])
      : [];
    const top = frames.at(-1);
    let ports = [port];
    const joinPending = false;
    let abort: { stepId: string; generation: number }[] = [];
    if (node.type === "if" || node.type === "filter") {
      const condition = node.config.condition;
      const ok =
        node.type === "filter" && condition && typeof condition === "object" && "event" in condition
          ? matchLegacyEvent(condition.event, step.input, inputs.text)
          : checkCondition(
              (condition ?? inputs.condition) as AutomationCondition,
              (key) => inputs[key] ?? null,
            );
      ports = [node.type === "if" ? (ok ? "yes" : "no") : ok ? "out" : "skip"];
    }
    const outgoing = plan.next.get(node.nodeId) ?? [];
    if (node.type === "parallel")
      ports = [...new Set(outgoing.map((e) => e.from.port).filter((p) => p !== "error"))];
    if (node.type === "switch") {
      if (!Array.isArray(node.config.cases)) throw Error("invalid_switch");
      const cases = node.config.cases.map((c) =>
        typeof c === "string"
          ? { port: c, when: c }
          : (c as { port: string; when: AutomationCondition }),
      );
      ports = selectPorts(
        cases,
        node.config.mode === "all" ? "all" : "first",
        (k) => inputs[k] ?? null,
      );
    }
    if (node.type === "loop") {
      const current =
        top?.kind === "loop" && top.id === node.nodeId ? (frames.pop() as typeof top) : undefined;
      const it = advanceLoop(iteration(node, inputs), {
        index: current?.index ?? 0,
        steps: lease.step.iterationPath?.length ?? 0,
        control: current?.stop ? "break" : "next",
        condition: inputs.condition === true,
        cancelled: lease.signal.aborted,
      });
      ports = [it.port];
      if (it.port === "body") {
        value = { index: it.index, item: it.value ?? null };
        frames.push({ kind: "loop", id: node.nodeId, index: it.index + 1, stop: false });
      }
    }
    if (node.type === "join" && top?.kind === "fork") {
      const arrival = this.arrive(lease, node, top);
      if (!arrival) return { next: [], joinPending: true, skip: false, value: null };
      if (!arrival.values.length) {
        if (arrival.failed.length) throw Error("all_branches_failed");
        return { next: [], joinPending: false, skip: true, value: null };
      }
      frames.pop();
      abort = arrival.abort;
      value = { values: arrival.values, failed: arrival.failed };
    }
    const selected = outgoing.filter((e) => ports.includes(e.from.port));
    const input = { ...step.input, fields: { ...step.input.fields, [node.nodeId]: value } };
    const next: AutomationStep[] = [];
    function append(id: string, path: Frame[], key: string) {
      next.push({
        nodeId: id,
        input,
        stepId: digest(step.stepId, id, key),
        state: path,
        iterationPath: path.flatMap((f) => (f.kind === "loop" ? [f.index - 1] : [])),
      });
    }
    const active = selected.map((e) => digest(e));
    for (const [i, edge] of selected.entries()) {
      const stack = frames.slice();
      const branch = active[i];
      if (!branch) throw Error("missing_branch");
      if (selected.length > 1) stack.push({ kind: "fork", id: step.stepId, branch, active });
      append(edge.to.nodeId, stack, branch);
    }
    if (
      (!next.length || node.type === "break" || node.type === "continue") &&
      top?.kind === "loop" &&
      node.type !== "loop"
    ) {
      next.length = 0;
      top.stop = node.type === "break";
      append(top.id, frames, "return");
    }
    return { next, joinPending, abort, skip: ports[0] === "skip", value };
  }
}
