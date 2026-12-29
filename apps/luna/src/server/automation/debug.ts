import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
  type AutomationLease,
  type AutomationRunner,
  AutomationRuns,
  type AutomationStep,
  AutomationStoreError,
  automationCatalog,
  type CompiledAutomation,
  compileAutomation,
  type EventLog,
  resolveInputs,
} from "@luna/core";
import {
  AutomationId,
  AutomationItem,
  type AutomationNode,
  AutomationTrigger,
  type AutomationValue,
  totalTokens,
  transformFor,
} from "@luna/protocol";
import type { ServerState } from "../app.ts";
import { aiTypes } from "./ai-dispatch.ts";
import { checkApproval, previewApproval } from "./approval.ts";
import { extensionDefinitions } from "./catalog.ts";
import { AutomationControl } from "./control.ts";
import { resolveUnknownEffect } from "./effects.ts";
import { expand } from "./expand.ts";
import { LocalError } from "./failures.ts";
import {
  binding,
  type DebugAccess,
  Fixtures,
  type PreviewSource,
  requireCurrent,
} from "./fixtures.ts";
import { interruptedPath } from "./interrupted.ts";
import { localData } from "./local.ts";
import { InvalidModelResponse, type TypedOutput } from "./model.ts";
import { fingerprint } from "./model-cache.ts";
import { runScript, validateScript } from "./script.ts";
import { executeRecords } from "./tables.ts";
import { runTransform } from "./transforms.ts";
import { retryObservedFile } from "./workspace.ts";

const actions = [
  "check",
  "run",
  "until",
  "step",
  "block",
  "pause",
  "resume",
  "cancel",
  "exit",
  "pin",
  "unpin",
] as const;
export interface PreviewRequest {
  action: (typeof actions)[number];
  id?: string;
  target?: string;
  source?: string;
  breakpoints?: string[];
  input?: AutomationItem;
  sample?: string;
  read?: { ref: string; version: string };
  model?: { nodeId: string; name: string; consent: true; fields: string[] };
}
export type RunCommand = {
  runId: string;
  version: number;
} & (
  | { action: "resolve"; stepId: string; attempt: number; decision: "verified" | "abandon" }
  | {
      action: "pause" | "resume" | "cancel" | "step" | "retry";
      items?: AutomationItem[];
      replaceStep?: string;
    }
);
function strict(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => !keys.includes(k))
  )
    invalid();
}
function ids(value: unknown, max: number) {
  if (!Array.isArray(value) || value.length > max) invalid();
  for (const id of value) AutomationId.parse(id);
}
export function parsePreview(value: unknown): PreviewRequest {
  strict(value, [
    "action",
    "id",
    "target",
    "source",
    "breakpoints",
    "input",
    "sample",
    "read",
    "model",
  ]);
  if (!actions.some((a) => a === value.action)) invalid();
  for (const k of ["id", "target", "source", "sample"])
    if (value[k] !== undefined) AutomationId.parse(value[k]);
  if (value.input !== undefined) AutomationItem.parse(value.input);
  if (value.breakpoints !== undefined) ids(value.breakpoints, 256);
  if (value.read !== undefined) {
    strict(value.read, ["ref", "version"]);
    AutomationId.parse(value.read.ref);
    AutomationId.parse(value.read.version);
  }
  if (value.model !== undefined) {
    strict(value.model, ["nodeId", "name", "consent", "fields"]);
    AutomationId.parse(value.model.nodeId);
    AutomationId.parse(value.model.name);
    ids(value.model.fields, 64);
    if (
      value.model.consent !== true ||
      !Array.isArray(value.model.fields) ||
      !value.model.fields.length
    )
      invalid();
  }
  return value as unknown as PreviewRequest;
}
function parseResolution(value: unknown): RunCommand {
  strict(value, ["action", "runId", "version", "stepId", "attempt", "decision"]);
  const { version, attempt, decision } = value;
  if (
    typeof version !== "number" ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    typeof attempt !== "number" ||
    !Number.isSafeInteger(attempt) ||
    attempt < 1 ||
    (decision !== "verified" && decision !== "abandon")
  )
    invalid();
  return {
    action: "resolve",
    runId: AutomationId.parse(value.runId),
    stepId: AutomationId.parse(value.stepId),
    version,
    attempt,
    decision,
  };
}

