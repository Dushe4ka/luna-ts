import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  type AutomationCatalog,
  AutomationEffects,
  AutomationGroups,
  type AutomationLease,
  AutomationRunner,
  type AutomationRunSpec,
  AutomationRuns,
  type AutomationStep,
  AutomationStoreError,
  AutomationWaits,
  type AutomationWindow,
  type CompiledAutomation,
  compileAutomation,
  resolveInputs,
  type SessionInfo,
} from "@luna/core";
import {
  type AutomationActionRequest,
  type AutomationGroupDecision,
  AutomationGroupWindow,
  type AutomationItem,
  type AutomationNode,
  type AutomationPermission,
  AutomationTrigger,
  type AutomationValue,
  type AutomationVersion,
  ScheduleRule,
} from "@luna/protocol";
import type { ServerState } from "../app.ts";
import { LUNA_NOTICE } from "../turns.ts";
import { AIDispatch, aiTypes } from "./ai-dispatch.ts";
import { BudgetDelay } from "./budgets.ts";
import { extensionDefinitions } from "./catalog.ts";
import { AutomationClock, type Wake } from "./clock.ts";
import type { Decision, Ticket } from "./continuations.ts";
import { AutomationControl } from "./control.ts";
import type { AutomationEvents } from "./events.ts";
import { expand } from "./expand.ts";
import { ExtensionDispatch, isExtension } from "./extension-dispatch.ts";
import { diagnoseFailure, failureRoute } from "./failure-routing.ts";
import { classifyFailure, type Failure } from "./failures.ts";
import { interruptedPath } from "./interrupted.ts";
import { Observations, sourcePolicy, watched } from "./observe.ts";
import { recordChanges } from "./origin.ts";
import {
  ServiceDispatch,
  ServiceReadFailure,
  ServiceUncertain,
  serviceTypes,
} from "./service-dispatch.ts";
import { automationInbox } from "./sources.ts";
import { AutomationWorkspace, fileActions, fileChanges, filePermissions } from "./workspace.ts";

