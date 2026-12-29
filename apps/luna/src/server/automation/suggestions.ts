import {
  AutomationConfig,
  type AutomationDraft,
  AutomationId,
  AutomationReview,
  AutomationSave,
  type AutomationSummary,
} from "@luna/protocol";
import { sensitiveScheduleText } from "../../extensions/schedule-event.ts";
import type { ServerState } from "../app.ts";
import { type ChannelPlannerContext, channelGrant } from "../planner-delivery.ts";

export type AccessContext = {
  state: ServerState;
  sessionId: string;
  allowed: () => boolean;
  channel?: ChannelPlannerContext;
  grantKey?: string;
};
export function channelAccess(channel: ChannelPlannerContext) {
  const { state, sessionId } = channel;
  if (!state.environment.telegram || !state.automations || !channel.allowed()) return null;
  const info = state.log.info(sessionId);
  if (!info || state.runtimes.deleting.has(sessionId)) return null;
  return channelGrant(channel, state.channels.delivery, info);
}
export function service(ctx: AccessContext, write = false) {
  const { state, sessionId, channel } = ctx;
  const api = state.automations;
  if (
    !api ||
    !ctx.allowed() ||
    state.runtimes.deleting.has(sessionId) ||
    (write && state.runtimes.peek(sessionId)?.state.plan)
  )
    throw Error("access_changed");
  if (channel) {
    const grant = channelAccess(channel);
    if (
      channel.state !== state ||
      channel.sessionId !== sessionId ||
      !grant ||
      grant.key !== ctx.grantKey ||
      (write && !grant.editable)
    )
      throw Error("access_changed");
  }
  api.require(sessionId);
  return api;
}
export function findAll(ctx: AccessContext, query = "") {
  const api = service(ctx),
    items: AutomationSummary[] = [];
  for (let offset = 0; ; ) {
    const page = api.list(ctx.sessionId, "", offset).items;
    if (!page.length) return items;
    for (const item of page)
      if (item.state !== "archived" && item.title.toLowerCase().includes(query.toLowerCase())) {
        const { definition } = api.get(ctx.sessionId, item.automationId);
        items.push(definition);
      }
    offset += page.length;
  }
}
export function reviewOf(d: AutomationDraft): AutomationReview {
  return {
    automationId: d.automationId,
    baseVersion: d.baseVersion,
    expectedRevision: d.definitionRevision,
    expectedDraftRevision: d.revision,
  };
}
export const Intent = AutomationSave.pick({ title: true, content: true }).or(
  AutomationReview.omit({ baseVersion: true }).extend({
    nodeId: AutomationId,
    patch: AutomationConfig,
  }),
);
export type Intent = ReturnType<typeof Intent.parse>;
export type DraftReview =
  | { ask: true; choices: AutomationSummary[]; active: false }
  | { ask: false; draft: AutomationDraft; active: false; approved: false };
