import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { AutomationStoreError, AutomationWaits, parseAccess } from "@luna/core";
import {
  AutomationId,
  AutomationNode,
  AutomationPublish,
  AutomationTrigger,
  AutomationVersion,
  EventRule,
  nextSchedule,
  resolveReminder,
  type ScheduledTask,
} from "@luna/protocol";
import { AutomationCutover } from "../../../../../packages/core/src/store/automation-cutover.ts";
import { sourceFingerprint } from "../../../../../packages/core/src/store/automation-inbox.ts";
import { observe } from "../events/observe.ts";
import { sourceUrl } from "../events/web-http.ts";
import type { AutomationService } from "./service.ts";
import { automationInbox, automationSource, decodeLegacyRemainder } from "./sources.ts";

export const LegacyReverse = AutomationPublish.omit({
  baseVersion: true,
  expectedDraftRevision: true,
});
export type LegacyReverse = ReturnType<typeof LegacyReverse.parse>;

export const LegacyGrant = AutomationPublish.extend({
  draftId: AutomationId,
  cancel: AutomationId.optional(),
  baseline: AutomationId.optional(),
});
export type LegacyGrant = ReturnType<typeof LegacyGrant.parse>;

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Только представление. Идентификаторы адресата остаются в серверном снимке D9.3. */
export function projectLegacy(input: ScheduledTask): AutomationVersion {
  const task = resolveReminder(input);
  const { rule, delivery = "local" } = task;
  const nodes: AutomationNode[] = [];
  function add(
    nodeId: string,
    type: string,
    config: Record<string, unknown>,
    inputs: AutomationNode["inputs"] = {},
  ) {
    nodes.push(AutomationNode.parse({ nodeId, type, config, version: 1, inputs }));
  }
  if (rule.type === "event") {
    const { type, ...source } = rule.source;
    add("source", type, { ...source, intervalSeconds: rule.intervalSeconds });
    const file = rule.source;
    let textNode = "source";
    if (
      rule.condition.type !== "always" &&
      file.type === "file" &&
      file.event !== "deleted" &&
      !file.recursive &&
      !/[?*[]/.test(file.pattern)
    ) {
      const path =
        file.folder === "." ? file.pattern : `${file.folder.replaceAll("\\", "/")}/${file.pattern}`;
      add("document", "read", { path });
      textNode = "document";
    }
    const text = { kind: "field" as const, nodeId: textNode, field: "text", default: "" };
    if (rule.condition.type === "semantic") {
      const label = type === "signal" ? "name" : type === "web" ? "title" : "path";
      add(
        "semantic",
        "semantic",
        { prompt: rule.condition.text },
        {
          label: { kind: "field", nodeId: "source", field: label },
          text,
        },
      );
      add(
        "condition",
        "filter",
        {},
        { condition: { kind: "field", nodeId: "semantic", field: "value" } },
      );
    } else if (rule.condition.type !== "always") {
      add("condition", "filter", { condition: { event: rule } }, { text });
    }
    // Ошибка чтения или модели не должна привести к доставке пустой группы.
    add("batch", "collect", {
      window: { kind: "batch" },
      ...(rule.condition.type !== "always" ? { strict: true } : {}),
    });
  } else if (task.draftDelayMs) {
    add("source", "delay", { seconds: task.draftDelayMs / 1000, rule });
  } else add("source", "schedule", { rule });
  add("action", task.kind === "reminder" ? "template" : "agent", {
    text: task.text,
    profile: task.profile,
    access: task.access,
  });
  add("delivery", delivery === "journal" ? "log" : "notify", {
    legacyTaskId: task.id,
    legacyRevision: task.revision,
    legacyState: task.state,
    legacyNextAt: task.nextAt,
    notify: task.notify,
    target: delivery === "local" ? "chat" : delivery,
    text: task.text,
    ...(task.binding
      ? { recipient: { kind: "recipient", ref: `legacy_${digest(task.binding)}` } }
      : {}),
  });
  const edges = nodes.slice(1).map((n, i) => ({
    from: { nodeId: nodes[i]?.nodeId, port: "out" },
    to: { nodeId: n.nodeId, port: "in" },
  }));
  return AutomationVersion.parse({
    schemaVersion: 1,
    graph: { nodes, edges },
    settings: { zone: task.zone, miss: task.miss },
    permissions: [],
    dependencies: [],
  });
}

function conflict(code = "changed"): never {
  throw new AutomationStoreError(409, code);
}

function compatibleScope(task: ScheduledTask, cursor: string, root: string) {
  if (task.rule.type !== "event") return false;
  const { source } = task.rule;
  if (source.type === "signal") return cursor === "";
  const expected =
    source.type === "file"
      ? createHash("sha256")
          .update(
            JSON.stringify([
              root,
              source.folder.replaceAll("\\", "/"),
              source.pattern.normalize("NFC"),
              source.recursive,
              source.event,
            ]),
          )
          .digest("base64url")
      : createHash("sha256")
          .update(`${source.mode}:${sourceUrl(source.url).href}`)
          .digest("hex")
          .slice(0, 24);
  return JSON.parse(cursor).scope === expected;
}

function watchedSource(content: AutomationVersion) {
  return content.graph.nodes.find((n) => ["file", "table", "web", "rss"].includes(n.type));
}

export class LegacyAutomation {
  private readonly cutover;
  constructor(
    private service: AutomationService,
    private sessionId: string,
  ) {
    this.cutover = service.state.log.automationStore((db) => new AutomationCutover(db));
  }
  history(automationId: string) {
    this.service.get(this.sessionId, automationId);
    return this.cutover.history(this.sessionId, automationId);
  }

  private owned(id: string) {
    this.service.require(this.sessionId);
    const task = this.service.state.log.planner().get(id);
    if (!task || task.sessionId !== this.sessionId)
      throw new AutomationStoreError(404, "not_found");
    return task;
  }

  blockers(id: string, offset = 0) {
    return this.service.state.log.transaction(() => {
      const task = this.owned(id);
      const deliveries = this.cutover.deliveries(id, offset);
      try {
        const remainder = this.read(id).remainder;
        return { revision: task.revision, deliveries, remainder, blocked: remainder.blocked };
      } catch (e) {
        return {
          revision: task.revision,
          deliveries,
          blocked: true,
          code: e instanceof AutomationStoreError ? e.code : "legacy_cursor",
        };
      }
    });
  }

  resolve(
    id: string,
    revision: number,
    runId: string,
    attempt: number,
    decision: "verified" | "abandon",
  ) {
    const { log } = this.service.state;
    log.transaction(() => {
      if (
        this.owned(id).revision !== revision ||
        !log.planner().resolveUnknown(this.sessionId, runId, attempt, decision, id)
      )
        conflict();
    });
    this.service.state.status.publish({ event: "planner_changed" });
  }

  private read(id: string) {
    const { log, runtimes } = this.service.state;
    const store = log.planner(),
      task = this.owned(id);
    if (
      task.running ||
      task.state === "draft" ||
      task.state === "done" ||
      runtimes.peek(this.sessionId)?.session.pendingApprovals().length
    )
      conflict("legacy_busy");
    this.cutover.assertIdle(id);
    const saved = store.eventRecord(id);
    if (saved?.pending != null) conflict("legacy_pending");
    if (saved && task.rule.type !== "event") conflict("legacy_cursor");
    const remainder = decodeLegacyRemainder(
      task.rule.type === "event" ? task.rule.source.type : "signal",
      saved?.cursor,
      saved?.pending,
    );
    return { task, remainder, cursor: saved?.cursor ?? null };
  }

  inspect(id: string) {
    return this.service.state.log.transaction(() => this.read(id).remainder);
  }

  /** Для уже принятого разового срока нельзя повторно требовать nextSchedule(..., Date.now()).
   * Сверку черновика, графа и разрешений выполняет тот же сервис, меняется постановка срока. */
  private publishOnce(
    cmd: AutomationPublish,
    draftId: string,
    content: AutomationVersion,
    nodeId: string,
    at: number,
  ) {
    const { service, sessionId } = this;
    const { automationId, requestId, expectedDraftRevision, expectedRevision } = cmd;
    const log = service.state.log,
      store = log.automations();
    const info = service.require(sessionId);
    const definition = store.get(sessionId, automationId);
    if (!definition || !cmd.confirmed || !service.validate(sessionId, draftId, cmd).valid)
      throw new AutomationStoreError(422, "invalid_graph");
    const { ownerId, projectId } = definition;
    const ctx = { sessionId, ownerId, projectId, automationId };
    const mode = parseAccess(info.meta.access);
    const ref = store.publish(
      {
        ...ctx,
        draftId,
        requestId,
        expectedRevision,
        expectedDraftRevision,
        baseVersion: 0,
        ticketId: digest([sessionId, draftId, expectedDraftRevision, requestId]),
        ticketExpiresAt: Date.now() + 120_000,
      },
      {
        ...ctx,
        id: crypto.randomUUID(),
        version: 1,
        revision: expectedRevision + 1,
        mode: mode === "full" || mode === "auto" ? mode : "ask",
        permissions: service.publicationPermissions(content, info, cmd),
      },
    );
    const key = JSON.stringify([sessionId, automationId, ref.version, nodeId]);
    log
      .automationStore((db) => new AutomationWaits(db))
      .enqueue(
        { kind: "schedule", id: key, at },
        {
          rule: null,
          zone: content.settings.zone ?? "UTC",
          miss: content.settings.miss ?? "once",
          queueLimit: 1,
        },
      );
    service.events.append(sessionId, automationId, "published");
    return ref;
  }

  /** Чтение вне транзакции, только по проверенной версии черновика. Клиент получает один отпечаток. */
  private async sample(id: string, revision: number, grant: LegacyGrant) {
    const { service, sessionId } = this,
      { state } = service;
    const { task } = this.read(id);
    const info = service.require(sessionId);
    const draft = service.get(sessionId, grant.automationId).draft;
    if (
      task.revision !== revision ||
      !draft ||
      !service.validate(sessionId, grant.draftId, grant).valid ||
      !draft.content.graph.nodes.some(
        (n) => n.config.legacyTaskId === id && n.config.legacyRevision === revision,
      )
    )
      conflict();
    const node = watchedSource(draft.content);
    if (!node || state.reviewing.has(info.workdir)) conflict("legacy_source");
    const { type, config: c } = node;
    if (type !== "file" && type !== "table" && type !== "web" && type !== "rss")
      conflict("legacy_source");
    const file = type === "file" || type === "table";
    const source = file
      ? {
          type: "file",
          folder: c.folder ?? ".",
          pattern: c.pattern ?? (type === "table" ? "*.csv" : "*"),
          event: c.event ?? "written",
          recursive: c.recursive ?? false,
        }
      : { type: "web", url: c.url, mode: type === "rss" ? "posts" : (c.mode ?? "change") };
    const rule = EventRule.parse({
      type: "event",
      source,
      condition: { type: "always" },
      intervalSeconds: c.intervalSeconds ?? (file ? 10 : 60),
    });
    const runtime = await state.runtimes.get(sessionId, info.workdir);
    const result = await observe(
      state,
      info,
      runtime,
      rule,
      undefined,
      false,
      AbortSignal.timeout(20_000),
      Date.now(),
      undefined,
      type,
    );
    if (result.items.length || state.reviewing.has(info.workdir))
      conflict("legacy_baseline_changed");
    return {
      cursor: result.cursor,
      fingerprint: digest([
        sessionId,
        id,
        revision,
        draft.draftId,
        draft.revision,
        node.nodeId,
        result.cursor,
      ]),
    };
  }

  async baseline(id: string, revision: number, grant: LegacyGrant) {
    return (await this.sample(id, revision, LegacyGrant.parse(grant))).fingerprint;
  }

  async confirm(id: string, revision: number, input: LegacyGrant) {
    const grant = LegacyGrant.parse(input);
    if (!grant.baseline || !this.service.state.log.planner().get(id))
      return this.convert(id, revision, grant);
    const sample = await this.sample(id, revision, grant);
    return this.commit(id, revision, grant, sample);
  }

  convert(id: string, revision: number, grant: LegacyGrant) {
    return this.commit(id, revision, grant);
  }

  reverse(id: string, input: LegacyReverse) {
    const cmd = LegacyReverse.parse(input);
    const { automationId, expectedRevision, requestId } = cmd;
    const { service, sessionId } = this;
    const { log, runtimes } = service.state;
    const fingerprint = digest([id, cmd]);
    let changed = false;
    const result = log.transaction(() => {
      const { definition, draft, published } = service.get(sessionId, automationId);
      const receipt = this.cutover.reversed(sessionId, requestId, fingerprint);
      if (receipt) return receipt;
      if (
        definition.state !== "paused" ||
        definition.revision !== expectedRevision ||
        draft ||
        !published ||
        runtimes.peek(sessionId)?.session.pendingApprovals().length
      )
        conflict();
      const snapshot = this.cutover.history(sessionId, automationId);
      if (!snapshot || snapshot.task.id !== id || snapshot.task.sessionId !== sessionId) conflict();
      const { task } = snapshot;
      if (
        task.kind !== "reminder" ||
        task.rule.type === "event" ||
        task.origin === "telegram" ||
        task.binding ||
        task.deliveryIssue ||
        (task.delivery ?? "local") !== "local" ||
        task.draftDelayMs ||
        snapshot.cursor !== null ||
        snapshot.semanticSeen.length ||
        snapshot.cancelled ||
        snapshot.cancellation ||
        definition.title !== task.title ||
        !isDeepStrictEqual(published, projectLegacy(task))
      )
        conflict("legacy_unrepresentable");
      automationInbox(log);
      const { at, plan } = this.cutover.reverseSchedule(
        task,
        automationId,
        definition.currentVersion,
      );
      if (
        nextSchedule(task.rule, task.zone, Date.now()) !== at ||
        plan.zone !== task.zone ||
        plan.miss !== task.miss ||
        !isDeepStrictEqual(plan.rule, task.rule.type === "once" ? null : task.rule)
      )
        conflict("legacy_schedule");
      service.action(sessionId, automationId, {
        action: "archive",
        expectedRevision,
        requestId: crypto.randomUUID(),
      });
      const ref = this.cutover.reverse(snapshot, automationId, requestId, fingerprint, at);
      log.planner().create({ ...task, state: "paused", nextAt: at, revision: ref.revision });
      changed = true;
      return ref;
    });
    if (changed) service.state.status.publish({ event: "planner_changed" });
    return result;
  }

  private commit(
    id: string,
    revision: number,
    grant: LegacyGrant,
    sample?: { cursor: string; fingerprint: string },
  ): ReturnType<AutomationService["publish"]> {
    const { service, sessionId } = this,
      { log } = service.state;
    const { cancel, baseline, draftId, ...cmd } = LegacyGrant.parse(grant);
    const { automationId, requestId } = cmd;
    const fingerprint = digest([id, revision, draftId, cmd, cancel, baseline]);
    let changed = false;
    const result = log.transaction(() => {
      const { definition, draft } = service.get(sessionId, automationId);
      const previous = this.cutover.previous(sessionId, requestId, fingerprint);
      if (previous) return previous;
      const { task, cursor, remainder } = this.read(id);
      if (
        task.revision !== revision ||
        !draft ||
        draft.draftId !== draftId ||
        definition.currentVersion !== 0 ||
        cmd.baseVersion !== 0
      )
        conflict();
      const content = draft.content,
        original = projectLegacy(task);
      const nodes = content.graph.nodes,
        marker = nodes.find((n) => n.config.legacyTaskId === id);
      if (!marker || marker.config.legacyRevision !== revision) conflict("legacy_unbound");
      if (
        nodes.length <= original.graph.nodes.length &&
        nodes.every((n) =>
          original.graph.nodes.some((o) => o.type === n.type && o.nodeId === n.nodeId),
        ) &&
        isDeepStrictEqual(content.graph.edges, original.graph.edges)
      )
        conflict("legacy_simple");
      const sources = nodes.filter(
        (n) => AutomationTrigger.safeParse({ nodeId: n.nodeId, type: n.type }).success,
      );
      const source = sources[0],
        old = original.graph.nodes[0];
      if (!source || !old || sources.length !== 1) conflict("legacy_source");
      const same =
        source.type === old.type &&
        (source.type === "schedule"
          ? content.settings.zone === task.zone &&
            isDeepStrictEqual(source.config.rule, old.config.rule)
          : source.type === "signal"
            ? source.config.name === old.config.name
            : sourceFingerprint(source) === sourceFingerprint(old));
      // Наблюдатель передаёт ссылку без текста. Для маски или подкаталогов
      // нельзя подменять проверку содержимого поиском только по имени.
      if (
        same &&
        task.rule.type === "event" &&
        task.rule.source.type === "file" &&
        task.rule.source.event !== "deleted" &&
        task.rule.condition.type !== "always"
      ) {
        const filterId = task.rule.condition.type === "semantic" ? "semantic" : "condition";
        const text = nodes.find((n) => n.nodeId === filterId)?.inputs.text;
        if (text?.kind === "field" && text.nodeId === source.nodeId && text.field === "text")
          conflict("legacy_file_content");
      }
      if (
        (cancel !== undefined &&
          (same || !remainder.blocked || cancel !== remainder.fingerprint)) ||
        (remainder.blocked && !cancel)
      )
        conflict("legacy_remainder");
      if (
        same &&
        cursor !== null &&
        !compatibleScope(task, cursor, service.require(sessionId).workdir)
      )
        conflict("legacy_cursor");
      if (!same && watchedSource(content)) {
        if (!sample || !baseline) conflict("legacy_baseline_required");
        if (sample.fingerprint !== baseline) conflict("legacy_baseline_changed");
      } else if (baseline) conflict("legacy_source");
      const snapshot = {
        task,
        cursor,
        semanticSeen: log.planner().semanticSeen(id),
        cancelled: remainder.items.length,
        cancellation: cancel ?? null,
      };
      changed = true;
      return this.cutover.switch(snapshot, automationId, requestId, fingerprint, () => {
        const inheritedOnce = same && task.rule.type === "once" ? task.nextAt : null;
        const ref =
          inheritedOnce !== null
            ? this.publishOnce(cmd, draftId, content, source.nodeId, inheritedOnce)
            : service.publish(sessionId, draftId, cmd);
        if (inheritedOnce === null && same && source.type !== "signal" && task.nextAt !== null) {
          const key = JSON.stringify([sessionId, automationId, ref.version, source.nodeId]);
          log
            .automationStore((db) => new AutomationWaits(db))
            .advance(key, task.nextAt, null, null);
        }
        if (sample) {
          const target = automationSource(log, sessionId, automationId, source.nodeId);
          automationInbox(log).checkpoint(target, 0, sample.cursor);
        }
        if (same && task.rule.type === "event") {
          const ref = automationSource(log, sessionId, automationId, source.nodeId);
          const inbox = automationInbox(log);
          if (source.type === "signal") inbox.copySignalReceipts(ref, id);
          if (cursor !== null) inbox.checkpoint(ref, 0, cursor);
        }
        if (task.state === "paused") {
          const paused = service.action(sessionId, automationId, {
            action: "pause",
            requestId: crypto.randomUUID(),
            expectedRevision: ref.revision,
          });
          if (!("revision" in paused)) conflict();
          return { ...ref, revision: paused.revision };
        }
        return ref;
      });
    });
    if (changed) service.state.status.publish({ event: "planner_changed" });
    service.execution.arm();
    return result;
  }
}
