import type { Database } from "bun:sqlite";
import {
  type AutomationLease,
  type AutomationRunner,
  type AutomationRunSpec,
  type AutomationRuns,
  AutomationStoreError,
} from "@luna/core";
import {
  type AutomationItem,
  type AutomationNode,
  type AutomationValue,
  type ScheduleBinding,
  StepApproval,
  StepApprovalConfig,
  StepApprovalDecision,
  StepApprovalFieldName,
} from "@luna/protocol";
import { sensitiveScheduleText } from "../../extensions/schedule-event.ts";
import type { ServerState } from "../app.ts";
import { type ChannelPlannerContext, resolveBinding } from "../planner-delivery.ts";
import { fingerprint } from "./model-cache.ts";
import { automationChatRecipient, automationInPlan, automationScopeInfo } from "./scope.ts";
import { channelAccess } from "./suggestions.ts";

type Fields = AutomationItem["fields"];
type Ref = Pick<StepApproval, "sessionId" | "automationId" | "runId" | "stepId" | "version">;
type Telegram = { ctx: ChannelPlannerContext; key: string };
const reason = "step_approval";

function changed(): never {
  throw new AutomationStoreError(409, "approval_changed");
}
function invalid(): never {
  throw new AutomationStoreError(422, "invalid_approval");
}
function bindingKey(b: ScheduleBinding, target?: string) {
  const key = fingerprint(b.id, b.projectKey, b.version, b.historyVersion);
  // Для сценариев самого чата сохраняем ранее выданные запросы. Ключ одной
  // лишь области проекта никогда не подходит для автономного сценария.
  return target ? fingerprint(key, target) : key;
}

export function checkApproval(node: AutomationNode, state?: ServerState, sessionId?: string) {
  // Остальные параметры обрабатываются общей стратегией ошибок.
  const { onError: _policy, timeoutMs: _timeout, strict: _strict, ...options } = node.config;
  const config = StepApprovalConfig.parse(options);
  if (
    state &&
    sessionId &&
    config.telegram &&
    !automationChatRecipient(state, sessionId, config.recipient)
  )
    invalid();
  const names = new Set(config.fields.map((f) => f.name));
  if (sensitiveScheduleText(config.prompt)) invalid();
  for (const field of config.fields) {
    if ((!field.editable || field.type === "auto") && !Object.hasOwn(node.inputs, field.name))
      invalid();
  }
  for (const [name, input] of Object.entries(node.inputs)) {
    names.add(name);
    if (input.kind === "literal") {
      const spec = config.fields.find((f) => f.name === name);
      checkValue(input.value, spec?.type, spec?.editable ?? true);
    }
  }
  if (names.size > 16) invalid();
  for (const name of names)
    if (!StepApprovalFieldName.safeParse(name).success || sensitiveScheduleText(name)) invalid();
  return config;
}

