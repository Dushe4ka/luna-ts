import { createHash } from "node:crypto";
import {
  type AutomationCatalog,
  type AutomationDefinition,
  AutomationStoreError,
  automationCatalog,
  compileAutomation,
  parseAccess,
  type SessionInfo,
  stabilizeGraph,
} from "@luna/core";
import type {
  AutomationActionRequest,
  AutomationDraft,
  AutomationPermission,
  AutomationPublish,
  AutomationReview,
  AutomationSave,
  AutomationSummary,
  AutomationValidation,
  AutomationVersion,
} from "@luna/protocol";
import type { ServerState } from "../app.ts";
import type { Decision, Ticket } from "./continuations.ts";
import { AutomationEvents } from "./events.ts";
import { AutomationExecution, type ValidationMode } from "./execution.ts";
import { expand, pinBlocks } from "./expand.ts";
import { notification } from "./notifications.ts";
import { automationScopeInfo } from "./scope.ts";
import { publishTelegramSubscription } from "./telegram-subscriptions.ts";

/** Выдаём клиенту только ссылку на чат и отпечаток подтверждаемых привязок. */
function telegramReview(permissions: AutomationPermission[]) {
  const bindings = new Map<string, string>();
  for (const p of permissions) {
    if (p.kind !== "notify" || p.target !== "telegram") continue;
    if (
      !p.bindingRevision ||
      (bindings.has(p.recipient.ref) && bindings.get(p.recipient.ref) !== p.bindingRevision)
    )
      throw new AutomationStoreError(409, "invalid_telegram");
    bindings.set(p.recipient.ref, p.bindingRevision);
  }
  if (!bindings.size) return;
  const revision = createHash("sha256")
    .update(JSON.stringify([...bindings]))
    .digest("hex");
  return { revision, recipients: [...bindings.keys()] };
}

export function automationSession(state: ServerState, id: string) {
  return automationScopeInfo(state, id);
}
function context(info: SessionInfo) {
  return {
    sessionId: info.id,
    ownerId: "local",
    projectId: createHash("sha256").update(info.workdir).digest("hex"),
  };
}
function visible({
  automationId,
  sessionId,
  title,
  state,
  currentVersion,
  revision,
  draftId,
  createdAt,
  updatedAt,
}: AutomationSummary): AutomationSummary {
  return {
    automationId,
    sessionId,
    title,
    state,
    currentVersion,
    revision,
    draftId,
    createdAt,
    updatedAt,
  };
}