function windowFor(node: AutomationNode): AutomationWindow {
  return AutomationGroupWindow.parse(node.config.window ?? { kind: "batch" });
}
const supported = new Set([
  "collect",
  "parallel",
  "join",
  "switch",
  "loop",
  "break",
  "continue",
  "signal",
  "manual",
  "delay",
  "interval",
  "schedule",
  "notify",
  "if",
  "filter",
  "transform",
  "template",
  "log",
  "calculate",
  "wait",
]);
const token = (...parts: unknown[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");
function seconds(node: AutomationNode) {
  const v = node.config.seconds;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0 || v > 315360000)
    throw new AutomationStoreError(422, "invalid_seconds");
  return v;
}
function scheduleRule(node: AutomationNode) {
  if (node.type === "interval" || node.type === "delay")
    return { type: node.type, seconds: seconds(node) } as const;
  const parsed = ScheduleRule.safeParse(node.config.rule);
  if (!parsed.success || parsed.data.type === "event")
    throw new AutomationStoreError(422, "invalid_schedule");
  return parsed.data;
}

const deliveryNodes = new Set(["manual", "schedule", "interval", "delay", "notify"]);
function localDelivery(content: AutomationVersion) {
  return content.graph.nodes.every(
    (n) =>
      deliveryNodes.has(n.type) && (n.type !== "notify" || (n.config.target ?? "chat") === "chat"),
  );
}
export class AutomationExecution {
  readonly runs: AutomationRuns;
  readonly runner: AutomationRunner;
  private readonly waits: AutomationWaits;
  readonly ai: AIDispatch;
  private readonly extensions: ExtensionDispatch;
  private readonly services: ServiceDispatch;
  private readonly observations: Observations;
  private readonly workspace: AutomationWorkspace;
  private readonly effects: AutomationEffects;
  private readonly active = new Set<Promise<void>>();
  private readonly shutdown = new AbortController();
  private readonly control: AutomationControl;
  private readonly groups: AutomationGroups;
  private readonly clock: AutomationClock;
  private plans = new Map<string, { content: AutomationVersion; plan: CompiledAutomation }>();
  private attached = false;
  private queued = false;
  private stopped = false;

  constructor(
    private state: ServerState,
    private db: Database,
    private events: AutomationEvents,
    private access: (id: string) => SessionInfo | null,
    private catalog: AutomationCatalog,
  ) {
    this.ai = new AIDispatch(state, db);
    this.extensions = new ExtensionDispatch(state, db, this.ai);
    this.services = new ServiceDispatch(state, db);
    this.runs = new AutomationRuns(db);
    this.groups = new AutomationGroups(db);
    this.control = new AutomationControl(db);
    this.workspace = new AutomationWorkspace(state);
    this.observations = new Observations(db, state, access);
    this.effects = new AutomationEffects(db);
    this.runner = new AutomationRunner(this.runs, {
      now: Date.now,
      get maxRuns() {
        return state.planner.automationSlots(0);
      },
      authorize: (run) => this.allowed(run),
    });
    this.waits = new AutomationWaits(db);
    this.clock = new AutomationClock(this.waits, {
      steps: this.runs,
      nextExpiry: () => this.runs.nextExpiry(),
      recover: (now) => {
        this.runner.recover(now);
        this.kick();
      },
    });
    db.run(
      "CREATE TABLE IF NOT EXISTS automation_manual(runId TEXT PRIMARY KEY,sessionId TEXT NOT NULL,digest TEXT NOT NULL)",
    );
    db.run("CREATE INDEX IF NOT EXISTS automation_manual_owner ON automation_manual(sessionId)");
  }
  pending(a: string, v: number) {
    return this.groups.hasOpen(a, v) || automationInbox(this.state.log).advancesPending(a, v);
  }
  start() {
    if (this.attached || this.stopped) return;
    this.attached = true;
    this.state.planner.setAutomationClock(this.state, {
      clock: this.clock,
      active: () => this.active.size,
      accept: (batch) => {
        this.accept(batch);
      },
    });
    this.kick();
  }
  async stop() {
    this.stopped = true;
    if (this.attached) {
      this.attached = false;
      this.state.planner.setAutomationClock(this.state, undefined);
    }
    this.shutdown.abort();
    this.observations.stop();
    await Promise.allSettled(this.active);
    this.ai.stop();
    this.plans.clear();
  }
  arm() {
    if (!this.attached) return this.start();
    this.state.planner.arm(this.state);
  }
  private allowed(run: AutomationRunSpec) {
    const store = this.state.log.automations();
    const info = this.access(run.sessionId);
    if (!info) return false;
    const def = store.get(run.sessionId, run.automationId);
    if (
      !def ||
      def.state === "archived" ||
      def.state === "attention" ||
      def.projectId !== createHash("sha256").update(info.workdir).digest("hex")
    )
      return false;
    const grant = store.grant(run.sessionId, run.automationId, run.version);
    return (
      grant?.id === run.grantId &&
      grant.revision === run.grantRevision &&
      grant.ownerId === def.ownerId &&
      grant.projectId === def.projectId
    );
  }
  catalogFor(content: AutomationVersion, sid?: string) {
    if (!sid || !content.graph.nodes.some((n) => isExtension(n.type))) return this.catalog;
    const all = new Map(this.catalog);
    for (const def of extensionDefinitions(this.state, sid))
      all.set(`${def.type}@${def.version}`, def);
    return all;
  }
  private executor(type: string) {
    return isExtension(type) ? this.extensions : serviceTypes.has(type) ? this.services : this.ai;
  }
  supported(type: string) {
    return (
      isExtension(type) ||
      serviceTypes.has(type) ||
      aiTypes.has(type) ||
      supported.has(type) ||
      fileActions.has(type) ||
      watched.has(type)
    );
  }
  check(version: AutomationVersion, info?: SessionInfo, plan?: CompiledAutomation) {
    const issues: { nodeId: string; code: string }[] = [];
    for (const n of version.graph.nodes) {
      if (isExtension(n.type) || serviceTypes.has(n.type)) {
        const dispatcher = this.executor(n.type);
        try {
          if (info) dispatcher.permissions(info, n, version);
          else dispatcher.check(n);
        } catch {
          issues.push({ nodeId: n.nodeId, code: "unavailable_block" });
        }
      }
      if (aiTypes.has(n.type)) {
        try {
          if (info) this.ai.permissions(info, n, version);
          else this.ai.check(n);
        } catch {
          issues.push({ nodeId: n.nodeId, code: "invalid_ai_config" });
        }
      }
      if (n.type === "signal" && (typeof n.config.name !== "string" || !n.config.name.trim()))
        issues.push({ nodeId: n.nodeId, code: "signal_name" });
      try {
        if (n.type === "read" && n.config.sourceId !== undefined) {
          const source = version.graph.nodes.find((node) => node.nodeId === n.config.sourceId);
          if (
            source?.type !== "file" ||
            source.config.event === "deleted" ||
            !plan?.available.get(n.nodeId)?.has(source.nodeId)
          )
            throw Error("invalid_source");
        }
        filePermissions(n);
        if (watched.has(n.type)) sourcePolicy(n, this.state);
      } catch {
        issues.push({ nodeId: n.nodeId, code: "invalid_path" });
      }
      if (!this.supported(n.type)) issues.push({ nodeId: n.nodeId, code: "unavailable_block" });
      if (
        n.type === "notify" &&
        ((n.config.target ?? "chat") !== "chat" ||
          n.config.recipient !== undefined ||
          (!n.inputs.text && typeof n.config.text !== "string"))
      )
        issues.push({ nodeId: n.nodeId, code: "invalid_notification" });
      if ((n.type === "if" || n.type === "filter") && !n.inputs.condition && !n.config.condition)
        issues.push({ nodeId: n.nodeId, code: "invalid_condition" });
      try {
        if (["delay", "interval", "wait"].includes(n.type)) seconds(n);
        if (n.type === "schedule") scheduleRule(n);
        if (n.type === "collect") windowFor(n);
      } catch {
        issues.push({ nodeId: n.nodeId, code: "invalid_schedule" });
      }
    }
    return issues;
  }
  permissions(version: AutomationVersion, info?: SessionInfo): AutomationPermission[] {
    const permissions = version.graph.nodes.flatMap(filePermissions);
    for (const node of version.graph.nodes)
      if (aiTypes.has(node.type) || isExtension(node.type) || serviceTypes.has(node.type)) {
        if (!info) throw new AutomationStoreError(422, "missing_ai_session");
        permissions.push(...this.executor(node.type).permissions(info, node, version));
      }
    for (const node of version.graph.nodes)
      if (watched.has(node.type)) permissions.push(sourcePolicy(node, this.state).permission);
    if (version.graph.nodes.some((n) => n.type === "notify"))
      permissions.push({ kind: "notify", recipient: { kind: "recipient", ref: "chat" } });
    return permissions;
  }
  schedule(sessionId: string, id: string, version: number, content: AutomationVersion) {
    this.ai.published(id, sessionId, version, content);
    const previous = this.state.log.automations().version(sessionId, id, version - 1);
    if (previous) this.stateChanged(id, previous.content, "archived", false);
    const now = Date.now();
    const direct = localDelivery(content);
    for (const n of content.graph.nodes) {
      const observed = watched.has(n.type);
      if (!observed && !["schedule", "interval", "delay"].includes(n.type)) continue;
      const key = JSON.stringify([sessionId, id, version, n.nodeId]);
      this.clock.schedule(
        {
          id: key,
          rule: observed
            ? { type: "interval", seconds: sourcePolicy(n, this.state).seconds }
            : scheduleRule(n),
          zone: content.settings.zone ?? "UTC",
          miss: content.settings.miss ?? "once",
          localDelivery: direct,
        },
        now,
      );
      if (this.state.log.automations().get(sessionId, id)?.state === "paused")
        this.waits.pause(key);
    }
  }
  stateChanged(
    id: string,
    _content: AutomationVersion,
    state: "active" | "paused" | "archived",
    cancel = true,
  ) {
    for (const { id: key } of this.db
      .query<{ id: string }, [string]>(
        "SELECT id FROM automation_wakes WHERE kind='schedule' AND json_valid(id) AND json_extract(id,'$[1]')=?",
      )
      .all(id)) {
      if (state === "archived") this.waits.cancel(key, "schedule");
      else if (state === "active") this.waits.resume(key, Date.now());
      else this.waits.pause(key);
    }
    if (state === "archived" && cancel) {
      for (const row of this.db
        .query<{ runId: string }, [string]>(
          "SELECT runId FROM automation_runs WHERE automationId=? AND finishedAt IS NULL",
        )
        .all(id))
        this.runner.cancel(row.runId);
    }
  }
  private accept(batch: readonly Wake[]) {
    for (const wake of batch) {
      if (wake.kind === "group") {
        this.collectDue();
        continue;
      }
      if (wake.kind === "wait" || wake.kind === "retry") {
        const ref = JSON.parse(wake.id);
        if (!this.runner.wake(ref)) this.runner.pause(ref.runId);
        continue;
      }
      if (wake.kind !== "schedule") continue;
      const [sessionId, a, v, nodeId]: [string, string, number, string] = JSON.parse(wake.id);
      const store = this.state.log.automations();
      const def = store.get(sessionId, a);
      if (def?.state !== "active" || def.currentVersion !== v) continue;
      const node = store
        .version(sessionId, a, v)
        ?.content.graph.nodes.find((n) => n.nodeId === nodeId);
      if (!node || !this.access(sessionId)) {
        this.waits.pause(wake.id);
        continue;
      }
      if (watched.has(node.type)) {
        this.observations.enqueue(wake.id, wake.at);
        continue;
      }
      this.enqueue(sessionId, a, v, node, token(wake.id, wake.at), [
        { id: "scheduled", fields: { at: wake.at } },
      ]);
    }
    this.kick();
  }
  manual(
    sessionId: string,
    a: string,
    v: number,
    content: AutomationVersion,
    cmd: AutomationActionRequest,
  ) {
    const node =
      content.graph.nodes.find((n) => n.type === "manual") ??
      content.graph.nodes.find(
        (n) => AutomationTrigger.safeParse({ nodeId: n.nodeId, type: n.type }).success,
      );
    if (!node) throw new AutomationStoreError(422, "missing_trigger");
    const runId = token(sessionId, a, cmd.requestId),
      fingerprint = token(cmd);
    this.state.log.transaction(() => {
      const existing = this.db
        .query<{ digest: string }, [string]>("SELECT digest FROM automation_manual WHERE runId=?")
        .get(runId);
      if (existing) {
        if (existing.digest !== fingerprint) throw new AutomationStoreError(409, "request_reused");
        return;
      }
      this.db.run("INSERT INTO automation_manual VALUES(?,?,?)", [runId, sessionId, fingerprint]);
      const items = cmd.items ?? [{ id: "manual", fields: {} }];
      if (!items.length || new Set(items.map((t) => t.id)).size !== items.length)
        throw new AutomationStoreError(422, "invalid_items");
      this.enqueue(sessionId, a, v, node, runId, items);
    });
    this.kick();
    return { ok: true, runId };
  }
  private enqueue(
    sessionId: string,
    a: string,
    v: number,
    node: AutomationNode,
    runId: string,
    items: AutomationItem[],
  ) {
    const grant = this.state.log.automations().grant(sessionId, a, v);
    if (!grant) throw new AutomationStoreError(409, "grant_revoked");
    const trigger = AutomationTrigger.parse({ nodeId: node.nodeId, type: node.type });
    const definition = this.state.log.automations().version(sessionId, a, v);
    const run = {
      localDelivery: !!definition && localDelivery(definition.content),
      runId,
      automationId: a,
      sessionId,
      version: v,
      trigger,
      grantId: grant.id,
      grantRevision: grant.revision,
    };
    const steps = items.map((input) => ({
      nodeId: node.nodeId,
      stepId: token(node.nodeId, input.id),
      input,
    }));
    if (!this.runner.start(run, steps)) throw new AutomationStoreError(409, "run_denied");
    this.events.append(sessionId, a, "run");
  }
  wakeReady() {
    this.kick();
  }
  private kick() {
    if (this.queued || this.stopped) return;
    this.queued = true;
    setImmediate(() => {
      this.queued = false;
      if (!this.stopped) this.drain();
    });
  }
  private drain() {
    for (let i = 0; i < 16; i++) {
      const deliveryOnly = this.state.planner.automationSlots(this.active.size) <= 0;
      const poll = !deliveryOnly && this.observations.next();
      if (poll) {
        const job = poll.finally(() => {
          this.active.delete(job);
          if (!this.stopped) {
            this.arm();
            this.kick();
          }
        });
        this.active.add(job);
        continue;
      }
      const lease = this.runner.claim(Date.now(), "server", deliveryOnly);
      if (!lease) return;
      try {
        const prepared = this.prepare(lease);
        const ai =
          aiTypes.has(prepared.node.type) ||
          isExtension(prepared.node.type) ||
          serviceTypes.has(prepared.node.type);
        if (
          ai ||
          fileActions.has(prepared.node.type) ||
          ["template", "calculate", "transform", "log"].includes(prepared.node.type)
        ) {
          const job = (ai ? this.aiStep(lease, prepared) : this.fileStep(lease, prepared)).finally(
            () => {
              this.active.delete(job);
              if (!this.stopped) {
                this.arm();
                this.kick();
              }
            },
          );
          this.active.add(job);
          this.arm();
          continue;
        }
        const committed = this.state.log.transaction(() => {
          const notify = this.execute(lease, prepared);
          this.settle(lease);
          return notify;
        });
        committed?.();
      } catch {
        this.state.log.transaction(() => {
          this.failure(lease, "step_failed");
          this.settle(lease);
        });
      }
      this.events.append(lease.run.sessionId, lease.run.automationId, "run");
    }
    this.kick();
  }
  /** Account for paths cut short before a join or collection without executing intervening nodes. */
  private interrupted(lease: AutomationLease, reason: "filtered" | "failed") {
    const { run, step } = lease;
    const nodes = this.load(run).content.graph;
    return interruptedPath(lease, nodes, reason, (node, id) => {
      let key = "null";
      if (node.inputs.key) {
        const { plan } = this.load(run);
        const allowed = plan.available.get(id);
        try {
          const result = resolveInputs(
            { key: node.inputs.key },
            step.input,
            { nodes: nodes.nodes.filter((n) => allowed?.has(n.nodeId)) },
            plan.bindings.get(id),
          );
          key = JSON.stringify(result.key ?? null);
        } catch {
          // Отсутствие ключа не даёт права отправить неполную сводку.
          key = "missing";
        }
      }
      const group = this.groups.acceptMember(
        {
          automationId: run.automationId,
          version: run.version,
          scope: run.sessionId,
          recipient: "chat",
          key,
          runId: run.runId,
          policy: windowFor(node),
          nodeId: id,
          strict: node.config.strict === true,
        },
        step.input,
        Date.now(),
        reason === "failed" ? "failed" : "skipped",
        step.stepId,
      );
      if (group.due !== null) this.waits.enqueue({ id: group.id, kind: "group", at: group.due });
    });
  }
  private failure(lease: AutomationLease, cause: string | Failure) {
    if (!this.runner.isCurrent(lease)) return;
    const { run, step } = lease;
    if (this.runs.step(run.runId, step.stepId)?.effectKey) {
      this.runner.commitStep(lease, { status: "uncertain" });
      return;
    }
    const { content, plan } = this.load(run);
    const { transition, data, frames, edges, assistant } = failureRoute(
      lease,
      cause,
      content,
      plan,
      this.runs.run(run.runId)?.startedAt ?? Date.now(),
    );
    switch (transition.kind) {
      case "reconcile":
        // No registered effect key: still forbid automatic replay.
        this.runner.commitStep(lease, {
          status: "waiting",
          reason: "reconcile",
          continuation: { data },
        });
        return;
      case "cancelled":
        this.runner.cancel(run.runId);
        return;
      case "retry":
      case "wait":
        this.runner.commitStep(lease, {
          status: "waiting",
          reason: "retry",
          wakeAt: Date.now() + transition.delayMs,
          continuation: { data },
        });
        this.arm();
        return;
      case "ai":
        if (assistant) {
          this.diagnose(lease, assistant, content, transition, data);
          return;
        }
        this.askFailure(lease, data);
        return;
      case "ask":
        this.askFailure(lease, data);
        return;
      case "branch": {
        const active = edges.map((e) => token(e));
        if ((this.runs.run(run.runId)?.total ?? 0) + active.length > 10000) break;
        const next = edges.map((edge, i) => {
          const branch = token(edge);
          const state = [{ kind: "error" }, ...frames];
          if (active.length > 1) state.push({ kind: "fork", id: step.stepId, branch, active });
          return {
            nodeId: edge.to.nodeId,
            stepId: token(step.stepId, branch, i),
            branch: "error",
            state,
            ...(step.iterationPath ? { iterationPath: step.iterationPath } : {}),
            input: { ...step.input, fields: { ...step.input.fields, error: data } },
          };
        });
        this.runner.commitStep(lease, { status: "failed", result: data, next });
        return;
      }
      case "skip":
        this.runner.commitStep(lease, {
          status: "skipped",
          result: data,
          next: this.interrupted(lease, "filtered"),
        });
        return;
      case "stop":
        if (this.runner.commitStep(lease, { status: "failed", result: data }))
          this.runner.cancel(run.runId);
        return;
    }
    const next = this.interrupted(lease, "failed");
    this.runner.commitStep(lease, { status: "failed", result: data, next });
  }
  private askFailure(lease: AutomationLease, data: AutomationValue) {
    this.runner.commitStep(lease, { status: "waiting", reason: "ask", continuation: { data } });
  }
  private diagnose(
    lease: AutomationLease,
    node: AutomationNode,
    content: AutomationVersion,
    transition: ReturnType<typeof failureRoute>["transition"],
    data: AutomationItem["fields"],
  ) {
    const renewal = new AbortController();
    const signal = AbortSignal.any([lease.signal, this.shutdown.signal, renewal.signal]);
    const current = () => !signal.aborted && this.runner.isCurrent(lease);
    // Start only after the failure transaction has returned.
    const job = Promise.resolve()
      .then(async () => {
        if (!current()) return;
        const timer = setInterval(() => {
          try {
            if (!this.runner.renew(lease)) renewal.abort();
            else this.arm();
          } catch {
            renewal.abort();
          }
        }, 10000);
        try {
          const proposal = await diagnoseFailure(
            this.ai,
            lease,
            node,
            content,
            transition,
            signal,
            current,
          ).catch(() => undefined);
          if (current()) {
            this.askFailure(lease, { ...data, ...proposal });
            this.events.append(lease.run.sessionId, lease.run.automationId, "run");
          }
        } finally {
          clearInterval(timer);
        }
      })
      .finally(() => {
        this.active.delete(job);
        if (!this.stopped) {
          this.arm();
          this.kick();
        }
      });
    this.active.add(job);
  }
  private settle(lease: AutomationLease) {
    const done = this.runs.run(lease.runId);
    if (done?.finishedAt == null || done.status === "cancelled") return;
    this.groups.sealRun(lease.runId);
    this.collectDue();
  }
  held(session: string, id: string, version: number) {
    return this.groups.held(id, version, session).flatMap(({ runId, ...item }) => {
      const run = this.runs.run(runId);
      return run && this.allowed(run) ? [item] : [];
    });
  }
  resolveGroup(session: string, id: string, group: string, decision: AutomationGroupDecision) {
    this.state.log.transaction(() => {
      const def = this.state.log.automations().get(session, id);
      const held = this.groups.held(id, decision.version, session, group)[0];
      const origin = held && this.runs.run(held.runId);
      if (
        !def ||
        !held ||
        !origin ||
        def.state !== "active" ||
        def.currentVersion !== decision.version ||
        !this.allowed(origin) ||
        origin.status === "cancelled" ||
        (decision.action === "partial" && held.count === 0)
      )
        throw new AutomationStoreError(409, "group_changed");
      this.groups.finish(group, decision.action);
      this.collectDue();
      this.events.append(session, id, "run");
    });
    this.kick();
  }
  private collectDue() {
    for (const group of this.groups.closeDue(Date.now())) {
      const { ref, id, count, skipped, failed } = group;
      const origin = this.runs.run(ref.runId);
      if (!origin || origin.status === "cancelled" || !this.allowed(origin)) continue;
      const plan = this.load(origin).plan;
      const continuation = (plan.next.get(ref.nodeId) ?? [])
        .filter((e) => e.from.port !== "error")
        .map((edge) => ({
          nodeId: edge.to.nodeId,
          stepId: token(id, edge),
          input: { id, fields: { [ref.nodeId]: { count, skipped, failed, groupId: id } } },
        }));
      if (
        !continuation.length ||
        this.runner.start({ ...origin, runId: token("group", id) }, continuation)
      )
        this.groups.acknowledge(id);
    }
  }
  private load(run: AutomationRunSpec) {
    const key = token(run.automationId, run.version);
    const prev = this.plans.get(key);
    if (prev) return prev;
    const original = this.state.log
      .automations()
      .version(run.sessionId, run.automationId, run.version)?.content;
    if (!original) throw Error("missing_version");
    const content = expand(this.state, run.sessionId, original);
    const plan = compileAutomation(content.graph, this.catalogFor(content, run.sessionId));
    if (Array.isArray(plan) || this.check(content, undefined, plan).length)
      throw new Error("invalid_graph");
    if (this.plans.size >= 32) this.plans.delete(this.plans.keys().next().value ?? "");
    this.plans.set(key, { content, plan });
    return { content, plan };
  }
  async resolveAIApproval(
    sessionId: string,
    runId: string,
    stepId: string,
    ticket: Ticket,
    decision: Decision,
  ) {
    const run = this.runs.run(runId);
    const step = this.runs.step(runId, stepId);
    const wait = this.runs.wait(runId, stepId);
    const data = step?.continuation?.data;
    if (
      !run ||
      run.sessionId !== sessionId ||
      !step ||
      !wait ||
      wait.reason !== "approval" ||
      step.status !== "waiting" ||
      !data ||
      typeof data !== "object" ||
      !("reviewId" in data) ||
      data.reviewId !== ticket.reviewId ||
      data.revision !== ticket.revision
    )
      throw new AutomationStoreError(409, "approval_changed");
    const { content } = this.load(run);
    const node = content.graph.nodes.find((n) => n.nodeId === step.nodeId);
    if (
      !node ||
      !(
        ["agent", "team"].includes(node.type) ||
        isExtension(node.type) ||
        serviceTypes.has(node.type)
      )
    )
      throw new AutomationStoreError(409, "approval_changed");
    const current = () =>
      !this.stopped &&
      this.allowed(run) &&
      this.runs.wait(runId, stepId)?.generation === wait.generation;
    try {
      const plan = this.load(run).plan;
      const allowed = plan.available.get(node.nodeId);
      const inputs = resolveInputs(
        node.inputs,
        step.input,
        { nodes: content.graph.nodes.filter((n) => allowed?.has(n.nodeId)) },
        plan.bindings.get(node.nodeId),
      );
      await this.executor(node.type).run(
        { run, step },
        node,
        inputs,
        content,
        this.shutdown.signal,
        current,
        {
          ticket,
          decision,
          wake: () => this.runner.wake(wait),
        },
      );
    } catch {
      throw new AutomationStoreError(409, "approval_changed");
    }
    this.events.append(sessionId, run.automationId, "run");
    this.kick();
    return { ok: true, runId };
  }
  private async aiStep(
    lease: AutomationLease,
    prepared: ReturnType<AutomationExecution["prepare"]>,
  ) {
    const { run } = lease;
    const current = () => this.runner.isCurrent(lease);
    const renewal = new AbortController();
    const signal = AbortSignal.any([lease.signal, this.shutdown.signal, renewal.signal]);
    const timer = setInterval(() => {
      try {
        if (!this.runner.renew(lease)) renewal.abort();
        else this.arm();
      } catch {
        renewal.abort();
      }
    }, 10000);
    try {
      const out = await this.executor(prepared.node.type).run(
        lease,
        prepared.node,
        prepared.inputs,
        this.load(run).content,
        signal,
        current,
      );
      const committed = this.state.log.transaction(() => {
        if (signal.aborted || !current()) return;
        if (out.ticket) {
          this.runner.commitStep(lease, {
            status: "waiting",
            reason: "approval",
            continuation: { data: { ...out.ticket } },
          });
          return;
        }
        const done = this.execute(lease, prepared, out);
        this.settle(lease);
        return done;
      });
      committed?.();
    } catch (error) {
      if (!signal.aborted && current())
        this.state.log.transaction(() => {
          if (error instanceof BudgetDelay) {
            const { until, reason } = error.delay;
            this.runner.commitStep(lease, {
              status: "waiting",
              reason: "budget",
              ...(until !== null ? { wakeAt: until } : {}),
              continuation: { data: { reason } },
            });
          } else if (
            error instanceof ServiceUncertain ||
            (error instanceof AutomationStoreError && error.code === "extension_uncertain")
          ) {
            this.runner.commitStep(lease, { status: "uncertain" });
          } else if (error instanceof ServiceReadFailure) this.failure(lease, error.failure);
          else
            this.failure(
              lease,
              aiTypes.has(prepared.node.type) ? "ai_unavailable" : "service_unavailable",
            );
          this.settle(lease);
        });
    } finally {
      clearInterval(timer);
      this.events.append(run.sessionId, run.automationId, "run");
    }
  }
  private async fileStep(
    lease: AutomationLease,
    prepared: ReturnType<AutomationExecution["prepare"]>,
  ) {
    const { run, step } = lease;
    const { node, inputs } = prepared;
    const key = token(run.runId, step.stepId);
    let receipt: ReturnType<AutomationEffects["begin"]>["receipt"] | undefined;
    try {
      if (fileChanges.has(node.type)) {
        if (!this.runner.beginEffect(lease, key)) return;
        const entry = this.effects.begin(key, run.sessionId, token(inputs, node.config), () =>
          this.runner.isCurrent(lease),
        );
        if (!entry.fresh) {
          this.runner.commitStep(lease, { status: "uncertain" });
          return;
        }
        receipt = entry.receipt;
      }
      const out = await this.workspace.apply(
        lease,
        node,
        inputs,
        AbortSignal.any([lease.signal, this.shutdown.signal]),
      );
      const committed = this.state.log.transaction(() => {
        if (out.status === "succeeded")
          recordChanges(this.state.log, run.sessionId, run.runId, run.automationId, out.changes);
        const unknown =
          out.status === "uncertain" ||
          (out.status !== "succeeded" && out.failure.code === "unknown_effect");
        const settled =
          !receipt ||
          this.effects.finish(
            receipt,
            out.status === "succeeded" ? "confirmed" : unknown ? "unknown" : "rejected",
          );
        if (!this.runner.isCurrent(lease)) return;
        if (!settled || (receipt && unknown)) {
          this.runner.commitStep(lease, { status: "uncertain" });
          return;
        }
        const done =
          out.status === "succeeded" ? this.execute(lease, prepared, out.result) : undefined;
        if (out.status !== "succeeded") {
          if (receipt && !this.runner.checkpoint(lease, { data: null }, key)) {
            this.runner.commitStep(lease, { status: "uncertain" });
            return;
          }
          this.failure(lease, unknown ? { ...out.failure, code: "unknown_effect" } : out.failure);
        }
        this.settle(lease);
        return done;
      });
      committed?.();
    } catch (error) {
      this.state.log.transaction(() => {
        if (receipt) this.effects.finish(receipt, "unknown");
        this.failure(
          lease,
          classifyFailure(error, {
            input: step.input,
            nodeId: step.nodeId,
            attempt: step.attempt,
            safe: !fileChanges.has(node.type),
          }),
        );
        this.settle(lease);
      });
    }
    this.events.append(run.sessionId, run.automationId, "run");
  }
  private prepare(lease: AutomationLease) {
    const { step, run } = lease,
      { content, plan } = this.load(run);
    const node = content.graph.nodes.find((n) => n.nodeId === step.nodeId);
    if (!node) throw new Error("missing_step");
    const allowed = plan.available.get(step.nodeId);
    const inputs = resolveInputs(
      node.inputs,
      step.input,
      { nodes: content.graph.nodes.filter((n) => allowed?.has(n.nodeId)) },
      plan.bindings.get(node.nodeId),
    );
    return { node, inputs, plan };
  }
  private execute(
    lease: AutomationLease,
    { node, inputs, plan }: ReturnType<AutomationExecution["prepare"]>,
    result?: AutomationValue,
  ) {
    const { run, step } = lease;
    if (node.type === "collect") {
      const now = Date.now();
      const policy = windowFor(node);
      const group = this.groups.acceptMember(
        {
          automationId: run.automationId,
          version: run.version,
          nodeId: node.nodeId,
          scope: run.sessionId,
          recipient: "chat",
          key: JSON.stringify(inputs.key ?? null),
          runId: run.runId,
          policy,
          strict: node.config.strict === true,
        },
        step.input,
        now,
        "ok",
        step.stepId,
      );
      if (!this.runner.commitStep(lease, { status: "succeeded", result: { groupId: group.id } }))
        throw new Error("expired_lease");
      if (group.due !== null) {
        this.waits.enqueue({ id: group.id, kind: "group", at: group.due });
        this.arm();
      }
      return;
    }
    let value: AutomationValue = result ?? inputs;
    if (run.trigger.nodeId === node.nodeId) value = step.input.fields;
    if (node.type === "wait" && !step.continuation) {
      const wakeAt = Date.now() + seconds(node) * 1000;
      this.runner.commitStep(lease, {
        status: "waiting",
        reason: "delay",
        wakeAt,
        continuation: { data: null },
      });
      this.arm();
      return;
    }
    const route = this.control.route(lease, node, plan, inputs, value, "out");
    if (route.skip && !route.next.length && node.type === "filter")
      (route.next as AutomationStep[]).push(...this.interrupted(lease, "filtered"));
    const text = inputs.text ?? node.config.text;
    const notify = node.type === "notify";
    if (notify && (typeof text !== "string" || !text.trim() || text.length > 16384))
      throw new Error("invalid_notification");
    if (route.next.length + (this.runs.run(run.runId)?.total ?? 0) > 10_000)
      throw Error("step_limit");
    const notice = { level: "info", text: typeof text === "string" ? text : "" };
    const committed = this.state.log.transaction(() => {
      if (
        !this.runner.commitStep(lease, {
          status: route.skip ? "skipped" : "succeeded",
          result: route.value,
          next: route.joinPending ? () => [] : route.next,
        })
      )
        throw new Error("expired_lease");
      if (notify) this.state.log.append(run.sessionId, LUNA_NOTICE, notice);
      return true;
    });
    if (committed)
      return () => {
        for (const sibling of route.abort ?? [])
          this.runs.signals.release({ runId: run.runId, ...sibling })?.abort();
        if (route.abort?.length) this.arm();
        if (notify) {
          this.state.runtimes.peek(run.sessionId)?.session.notify({ event: "notice", ...notice });
          this.state.status.publish({ event: "planner_changed", finished: run.sessionId });
        }
      };
  }
  history(sessionId: string, id: string) {
    return this.db
      .query<
        {
          runId: string;
          version: number;
          grantId: string;
          grantRevision: number;
          status: string;
          startedAt: number;
          finishedAt: number | null;
          automationId: string;
        },
        [string, string, number]
      >(
        "SELECT runId,automationId,version,status,startedAt,finishedAt,grantId,grantRevision FROM automation_runs WHERE sessionId=? AND automationId=? AND (finishedAt IS NULL OR finishedAt>?) ORDER BY startedAt DESC,runId DESC LIMIT 50",
      )
      .all(sessionId, id, Date.now() - 90 * 86400000)
      .flatMap(({ grantId, grantRevision, ...row }) => {
        const grant = this.state.log.automations().grant(sessionId, id, row.version);
        return grant?.id === grantId && grant.revision === grantRevision ? [row] : [];
      });
  }
}