function checkValue(value: unknown, type?: string, nullable = false) {
  if (nullable && value === null) return;
  if (
    (type && type !== "auto" && typeof value !== type) ||
    (typeof value !== "string" && typeof value !== "boolean" && typeof value !== "number") ||
    (typeof value === "number" &&
      (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) ||
    (typeof value === "string" &&
      ((!nullable && !value.trim()) || value.length > 2048 || sensitiveScheduleText(value)))
  )
    invalid();
}

function approvalFields(config: StepApprovalConfig, inputs: Fields) {
  const specs = new Map(config.fields.map((f) => [f.name, f]));
  for (const [name, value] of Object.entries(inputs)) {
    const spec = specs.get(name);
    if (!spec || spec.type === "auto")
      specs.set(name, {
        name,
        editable: spec?.editable ?? true,
        type:
          typeof value === "number" ? "number" : typeof value === "boolean" ? "boolean" : "string",
      });
  }
  return [...specs.values()].map((field) => {
    const value = Object.hasOwn(inputs, field.name) ? inputs[field.name] : null;
    checkValue(value, field.type, field.editable);
    return { ...field, value };
  });
}

function result(request: StepApproval, response: StepApprovalDecision) {
  if (response.decision === "reject") return { decision: "rejected" as const };
  const edits = response.edits ?? {};
  const values: Fields = {};
  for (const name of Object.keys(edits)) {
    if (!request.fields.some((f) => f.name === name && f.editable)) invalid();
  }
  for (const field of request.fields) {
    const value = Object.hasOwn(edits, field.name) ? edits[field.name] : field.value;
    checkValue(value, field.type);
    if (value == null) invalid();
    values[field.name] = value;
  }
  return { ...values, decision: "approved" as const };
}

/** Проба не заводит ожидание и не принимает никаких решений за пользователя. */
export function previewApproval(node: AutomationNode, inputs: Fields) {
  const config = checkApproval(node);
  const decision = config.preview;
  const values: Fields = {};
  if (decision === "approved")
    for (const f of approvalFields(config, inputs)) values[f.name] = f.value ?? null;
  return { ...values, decision };
}

function frame(data: AutomationValue | undefined, ref: Ref) {
  if (
    !data ||
    typeof data !== "object" ||
    !("kind" in data) ||
    data.kind !== reason ||
    !("request" in data) ||
    !("ownerId" in data) ||
    !("generation" in data) ||
    !("binding" in data)
  )
    changed();
  const request = StepApproval.parse(data.request);
  if (
    request.sessionId !== ref.sessionId ||
    request.automationId !== ref.automationId ||
    request.runId !== ref.runId ||
    request.stepId !== ref.stepId ||
    request.version !== ref.version
  )
    changed();
  return { data, request };
}

/**
 * Единственная запись запроса — continuation шага. Удаление запуска, отмена,
 * истечение аренды и очистка истории остаются в ведении AutomationRuns.
 */
export class StepApprovals {
  constructor(
    private state: ServerState,
    private db: Database,
    private runs: AutomationRuns,
    private runner: AutomationRunner,
    private allowed: (run: AutomationRunSpec) => boolean,
    private notify: (sessionId: string, automationId: string) => void,
    private now = Date.now,
  ) {
    db.run(
      "CREATE INDEX IF NOT EXISTS automation_approval_pending ON automation_waits(wakeAt,runId) WHERE reason='step_approval'",
    );
  }

  execute(lease: AutomationLease, node: AutomationNode, inputs: Fields) {
    const { run, step, generation } = lease;
    const { sessionId, automationId, runId, version } = run;
    const { stepId, nodeId } = step;
    const def = this.state.log.automations().get(sessionId, automationId);
    if (def?.ownerId !== "local" || !this.allowed(run)) changed();
    const data = step.continuation?.data;
    if (data && typeof data === "object" && "kind" in data && data.kind === reason) {
      const saved = frame(data, { ...run, stepId });
      if (
        saved.request.nodeId !== nodeId ||
        def.ownerId !== saved.data.ownerId ||
        typeof saved.data.generation !== "number" ||
        saved.data.generation >= generation
      )
        changed();
      if ("answer" in data) {
        const answer = StepApprovalDecision.parse(data.answer);
        if (answer.requestId !== saved.request.requestId) changed();
        return result(saved.request, answer);
      }
      if (this.now() < saved.request.expiresAt) changed();
      return { decision: "timeout" as const };
    }
    const config = checkApproval(node);
    const info = config.telegram
      ? automationChatRecipient(this.state, sessionId, config.recipient)
      : null;
    const binding = info && resolveBinding(this.state, this.state.channels.delivery, info);
    const request = StepApproval.parse({
      sessionId,
      automationId,
      runId,
      stepId,
      nodeId,
      version,
      requestId: crypto.randomUUID(),
      revision: def.revision,
      expiresAt: this.now() + config.seconds * 1000,
      prompt: config.prompt,
      fields: approvalFields(config, inputs),
    });
    if (
      !this.runner.commitStep(lease, {
        status: "waiting",
        reason,
        wakeAt: request.expiresAt,
        continuation: {
          data: {
            kind: reason,
            generation,
            request,
            ownerId: def.ownerId,
            ...(config.recipient && { recipient: config.recipient }),
            binding:
              binding?.historyVersion && info
                ? bindingKey(binding, sessionId === info.id ? undefined : info.id)
                : null,
          },
        },
      })
    )
      changed();
  }

  private scope(sessionId: string, automationId: string, telegram?: Telegram) {
    const { state } = this;
    const store = state.log.automations();
    const def = store.get(sessionId, automationId);
    if (
      def?.state !== "active" ||
      def.ownerId !== "local" ||
      state.runtimes.deleting.has(sessionId) ||
      automationInPlan(state, sessionId) ||
      this.runs.storageBlocked
    )
      return;
    const grant = store.grant(sessionId, automationId, def.currentVersion);
    if (!grant || grant.ownerId !== def.ownerId || grant.projectId !== def.projectId) return;
    let binding: string | undefined;
    if (telegram) {
      const { ctx, key } = telegram;
      const live = channelAccess(ctx);
      if (
        ctx.state !== state ||
        !live?.editable ||
        live.key !== key ||
        live.channel.noFiles ||
        live.channel.access !== "edit"
      )
        return;
      if (ctx.sessionId !== sessionId) {
        const scope = automationScopeInfo(state, sessionId);
        if (
          scope?.meta.kind !== "automation" ||
          scope.meta.scope !== "project" ||
          scope.workdir !== ctx.scope.project
        )
          return;
      }
      binding = bindingKey(live.channel, sessionId === ctx.sessionId ? undefined : ctx.sessionId);
    }
    return { def, grant, binding };
  }

  /** Проверяем и время создания чата. Повторное использование id не возвращает доступ. */
  private matchesChat(sessionId: string, data: object, telegram: Telegram) {
    const recipient = "recipient" in data ? data.recipient : undefined;
    return automationChatRecipient(this.state, sessionId, recipient)?.id === telegram.ctx.sessionId;
  }

  /** Только текущий чат и явно адресованные ему запросы автономной области. */
  telegramQueue(telegram: Telegram, limit: 1 | 50 = 50) {
    const { ctx } = telegram;
    const live = channelAccess(ctx);
    if (!live?.editable || !ctx.scope.project || live.key !== telegram.key) return [];
    const rows = this.db
      .query<
        { sessionId: string; automationId: string; title: string; count: number },
        [number, string, string, string, string, number]
      >(
        `SELECT sessionId,automationId,title,count(*) AS count FROM (
       SELECT r.sessionId,r.automationId,d.title FROM automation_waits w
       JOIN automation_runs r USING(runId) JOIN sessions s ON s.id=r.sessionId
       JOIN automation_steps t ON t.runId=w.runId AND t.stepId=w.stepId
       JOIN automation_definitions d ON d.automationId=r.automationId AND d.sessionId=r.sessionId
       JOIN automation_grants g ON g.grantId=r.grantId
       WHERE w.reason='step_approval' AND w.wakeAt>? AND r.status!='paused'
         AND d.state='active' AND d.currentVersion=r.version AND r.finishedAt IS NULL
         AND (r.sessionId=? OR (s.workdir=? AND json_extract(s.meta,'$.kind')='automation'))
         AND json_extract(t.continuation,'$.data.binding')=CASE WHEN r.sessionId=?2 THEN ?4 ELSE ?5 END
       ORDER BY w.wakeAt,w.rowid LIMIT ?6
       ) GROUP BY sessionId,automationId,title`,
      )
      .all(
        this.now(),
        ctx.sessionId,
        ctx.scope.project,
        bindingKey(live.channel),
        bindingKey(live.channel, ctx.sessionId),
        limit,
      );
    return rows
      .flatMap(({ sessionId, automationId, title, count }) => {
        const requests = this.list(sessionId, automationId, telegram, count);
        return requests.map((request) => ({ request, title }));
      })
      .sort((a, b) => a.request.expiresAt - b.request.expiresAt);
  }

  list(
    sessionId: string,
    automationId: string,
    telegram?: Telegram,
    limit = 50,
    requestId?: string,
  ): StepApproval[] {
    const scope = this.scope(sessionId, automationId, telegram);
    if (!scope) return [];
    const { def, grant, binding } = scope;
    const rows = this.db
      .query<
        { runId: string; stepId: string; generation: number; wakeAt: number; continuation: string },
        [string, string, number, string, number, number, string | null, string | null, number]
      >(`SELECT w.runId,w.stepId,w.generation,w.wakeAt,s.continuation
       FROM automation_waits w JOIN automation_runs r USING(runId)
       JOIN automation_steps s ON s.runId=w.runId AND s.stepId=w.stepId
       WHERE r.sessionId=? AND r.automationId=? AND r.version=? AND r.grantId=? AND r.grantRevision=?
         AND w.reason='step_approval' AND w.wakeAt>? AND r.finishedAt IS NULL AND r.status!='paused'
         AND s.status='waiting' AND s.generation=w.generation
         AND (?7 IS NULL OR json_extract(s.continuation,'$.data.binding')=?7)
         AND (?8 IS NULL OR json_extract(s.continuation,'$.data.request.requestId')=?8)
       ORDER BY w.wakeAt,w.rowid LIMIT ?9`)
      .all(
        sessionId,
        automationId,
        grant.version,
        grant.id,
        grant.revision,
        this.now(),
        binding ?? null,
        requestId ?? null,
        limit,
      );
    const run = rows[0] && this.runs.run(rows[0].runId);
    if (!run || !this.allowed(run)) return [];
    return rows.flatMap((row) => {
      const { data, request } = frame(JSON.parse(row.continuation).data, {
        ...row,
        sessionId,
        automationId,
        version: grant.version,
      });
      if (
        data.ownerId !== def.ownerId ||
        data.generation !== row.generation ||
        request.expiresAt !== row.wakeAt
      )
        changed();
      if (telegram && !this.matchesChat(sessionId, data, telegram)) return [];
      return [{ ...request, revision: def.revision }];
    });
  }

  decide(
    sessionId: string,
    automationId: string,
    input: StepApprovalDecision,
    telegram?: Telegram,
  ) {
    const answer = StepApprovalDecision.parse(input);
    const { runId, stepId, version, revision, requestId } = answer;
    this.runs.write((tx) => {
      const scope = this.scope(sessionId, automationId, telegram);
      const run = this.runs.run(runId);
      const wait = this.runs.wait(runId, stepId);
      const step = this.runs.step(runId, stepId);
      if (
        !scope ||
        scope.def.revision !== revision ||
        scope.def.currentVersion !== version ||
        !run ||
        run.sessionId !== sessionId ||
        run.automationId !== automationId ||
        run.version !== version ||
        run.finishedAt !== null ||
        run.status === "paused" ||
        !this.allowed(run) ||
        !wait ||
        wait.reason !== reason ||
        !wait.wakeAt ||
        step?.status !== "waiting" ||
        wait.generation !== step.generation
      )
        changed();
      const { data, request } = frame(step.continuation?.data, { ...run, stepId });
      if (
        data.ownerId !== scope.def.ownerId ||
        data.generation !== wait.generation ||
        (telegram &&
          (data.binding !== scope.binding || !this.matchesChat(sessionId, data, telegram))) ||
        request.requestId !== requestId ||
        request.nodeId !== step.nodeId ||
        request.expiresAt !== wait.wakeAt ||
        "answer" in data
      )
        changed();
      const now = this.now();
      if (now >= wait.wakeAt) changed();
      result(request, answer);
      const saved =
        answer.decision === "approve" ? { ...answer, edits: answer.edits ?? {} } : answer;
      tx.checkpoint(step, { data: { ...data, answer: saved } });
      // runner.wake предназначен для уже наступившего срока. Этот переход
      // выполняется под той же блокировкой после проверки поколения и прав.
      tx.wake(wait, now);
    });
    this.notify(sessionId, automationId);
    return { ok: true, requestId };
  }
}