import { Intake } from "./intake.ts";
export class AutomationService {
  readonly intake = new Intake(this);
  private runtime?: { events: AutomationEvents; execution: AutomationExecution };
  private cachedCatalog?: AutomationCatalog;
  constructor(readonly state: ServerState) {}
  get catalog() {
    this.cachedCatalog ??= automationCatalog([
      {
        type: "model",
        version: 1,
        title: "Запрос к модели",
        category: "Luna и ИИ",
        ports: ["out"],
        requires: ["model"],
      },
    ]);
    return this.cachedCatalog;
  }
  private get store() {
    return this.state.log.automations();
  }
  // Empty profiles need no workers. Existing versions must resume even with all clients closed.
  start() {
    if (this.state.log.hasPublishedAutomations()) {
      this.execution.start();
      this.intake.restore();
    }
  }
  async stop() {
    this.intake.stop();
    await this.runtime?.execution.stop();
  }
  private initialize() {
    if (this.runtime) return this.runtime;
    const { state } = this;
    const { runtime, committed } = state.log.initializeAutomation((db) => {
      const events = new AutomationEvents(db);
      const execution = new AutomationExecution(
        state,
        db,
        events,
        (id) => automationSession(state, id),
        this.catalog,
      );
      return { events, execution };
    });
    if (committed) this.runtime = runtime;
    return runtime;
  }
  get events() {
    return this.initialize().events;
  }
  get execution() {
    return this.initialize().execution;
  }
  require(id: string) {
    const info = automationSession(this.state, id);
    if (!info) throw new AutomationStoreError(404, "session_unavailable");
    return info;
  }
  cards() {
    return [...this.catalog.values()]
      .filter((d) => d.type !== "model")
      .map(
        ({ type, version, title, category, trigger, ports, requires }: AutomationDefinition) => ({
          type,
          version,
          title,
          category,
          trigger: !!trigger,
          ports: [...ports],
          requires: [...requires],
          ...(!this.execution.supported(type)
            ? { unavailable: "Требуется исполнитель блока" }
            : {}),
        }),
      );
  }
  list(id: string, search = "", offset = 0) {
    this.require(id);
    return {
      items: this.store.list(id, { search, offset }).map(visible),
      seq: this.events.seq(id),
    };
  }
  get(id: string, a: string) {
    const info = this.require(id),
      def = this.store.get(id, a);
    if (!def || def.projectId !== context(info).projectId || def.ownerId !== "local")
      throw new AutomationStoreError(404, "not_found");
    return {
      definition: visible(def),
      draft: def.draftId ? this.store.getDraft(id, def.draftId) : null,
      published: def.currentVersion
        ? (this.store.version(id, a, def.currentVersion)?.content ?? null)
        : null,
    };
  }
  versions(id: string, a: string) {
    this.get(id, a);
    return this.store.versions(id, a);
  }
  save(id: string, cmd: AutomationSave, draftId?: string) {
    const ctx = context(this.require(id));
    if (draftId && !cmd.automationId) throw new AutomationStoreError(422, "missing_automation");
    const { automationId, ...data } = cmd;
    const events = this.events;
    return this.state.log.transaction(() => {
      const draft = this.store.draft({
        ...data,
        content: pinBlocks({ ...data.content, graph: stabilizeGraph(data.content.graph) }),
        ...ctx,
        ...(automationId ? { automationId } : {}),
        ...(draftId ? { draftId } : {}),
      });
      events.append(id, draft.automationId, "draft");
      return draft;
    });
  }
  private candidate(id: string, draftId: string, cmd: AutomationReview): AutomationDraft {
    const d = this.get(id, cmd.automationId).draft;
    if (
      !d ||
      d.draftId !== draftId ||
      d.revision !== cmd.expectedDraftRevision ||
      d.definitionRevision !== cmd.expectedRevision ||
      d.baseVersion !== cmd.baseVersion
    )
      throw new AutomationStoreError(409, "changed");
    return d;
  }
  validation(
    version: AutomationVersion,
    info?: SessionInfo,
    mode: ValidationMode = "proposal",
  ): AutomationValidation {
    if (info) {
      try {
        version = expand(this.state, info.id, version);
      } catch {
        return {
          valid: false,
          issues: [{ code: "unavailable_block" }],
          steps: [],
          requirements: [],
        };
      }
    }
    const compiled = compileAutomation(version.graph, this.execution.catalogFor(version, info?.id));
    if (Array.isArray(compiled))
      return { valid: false, issues: compiled, steps: [], requirements: [] };
    const issues = this.execution.check(version, info, compiled, mode);
    const external: AutomationPermission[] = [];
    if (info && mode === "stored" && !issues.length) {
      for (const node of version.graph.nodes) {
        if (node.type !== "notify" || node.config.target !== "telegram") continue;
        const target = notification(this.state, info.id, node);
        if (!target?.binding) issues.push({ nodeId: node.nodeId, code: "invalid_telegram" });
        else external.push(target.permission);
      }
    }
    return {
      ...(external.length && !issues.length ? { telegram: telegramReview(external) } : {}),
      valid: !issues.length,
      issues,
      steps: compiled.order,
      requirements: compiled.requirements,
    };
  }
  validate(id: string, draftId: string, cmd: AutomationReview) {
    const draft = this.candidate(id, draftId, cmd);
    return this.validation(draft.content, this.require(id), "stored");
  }
  publicationPermissions(plan: AutomationVersion, info: SessionInfo, cmd: AutomationPublish) {
    const permissions = this.execution.permissions(plan, info);
    if (telegramReview(permissions)?.revision !== cmd.telegramRevision)
      throw new AutomationStoreError(409, "invalid_telegram");
    return permissions;
  }
  publish(id: string, draftId: string, cmd: AutomationPublish) {
    const info = this.require(id),
      ctx = context(info);
    this.initialize();
    const { automationId, requestId, expectedRevision, baseVersion, expectedDraftRevision } = cmd;
    const input = {
      ...ctx,
      automationId,
      draftId,
      requestId,
      expectedRevision,
      baseVersion,
      expectedDraftRevision,
      ticketId: createHash("sha256")
        .update(JSON.stringify([id, draftId, expectedDraftRevision, requestId]))
        .digest("hex"),
      ticketExpiresAt: Date.now() + 120_000,
    };
    const result = this.state.log.transaction(() => {
      const previous = this.store.published(input);
      if (previous) return previous;
      const d = this.candidate(id, draftId, cmd);
      if (!cmd.confirmed) throw new AutomationStoreError(422, "invalid_graph");
      publishTelegramSubscription(this.state, id, automationId, baseVersion + 1, d.content);
      if (!this.validation(d.content, info, "stored").valid)
        throw new AutomationStoreError(422, "invalid_graph");
      if (baseVersion && this.execution.pending(automationId, baseVersion))
        throw new AutomationStoreError(409, "batch_pending");
      const plan = expand(this.state, id, d.content);
      const mode = parseAccess(info.meta.access);
      const permissions = this.publicationPermissions(plan, info, cmd);
      const ref = this.store.publish(input, {
        ...ctx,
        id: crypto.randomUUID(),
        automationId,
        version: baseVersion + 1,
        revision: expectedRevision + 1,
        mode: mode === "full" || mode === "auto" ? mode : "ask",
        permissions,
      });
      this.execution.schedule(id, automationId, ref.version, plan);
      this.events.append(id, automationId, "published");
      return ref;
    });
    this.execution.arm();
    return result;
  }
  async resolveAIApproval(
    id: string,
    runId: string,
    stepId: string,
    ticket: Ticket,
    decision: Decision,
  ) {
    this.require(id);
    return this.execution.resolveAIApproval(id, runId, stepId, ticket, decision);
  }
  action(id: string, a: string, cmd: AutomationActionRequest) {
    const ctx = context(this.require(id));
    const { definition, published } = this.get(id, a);
    const input = {
      ...ctx,
      requestId: cmd.requestId,
      expectedRevision: cmd.expectedRevision,
      automationId: a,
    };
    if (!published || definition.state === "archived")
      throw new AutomationStoreError(409, "not_active");
    if (cmd.action === "run") {
      if (cmd.expectedRevision !== definition.revision)
        throw new AutomationStoreError(409, "changed");
      return this.execution.manual(id, a, definition.currentVersion, published, cmd);
    }
    if (cmd.action === "rollback") {
      if (!cmd.fromVersion) throw new AutomationStoreError(422, "version_required");
      const draft = this.store.draft({
        ...input,
        baseVersion: definition.currentVersion,
        expectedDraftRevision: 0,
        fromVersion: cmd.fromVersion,
      });
      this.events.append(id, a, "draft");
      return draft;
    }
    const next =
      cmd.action === "pause" ? "paused" : cmd.action === "resume" ? "active" : "archived";
    const result = this.state.log.transaction(() => {
      const def = this.store.setState({ ...input, state: next });
      if (this.store.get(id, a)?.revision === def.revision)
        this.execution.stateChanged(a, published, next);
      this.events.append(id, a, "state");
      return visible(def);
    });
    this.execution.arm();
    return result;
  }
}