/** Просмотр и запись используют одну и ту же исходную ревизию и правку. */
export function prepareEdit(intent: Extract<Intent, { automationId: string }>, ctx: AccessContext) {
  const selected = service(ctx, true).get(ctx.sessionId, intent.automationId);
  const { draft, published, definition } = selected;
  const before = draft?.content ?? published;
  if (
    !before ||
    definition.state === "archived" ||
    definition.revision !== intent.expectedRevision ||
    (draft?.revision ?? 0) !== intent.expectedDraftRevision
  )
    throw Error("changed");
  const content = structuredClone(before);
  const node = content.graph.nodes.find((n) => n.nodeId === intent.nodeId);
  if (!node) throw Error("changed");
  node.config = { ...node.config, ...intent.patch };
  return {
    selected,
    before,
    draftId: draft?.draftId,
    command: {
      title: draft?.title ?? definition.title,
      content,
      automationId: intent.automationId,
      baseVersion: definition.currentVersion,
      expectedRevision: intent.expectedRevision,
      expectedDraftRevision: intent.expectedDraftRevision,
    },
  };
}
export async function propose(input: Intent, ctx: AccessContext): Promise<DraftReview> {
  const intent = Intent.parse(input),
    api = service(ctx, true),
    id = ctx.sessionId;
  let command: Omit<AutomationSave, "requestId">;
  let draftId: string | undefined;
  if ("automationId" in intent) {
    ({ command, draftId } = prepareEdit(intent, ctx));
  } else {
    const choices = findAll(ctx, intent.title).filter(
      (x) => x.title.toLowerCase() === intent.title.toLowerCase(),
    );
    if (choices.length) return { ask: true, choices, active: false };
    command = { ...intent, baseVersion: 0, expectedRevision: 0, expectedDraftRevision: 0 };
  }
  const save = AutomationSave.parse({ ...command, requestId: crypto.randomUUID() });
  if (sensitiveScheduleText(save.title) || sensitiveScheduleText(JSON.stringify(save.content)))
    throw Error("private_data");
  const draft = api.save(id, save, draftId);
  return { ask: false, draft, active: false, approved: false };
}
export type Draft = AutomationDraft & { approved: false; missing: string[] };
export async function fromTurn(turnId: string, ctx: AccessContext): Promise<Draft> {
  const api = service(ctx, true);
  const pair = ctx.state.log.dialoguePairs(ctx.sessionId, (id) => id === turnId);
  let file = false,
    found = false;
  for (const entry of pair) {
    found = true;
    file = /файл|таблиц|\.(csv|xlsx|pdf|txt|docx)\b/iu.test(`${entry.body} ${entry.result}`);
    break;
  }
  if (!found) throw Error("turn_unavailable");
  // Извлекаем только имена инструментов выбранного хода, без аргументов и ответов.
  const calls = ctx.state.log.automationStore((db) =>
    db
      .query<{ name: string }, [string, string, string]>(`
    WITH selected AS (SELECT session_id,seq AS start FROM events WHERE session_id=? AND type='turn_started'
      AND json_extract(payload,'$.turn_id')=? ORDER BY seq DESC LIMIT 1)
    SELECT json_extract(block.value,'$.name') AS name FROM selected s
    JOIN events e ON e.session_id=s.session_id AND e.seq>s.start
    JOIN json_each(e.payload,'$.message.content') block
    WHERE e.type='assistant' AND json_extract(block.value,'$.type')='tool_call'
      AND e.seq<(SELECT min(seq) FROM events WHERE session_id=s.session_id AND seq>s.start
        AND type='turn_done' AND json_extract(payload,'$.turn_id')=?)
    ORDER BY e.seq,block.key LIMIT 64`)
      .all(ctx.sessionId, turnId, turnId),
  );
  const sources = new Map([
    ["read_file", "read"],
    ["read_attachment", "read"],
    ["search_documents", "read"],
    ["ocr", "ocr"],
  ]);
  const steps = calls.flatMap(({ name }) => sources.get(name) ?? []);
  if (file && !steps.length) steps.push("read");
  const nodes = [
    { nodeId: "start", version: 1, type: "manual", config: {}, inputs: {} },
    ...steps.map((type, i) => ({
      nodeId: `input${i}`,
      type,
      version: 1,
      config: { parameter: `file${i + 1}` },
      inputs: {},
    })),
    {
      nodeId: "review",
      version: 1,
      type: "unresolved",
      config: { parameters: ["input", "date"] },
      inputs: {},
    },
  ];
  // Не копируем содержание ответа, адреса, вызовы с эффектами или прошлые решения.
  const draft = api.save(
    ctx.sessionId,
    AutomationSave.parse({
      title: file ? "Обработка файла" : "Повторить поручение",
      requestId: crypto.randomUUID(),
      baseVersion: 0,
      expectedRevision: 0,
      expectedDraftRevision: 0,
      content: {
        schemaVersion: 1,
        permissions: [],
        dependencies: [],
        settings: {},
        graph: {
          nodes,
          edges: nodes
            .slice(1)
            .map(({ nodeId }, i) => ({ from: { nodeId: nodes[i]?.nodeId }, to: { nodeId } })),
        },
      },
    }),
  );
  return {
    ...draft,
    approved: false,
    missing: [
      file ? "Выберите файл и шаги обработки" : "Уточните шаги поручения",
      "Выберите расписание и получателя",
      ...(calls.some((c) => !sources.has(c.name))
        ? ["Действия с побочными эффектами и неизвестные инструменты пропущены"]
        : []),
    ],
  };
}