export function parseCommand(value: unknown): RunCommand {
  const resolving =
    value && typeof value === "object" && "action" in value && value.action === "resolve";
  if (resolving) return parseResolution(value);
  strict(value, ["action", "runId", "version", "items", "replaceStep"]);
  if (value.replaceStep !== undefined) {
    AutomationId.parse(value.replaceStep);
    if (value.action !== "retry" || !Array.isArray(value.items) || value.items.length !== 1)
      invalid();
  }
  AutomationId.parse(value.runId);
  if (
    !Number.isSafeInteger(value.version) ||
    typeof value.version !== "number" ||
    value.version < 1 ||
    !["pause", "resume", "cancel", "step", "retry"].some((a) => value.action === a)
  )
    invalid();
  if (value.items !== undefined) {
    if (
      !Array.isArray(value.items) ||
      !value.items.length ||
      value.items.length > 500 ||
      value.action !== "retry"
    )
      invalid();
    for (const item of value.items) AutomationItem.parse(item);
  }
  return value as unknown as RunCommand;
}
interface Result {
  nodeId: string;
  stepId: string;
  value: AutomationValue;
  simulated: boolean;
}
export interface PreviewRun {
  id: string;
  status: "checked" | "paused" | "ok" | "cancelled";
  steps: Result[];
  next?: string;
}
interface Options {
  state?: ServerState;
  log: EventLog;
  runs: AutomationRuns;
  runner: AutomationRunner;
  changed: (ctx: DebugAccess, runId: string) => void;
}
function invalid(code = "invalid_request"): never {
  throw new AutomationStoreError(422, code);
}
function conflict(code = "changed"): never {
  throw new AutomationStoreError(409, code);
}
const pure = new Set([
  "if",
  "filter",
  "switch",
  "loop",
  "break",
  "continue",
  "parallel",
  "join",
  "transform",
  "calculate",
  "template",
  "log",
]);
class Sandbox {
  readonly db = new Database(":memory:");
  readonly runs = new AutomationRuns(this.db);
  readonly control = new AutomationControl(this.db);
  readonly id = randomUUID();
  readonly controller = new AbortController();
  readonly steps: Result[] = [];
  readonly queue: AutomationStep[] = [];
  busy = false;
  paused = false;
  closed = false;
  timer?: ReturnType<typeof setTimeout>;
  breakpoints = new Set<string>();
  constructor(
    readonly digest: string,
    readonly plan: CompiledAutomation,
    readonly trigger: AutomationTrigger,
    first: AutomationStep,
    readonly origin?: PreviewSource,
  ) {
    this.queue.push(first);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.controller.abort();
    this.db.close();
  }
  view(): PreviewRun {
    const next = this.queue[0]?.nodeId;
    return {
      id: this.id,
      status: this.closed ? "cancelled" : next ? "paused" : "ok",
      steps: structuredClone(this.steps),
      ...(next ? { next } : {}),
    };
  }
}
export class AutomationDebug {
  private stopped = false;
  private readonly previews = new Map<string, Sandbox>();
  private readonly fixtures: Fixtures;
  private readonly onClose = () => this.stop();
  constructor(private opts: Options) {
    if (opts.log.closed.aborted) conflict("stopped");
    opts.log.closed.addEventListener("abort", this.onClose, { once: true });
    this.fixtures = new Fixtures(opts.log);
  }
  stop() {
    this.stopped = true;
    this.opts.log.closed.removeEventListener("abort", this.onClose);
    for (const s of this.previews.values()) s.close();
    this.previews.clear();
  }
  private discard(s: Sandbox) {
    this.previews.delete(s.id);
    s.close();
  }
  private async read(ctx: DebugAccess, origin: PreviewSource) {
    if (!ctx.read) invalid("read_denied");
    const { source, ref, version } = origin;
    const input = AutomationItem.parse(await ctx.read(source, ref, version));
    if (
      input.id !== ref ||
      input.version === undefined ||
      String(input.version) !== version ||
      input.sourceId !== source
    )
      conflict();
    return input;
  }
  private async create(
    req: PreviewRequest,
    ctx: DebugAccess,
    digest: string,
    plan: CompiledAutomation,
  ) {
    const source = req.source ?? (plan.triggers.length === 1 ? plan.triggers[0] : undefined);
    if (!source || !plan.triggers.includes(source)) invalid("select_source");
    const node = ctx.content.graph.nodes.find((n) => n.nodeId === source);
    const trigger = AutomationTrigger.parse({ nodeId: source, type: node?.type });
    if ([req.input, req.sample, req.read].filter(Boolean).length > 1) invalid();
    let input = req.input ?? { id: "example", fields: {} };
    let origin: PreviewSource | undefined;
    if (req.sample) {
      const sample = this.fixtures.read(ctx, req.sample);
      origin = sample.origin;
      if (origin) {
        if (origin.source !== source) invalid("read_denied");
        await this.read(ctx, origin);
      }
      const fields = sample.value;
      input = {
        id: "sample",
        fields:
          fields && typeof fields === "object" && !Array.isArray(fields)
            ? { ...fields }
            : { value: fields },
      };
    }
    if (req.read) {
      if (!req.source) invalid("read_denied");
      origin = { source, ...req.read };
      input = await this.read(ctx, origin);
    }
    requireCurrent(ctx, digest);
    if (this.stopped) conflict("stopped");
    if (this.previews.size >= 16) conflict("preview_limit");
    const nodeId = req.action === "block" ? req.target : source;
    if (!nodeId) invalid();
    const s = new Sandbox(digest, plan, trigger, { nodeId, stepId: "1", input }, origin);
    this.previews.set(s.id, s);
    s.timer = setTimeout(() => this.discard(s), 30 * 60000).unref();
    return s;
  }
  async preview(request: PreviewRequest, ctx: DebugAccess): Promise<PreviewRun> {
    if (this.stopped) conflict("stopped");
    const req = structuredClone(parsePreview(request));
    const { state } = this.opts;
    if (state) ctx = { ...ctx, content: expand(state, ctx.sessionId, ctx.content) };
    const digest = binding(ctx);
    requireCurrent(ctx, digest);
    const graph = ctx.content.graph;
    const extra =
      state && graph.nodes.some((n) => n.type.startsWith("action."))
        ? extensionDefinitions(state, ctx.sessionId)
        : [];
    // Старые схемы хранят model@1. Подмена нужна только компилятору,
    // исходные узлы и привязка пробы к версии остаются неизменными.
    const compatible = graph.nodes.some((n) => n.type === "model" && n.version === 1)
      ? {
          ...graph,
          nodes: graph.nodes.map((n) =>
            n.type === "model" && n.version === 1 ? { ...n, type: "ai" } : n,
          ),
        }
      : graph;
    const plan = compileAutomation(compatible, automationCatalog(extra));
    if (Array.isArray(plan)) invalid("invalid_graph");
    if (req.action === "check") {
      for (const node of graph.nodes) {
        try {
          if (node.type === "script") validateScript(node);
          if (node.type === "approval") checkApproval(node, state, ctx.sessionId);
        } catch {
          if (node.type === "script")
            throw new AutomationStoreError(422, "invalid_script", "config.code", node.nodeId);
          throw new AutomationStoreError(422, "invalid_approval", "config", node.nodeId);
        }
      }
      return { id: "check", status: "checked", steps: [] };
    }
    if (req.id && (req.read || req.source || req.input || req.sample)) invalid();
    const nodes = new Map(graph.nodes.map((n) => [n.nodeId, n]));
    if (req.model) {
      const target = nodes.get(req.model.nodeId);
      if (
        !ctx.model ||
        !target ||
        !aiTypes.has(target.type) ||
        target.type === "agent" ||
        target.type === "team" ||
        (target.config.model !== undefined && target.config.model !== req.model.name)
      )
        invalid("model_denied");
    }
    if ((req.target && !nodes.has(req.target)) || req.breakpoints?.some((id) => !nodes.has(id)))
      invalid("missing_node");
    if (["pin", "unpin", "until", "block"].includes(req.action) && !req.target) invalid();
    if (!req.id && !["run", "until", "step", "block"].includes(req.action)) invalid();
    const s = req.id ? this.previews.get(req.id) : await this.create(req, ctx, digest, plan);
    if (!s || s.closed || s.digest !== digest) conflict("stale_preview");
    requireCurrent(ctx, digest);
    if (req.action === "cancel" || req.action === "exit") {
      this.discard(s);
      return s.origin ? { ...s.view(), steps: [] } : s.view();
    }
    if (req.id && s.origin) {
      await this.read(ctx, s.origin);
      requireCurrent(ctx, digest);
      if (s.closed) conflict("stopped");
    }
    if (req.action === "pause") {
      s.paused = true;
      return s.view();
    }
    if (s.busy) conflict("busy");
    if (req.action === "pin" || req.action === "unpin") {
      const target = req.target ?? invalid();
      if (req.action === "pin") {
        // Поздняя ветка закрытого join не выдаёт нового результата.
        const join = nodes.get(target)?.type === "join";
        const step = s.steps.findLast((t) => t.nodeId === target && (!join || t.value !== null));
        if (!step) invalid("missing_sample");
        this.fixtures.save(ctx, target, step.value, s.id, s.origin);
      } else this.fixtures.remove(ctx, target);
      return s.view();
    }
    if (req.breakpoints) s.breakpoints = new Set(req.breakpoints);
    s.busy = true;
    s.paused = false;
    let first = true;
    try {
      while (s.queue.length && !s.paused) {
        const step = s.queue[0];
        if (!step || s.steps.length >= 10000) invalid("step_limit");
        if (
          (req.action === "until" && step.nodeId === req.target) ||
          (s.breakpoints.has(step.nodeId) && !(first && ["resume", "step"].includes(req.action)))
        )
          break;
        const node = nodes.get(step.nodeId) ?? invalid("missing_node");
        await this.execute(ctx, s, step, node, req);
        if (s.steps.length % 32 === 0) await new Promise<void>((done) => setImmediate(done));
        if (s.closed) conflict("stopped");
        first = false;
        if (req.action === "step" || req.action === "block") break;
      }
      requireCurrent(ctx, digest);
      return s.view();
    } catch (error) {
      this.discard(s);
      throw error;
    } finally {
      s.busy = false;
    }
  }
  private async execute(
    ctx: DebugAccess,
    s: Sandbox,
    step: AutomationStep,
    node: AutomationNode,
    req: PreviewRequest,
  ) {
    requireCurrent(ctx, s.digest);
    const { sessionId, automationId, version, grantId, grantRevision } = ctx;
    const run = {
      sessionId,
      automationId,
      version,
      grantId,
      grantRevision,
      runId: s.id,
      trigger: s.trigger,
    };
    const lease: AutomationLease = {
      run,
      runId: s.id,
      stepId: step.stepId,
      generation: 1,
      worker: "preview",
      expiresAt: Number.MAX_SAFE_INTEGER,
      signal: s.controller.signal,
      step: {
        ...step,
        runId: s.id,
        generation: 1,
        status: "running",
        worker: "preview",
        expiresAt: null,
        result: null,
        effectKey: null,
        attempt: 1,
        continuation: null,
      },
    };
    const allowed = s.plan.available.get(node.nodeId);
    const inputs = resolveInputs(
      node.inputs,
      step.input,
      { nodes: ctx.content.graph.nodes.filter((n) => allowed?.has(n.nodeId)) },
      s.plan.bindings.get(node.nodeId),
    );
    const source = s.trigger.nodeId === node.nodeId;
    let value: AutomationValue = source ? step.input.fields : inputs;
    let simulated = !source && !pure.has(node.type);
    const history = this.opts.log.automationHistory();
    const choice = req.model;
    if (choice?.nodeId === node.nodeId) {
      if (!ctx.model) invalid("model_denied");
      const fields = Object.fromEntries(
        choice.fields.map((key) => {
          if (!Object.hasOwn(step.input.fields, key)) invalid("missing_field");
          return [key, step.input.fields[key]];
        }),
      );
      // The provider echoes one item per preview call. Its source identity stays local.
      const selected = AutomationItem.parse({
        id: "preview",
        version: 1,
        fields: history.clean(fields),
      });
      if (choice.fields.some((key) => !Object.hasOwn(selected.fields, key)))
        invalid("missing_field");
      const record = (charge: Pick<TypedOutput, "usage" | "cost">, error?: "invalid_response") => {
        requireCurrent(ctx, s.digest);
        history.appendRecord({
          ...run,
          stepId: step.stepId,
          nodeId: node.nodeId,
          at: ctx.now(),
          attempt: 1,
          ...(error ? { status: "failed", error } : { status: "succeeded" }),
          mode: "minimal",
          preview: true,
          model: choice.name,
          cost: charge.cost,
          tokens: totalTokens(charge.usage),
        });
      };
      // Bind the explicit choice before resolution and isolate the live cache.
      const result = await ctx.model
        .run(
          { run, step: { ...lease.step, input: selected } },
          { ...node, config: { ...node.config, model: choice.name, cache: false } },
          selected.fields,
          ctx.content,
          s.controller.signal,
          () => !s.closed && ctx.active() && binding(ctx) === s.digest,
        )
        .catch((error: unknown) => {
          if (error instanceof InvalidModelResponse && totalTokens(error.usage) > 0)
            record(error, "invalid_response");
          throw error;
        });
      if (result.ticket || result.model !== choice.name) invalid("model_denied");
      record(result);
      value = result.value;
      simulated = false;
    }
    if (s.closed) conflict();
    // В пробе не открываем путь. Реальное наблюдение уже проверено через read().
    if (node.type === "read" && node.config.as !== "file") {
      const text = inputs.text ?? step.input.fields.text;
      if (node.config.extract === "amount") {
        // Чистое преобразование использует тот же разбор рублей и копеек, что и read.
        const amount = inputs.amount ?? step.input.fields.amount;
        try {
          value = localData(
            {
              node: { ...node, type: "transform" },
              input: step.input,
              inputs: amount === undefined ? { text: text ?? "" } : { row: { Сумма: amount } },
            },
            { preview: true },
          );
        } catch (error) {
          if (error instanceof LocalError)
            throw new AutomationStoreError(422, error.code, "amount", node.nodeId);
          throw error;
        }
      } else value = { ...inputs, text: typeof text === "string" ? text : "" };
    }
    if (["transform", "calculate", "template", "log"].includes(node.type)) {
      value = localData({ node, inputs, input: step.input }, { preview: true });
    }
    if (node.type === "script") {
      value = { value: runScript(node, inputs) };
      simulated = false;
    }
    if (transformFor(node.type)) {
      value = runTransform(node, inputs);
      simulated = false;
    }
    if (node.type === "records")
      value = this.opts.log.automationStore((db) =>
        executeRecords(db, { ownerId: "preview", projectId: "preview" }, node, inputs, true),
      );
    const approval = node.type === "approval" ? previewApproval(node, inputs) : undefined;
    const route = s.control.route(
      lease,
      node,
      s.plan,
      inputs,
      approval ?? value,
      approval?.decision ?? "out",
    );
    s.steps.push({
      stepId: step.stepId,
      nodeId: node.nodeId,
      simulated,
      value: history.clean(route.value),
    });
    s.queue.shift();
    if (req.action !== "block") {
      if (route.skip && !route.next.length && node.type === "filter")
        s.queue.push(...interruptedPath(lease, ctx.content.graph, "filtered"));
      else s.queue.push(...route.next);
    }
  }
  control(command: RunCommand, ctx: DebugAccess) {
    if (this.stopped) conflict("stopped");
    const cmd = parseCommand(command);
    const { runner, runs, log } = this.opts;
    const original = runs.run(cmd.runId);
    if (
      !original ||
      original.sessionId !== ctx.sessionId ||
      original.automationId !== ctx.automationId ||
      !ctx.active()
    )
      throw new AutomationStoreError(404, "not_found");
    if (
      original.version !== cmd.version ||
      cmd.version !== ctx.version ||
      original.grantId !== ctx.grantId ||
      original.grantRevision !== ctx.grantRevision
    )
      conflict();
    let runId = cmd.runId;
    log.transaction(() => {
      if (cmd.action === "resolve") {
        const step = runs.step(runId, cmd.stepId);
        if (
          !ctx.active() ||
          step?.status !== "uncertain" ||
          step.attempt !== cmd.attempt ||
          !step.effectKey
        )
          conflict();
        if (
          !resolveUnknownEffect(log, step.effectKey, ctx.sessionId, cmd.decision) ||
          !runner.resolveUncertain(step, step.effectKey, {
            status: cmd.decision === "verified" ? "succeeded" : "skipped",
            result: { decision: cmd.decision, attempt: cmd.attempt },
          })
        )
          conflict();
      } else if (cmd.action === "retry") {
        if (!cmd.items || !["failed", "partial"].includes(original.status)) invalid("not_failed");
        const items = cmd.items;
        if (new Set(items.map((i) => i.id)).size !== items.length) invalid();
        const history = log.automationHistory();
        const failed = new Map<
          string,
          { stepId: string; nodeId: string; version: string; digest: string }
        >();
        const selected = new Set(items.map((i) => i.id));
        let before: number | undefined;
        do {
          const page = history.records(
            {
              sessionId: ctx.sessionId,
              automationId: ctx.automationId,
              runId,
              status: "failed",
              limit: 100,
              ...(before ? { before } : {}),
              authorize: (r) => r.grantId === ctx.grantId && r.grantRevision === ctx.grantRevision,
            },
            ctx.now(),
          );
          for (const r of page.items) {
            if (cmd.replaceStep) {
              const replacement = items[0];
              if (r.stepId === cmd.replaceStep && replacement) {
                failed.set(replacement.id, {
                  stepId: r.stepId,
                  nodeId: r.nodeId,
                  version: String(replacement.version),
                  digest: fingerprint(replacement),
                });
              }
              continue;
            }
            if (!r.replay || !selected.has(r.replay.ref)) continue;
            if (failed.has(r.replay.ref)) conflict("ambiguous_step");
            failed.set(r.replay.ref, {
              stepId: r.stepId,
              nodeId: r.nodeId,
              version: r.replay.version,
              digest: r.replay.digest ?? "",
            });
          }
          before = page.next;
        } while (before);
        runId = randomUUID();
        const steps = items.map((input) => {
          const record = failed.get(input.id);
          if (!record) conflict("input_changed");
          const node = ctx.content.graph.nodes.find((n) => n.nodeId === record.nodeId);
          if (
            !node ||
            (!pure.has(node.type) && !["manual", "read", "ocr", "ai"].includes(node.type))
          )
            conflict("unsafe_retry");
          // У повтора чтения связываем шаг с подтверждённым входом, включая новую версию.
          const observed = node.type === "read" && node.config.sourceId !== undefined;
          if (observed) {
            input = retryObservedFile(
              log,
              original,
              record.stepId,
              node,
              input,
              !!cmd.replaceStep,
              ctx.now(),
            ).input;
          } else if (
            record.version !== String(input.version) ||
            record.digest !== fingerprint(input)
          )
            conflict("input_changed");
          if (!history.link(cmd.runId, record.stepId, runId)) conflict("already_retried");
          return {
            nodeId: record.nodeId,
            stepId: observed
              ? fingerprint(cmd.runId, record.stepId, input)
              : fingerprint(cmd.runId, record.stepId),
            input,
          };
        });
        if (!runner.start({ ...original, runId }, steps)) conflict();
      } else if (!runner[cmd.action](runId)) conflict();
      this.opts.changed(ctx, runId);
    });
    const current = runs.run(runId) ?? conflict();
    return {
      runId,
      status: current.status,
      version: current.version,
      ...(runId === cmd.runId ? {} : { parentRunId: cmd.runId }),
    };
  }
}
export type RunView = ReturnType<AutomationDebug["control"]>;