/** Доступ к истории ограничен ещё действующими разрешениями конкретной версии. */
function historyFilter(ctx: AccessContext, automationId: string) {
  const { sessionId, state } = ctx;
  service(ctx).get(sessionId, automationId);
  return {
    sessionId,
    automationId,
    authorize: (row: { version: number; grantId: string; grantRevision: number }) => {
      const grant = state.log.automations().grant(sessionId, automationId, row.version);
      return grant?.id === row.grantId && grant.revision === row.grantRevision;
    },
  };
}

export function runPage(ctx: AccessContext, automationId: string, before = 0) {
  return ctx.state.log.automationHistory().runs({
    ...historyFilter(ctx, automationId),
    before: before || Number.MAX_SAFE_INTEGER,
    limit: 6,
  });
}

export function statistics(ctx: AccessContext, automationId: string) {
  const filter = historyFilter(ctx, automationId);
  const stats = ctx.state.log.automationHistory().stats(filter);
  const failures = ctx.state.log
    .automationHistory()
    .records({ ...filter, status: "failed", limit: 6 });
  return {
    failures: failures.items.map(({ nodeId, attempt, error, version }) => ({
      version,
      attempt,
      ...(!ctx.channel && { nodeId }),
      code: error && /^[a-z_]{1,48}$/.test(error) ? error : "step_failed",
    })),
    runs: stats.runs,
    ok: stats.ok,
    partial: stats.partial,
    objects: stats.objects,
    tokens: stats.tokens,
    cost: stats.unknown ? null : stats.cost,
    averageMs: stats.averageMs,
  };
}

export async function preview(
  ctx: AccessContext,
  automationId: string,
  expected?: { draftId: string; review: AutomationReview; source?: string | undefined },
) {
  const { sessionId, state } = ctx,
    api = service(ctx);
  const { definition, draft, published } = api.get(sessionId, automationId);
  const content = draft?.content ?? published;
  if (!content) throw Error("not_found");
  const grant = state.log.automations().grant(sessionId, automationId, definition.currentVersion);
  if (!draft && !grant) throw Error("grant_revoked");
  const validation = expected
    ? api.validate(sessionId, expected.draftId, expected.review)
    : api.validation(content, api.require(sessionId), "stored");
  if (!validation.valid) return { effects: false, validation, steps: 0, simulatedSteps: 0 };
  const { AutomationDebug } = await import("./debug.ts");
  const debug = new AutomationDebug({
    state,
    log: state.log,
    runs: api.execution.runs,
    runner: api.execution.runner,
    changed: () => {},
  });
  const active = () => {
    const current = service(ctx).get(sessionId, automationId);
    const actual = state.log
      .automations()
      .grant(sessionId, automationId, definition.currentVersion);
    if (!draft && (actual?.id !== grant?.id || actual?.revision !== grant?.revision)) return false;
    return (
      current.definition.revision === definition.revision &&
      current.draft?.draftId === draft?.draftId &&
      current.draft?.revision === draft?.revision
    );
  };
  try {
    const result = await debug.preview(
      { action: "run", ...(expected?.source !== undefined ? { source: expected.source } : {}) },
      {
        sessionId,
        automationId,
        version: definition.currentVersion,
        grantId: draft ? `draft-${draft.draftId}` : (grant?.id ?? ""),
        grantRevision: draft?.revision ?? grant?.revision ?? 0,
        content,
        active,
        now: Date.now,
      },
    );
    if (!active()) throw Error("changed");
    return {
      effects: false,
      validation,
      steps: result.steps.length,
      simulatedSteps: result.steps.filter((step) => step.simulated).length,
    };
  } finally {
    debug.stop();
  }
}
