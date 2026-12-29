/** Автоматизации области или прежнего чата. HTTP, отменой и временем жизни потоков управляет LunaClient. */
import {
  AutomationActionRequest,
  AutomationAssistRequest,
  AutomationAssistResult,
  AutomationCard,
  AutomationDetails,
  AutomationDraft,
  AutomationGroupDecision,
  AutomationId,
  AutomationItem,
  AutomationPreview,
  AutomationPublish,
  AutomationRecipients,
  AutomationReview,
  AutomationRunSummary,
  AutomationSave,
  AutomationSnapshot,
  AutomationStepStatus,
  AutomationUpdate,
  AutomationValidation,
  AutomationValue,
  AutomationVersionRef,
  BlockDraft,
  BlockRef,
  BlockUpgrade,
  HeldAutomationGroup,
  parseSse,
} from "@luna/protocol";
import { StepApprovalsClient } from "./automation-approval.ts";
import { requestTable, type TableRequest } from "./automation-tables.ts";
import { decode, type JsonObject, ServerError } from "./sse.ts";

export type {
  AutomationActionRequest,
  AutomationAssistRequest,
  AutomationAssistResult,
  AutomationCard,
  AutomationDetails,
  AutomationDraft,
  AutomationPreview,
  AutomationPublish,
  AutomationReview,
  AutomationRunSummary,
  AutomationSave,
  AutomationSnapshot,
  AutomationSummary,
  AutomationUpdate,
  AutomationValidation,
  AutomationVersionRef,
} from "@luna/protocol";

export type Seq = AutomationSnapshot["seq"];
export interface AutomationActionResult {
  ok: true;
  runId?: string;
}

interface Transport {
  request(
    method: "GET" | "POST" | "PATCH",
    path: string,
    spec: {
      query?: Record<string, string>;
      body?: JsonObject;
      array?: boolean;
      onResponse?: (status: number, headers: Headers) => void;
    },
    signal?: AbortSignal,
  ): Promise<JsonObject>;
  stream(
    path: string,
    after: Seq,
    signal?: AbortSignal,
    onOpen?: () => void,
  ): AsyncIterable<AutomationUpdate>;
}

/** Координаты ошибки 422 нужны редактору. Сырые ответы, detail и исключения транспорта в UI не попадают. */
export class AutomationError extends ServerError {
  readonly nodeId?: string;
  readonly field?: string;

  constructor(
    message: string,
    options: { status?: number; code?: string; nodeId?: string; field?: string } = {},
  ) {
    super(message, options);
    if (options.nodeId !== undefined) this.nodeId = options.nodeId;
    if (options.field !== undefined) this.field = options.field;
  }
}

export function automationError(error: unknown, text?: string): AutomationError {
  if (error instanceof AutomationError) return error;
  const { status, code } = error instanceof ServerError ? error : {};
  const options = { ...(status !== undefined ? { status } : {}), ...(code ? { code } : {}) };
  if (code === "assist_unavailable")
    return new AutomationError("Проверьте настройки модели и доступ к ней.", options);
  if (code === "assist_cost")
    return new AutomationError("Проверьте лимит расходов и цены модели.", options);
  if (code === "assist_limit")
    return new AutomationError("Достигнут лимит запросов к модели. Попробуйте позже.", options);
  if (code === "assist_invalid_response")
    return new AutomationError("Ответ модели не прошёл проверку. Уточните запрос.", options);
  if (code === "assist_too_large")
    return new AutomationError("Сократите запрос, историю или схему.", options);
  if (code === "assist_private")
    return new AutomationError("Уберите секретные данные из запроса, истории и схемы.", options);
  if (code === "assist_timeout")
    return new AutomationError("Модель не успела ответить. Повторите запрос.", options);
  if (status === 401 || status === 403 || status === 404)
    return new AutomationError("Нет доступа к автоматизациям этого чата.", options);
  if (status === 409)
    return new AutomationError(
      "Данные изменились. Обновите их и проверьте изменения перед подтверждением.",
      options,
    );
  if (status === 422) {
    let issue: JsonObject = {};
    if (text) {
      try {
        issue = decode(text, "automation issue", status);
      } catch {
        // Не показываем непроверенное тело ответа.
      }
    }
    const nodeId = AutomationId.safeParse(issue.nodeId);
    const field = AutomationId.safeParse(issue.field);
    return new AutomationError("Проверьте параметры автоматизации.", {
      ...options,
      ...(nodeId.success ? { nodeId: nodeId.data } : {}),
      ...(field.success ? { field: field.data } : {}),
    });
  }
  if (error instanceof ServerError && error.message === "the Luna client is closed")
    return new AutomationError("Клиент Luna закрыт.", { code: "client_closed" });
  if (!status) {
    const dropped =
      error instanceof ServerError &&
      error.message.startsWith("connection to the Luna server dropped");
    return new AutomationError(
      dropped ? "Связь с сервером Luna прервалась." : "Нет связи с сервером Luna.",
      options,
    );
  }
  return new AutomationError("Не удалось получить ответ сервера Luna.", options);
}

function invalid(): never {
  throw new AutomationError("Некорректные данные автоматизации.", { code: "invalid_automation" });
}

function checked<T>(
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
  value: unknown,
): T {
  const result = schema.safeParse(value);
  return result.success ? result.data : invalid();
}

function segment(id: string): string {
  if (id === "." || id === "..") invalid();
  return encodeURIComponent(checked(AutomationId, id));
}

export async function* readAutomationEvents(body: ReadableStream<Uint8Array>, status: number) {
  for await (const message of parseSse(body)) {
    if (message.event !== "automation") continue;
    yield checked(AutomationUpdate, decode(message.data, "automation event", status));
  }
}

export type AutomationPauseTarget = Pick<
  AutomationActionRequest,
  "expectedRevision" | "requestId"
> & { automationId: string };
export interface AutomationApproval {
  stepId: string;
  reviewId: string;
  revision: number;
  decision: "approve" | "reject";
}

const cards = AutomationCard.array();
const versions = AutomationVersionRef.array();
const runs = AutomationRunSummary.array();

export interface AutomationHistoryFilter {
  from?: number;
  to?: number;
  before?: number;
  limit?: number;
  search?: string;
  nodeId?: string;
  source?: string;
  status?: string;
  runId?: string;
  preview?: boolean;
}
export type AutomationDebugCommand = {
  version: number;
  draftRevision?: number;
  action:
    | "check"
    | "run"
    | "until"
    | "step"
    | "block"
    | "pause"
    | "resume"
    | "cancel"
    | "exit"
    | "pin"
    | "unpin";
  id?: string;
  source?: string;
  target?: string;
  breakpoints?: string[];
  sample?: string;
  input?: AutomationItem;
  read?: { ref: string; version: string };
  model?: { nodeId: string; name: string; consent: true; fields: string[] };
};
export type AutomationControlCommand = { version: number } & (
  | { action: "pause" | "resume" | "cancel" | "step" }
  | { action: "retry"; items: AutomationItem[]; replaceStep?: string }
);

export type AutomationResolutionCommand = {
  action: "resolve";
  version: number;
  stepId: string;
  attempt: number;
  decision: "verified" | "abandon";
};

const count = AutomationRunSummary.shape.version;
const text = AutomationRunSummary.shape.status;
const flag = AutomationValidation.shape.valid;
const base = AutomationRunSummary.pick({ runId: true, version: true, status: true });
const connection = base.pick({}).extend({ id: AutomationId, revision: AutomationId, label: text });
const httpApproval = base.pick({ runId: true }).extend({
  stepId: AutomationId,
  nodeId: AutomationId,
  reviewId: AutomationId,
  revision: count,
  method: text,
  host: text.nullable(),
  expiresAt: count,
});
const counts = { total: count, succeeded: count, skipped: count, failed: count };
const entry = AutomationRunSummary.extend({ ...counts, seq: count.positive(), source: text });
const active = base.pick({ status: true }).extend({ stepId: text, nodeId: text, attempt: count });
const step = active.extend({
  status: AutomationStepStatus,
  runId: AutomationId,
  automationId: AutomationId,
  sessionId: AutomationId,
  version: count,
  at: count,
  seq: count.positive(),
  source: text,
  preview: flag,
  branch: text.nullable().optional(),
  error: text.optional(),
  input: AutomationValue.optional(),
  output: AutomationValue.optional(),
  model: text.nullable().optional(),
  tokens: count.optional(),
  durationMs: count.optional(),
  cost: AutomationValue.refine((v) => v === null || (typeof v === "number" && v >= 0)).optional(),
  replay: base
    .pick({})
    .extend({ ref: text, version: text, expiresAt: count, digest: text.optional() })
    .optional(),
});
const page = base
  .pick({})
  .extend({ items: step.array().max(100), next: count.positive().optional() });
const detailed = AutomationRunSummary.extend({
  ...counts,
  active: active.array().max(100),
  parentRunId: AutomationId.optional(),
  ...page.shape,
});
const trial = base.pick({ status: true }).extend({
  id: AutomationId,
  next: AutomationId.optional(),
  steps: base
    .pick({})
    .extend({ nodeId: AutomationId, stepId: text, simulated: flag, value: AutomationValue })
    .array()
    .max(10000),
});
export type AutomationTrial = ReturnType<typeof trial.parse>;
export type AutomationRunDetails = ReturnType<typeof detailed.parse>;
export type AutomationHistoryStep = ReturnType<typeof step.parse>;
export type AutomationHistoryRun = ReturnType<typeof entry.parse>;

function queryFor(filter: AutomationHistoryFilter) {
  const query: Record<string, string> = {};
  for (const [key, v] of Object.entries(filter)) {
    if (v === undefined) continue;
    if (["from", "to", "before", "limit"].includes(key)) {
      if (
        typeof v !== "number" ||
        !Number.isSafeInteger(v) ||
        v < 0 ||
        (key === "before" && v === 0) ||
        (key === "limit" && (v < 1 || v > 100))
      )
        invalid();
    } else if (
      key === "preview"
        ? typeof v !== "boolean"
        : !["search", "nodeId", "source", "status", "runId"].includes(key) || typeof v !== "string"
    )
      invalid();
    query[key] = String(v);
  }
  if (filter.from !== undefined && filter.to !== undefined && filter.from > filter.to) invalid();
  return query;
}
function metric(v: unknown) {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) invalid();
  return v;
}
function readStats(data: JsonObject) {
  if (!Array.isArray(data.errors) || !Array.isArray(data.slow)) invalid();
  return {
    runs: checked(count, data.runs),
    ok: checked(count, data.ok),
    partial: checked(count, data.partial),
    objects: checked(count, data.objects),
    unknown: checked(count, data.unknown),
    tokens: checked(count, data.tokens),
    averageMs: metric(data.averageMs),
    cost: metric(data.cost),
    previewCost: metric(data.previewCost),
    errors: data.errors.map((pair: unknown) => {
      if (!Array.isArray(pair) || pair.length !== 2) invalid();
      return [checked(text, pair[0]), checked(count, pair[1])] as const;
    }),
    slow: data.slow.map((row: unknown) => {
      if (!row || typeof row !== "object" || !("nodeId" in row) || !("ms" in row)) invalid();
      return { nodeId: checked(text, row.nodeId), ms: metric(row.ms) };
    }),
  };
}
export type AutomationStats = ReturnType<typeof readStats>;

export class AutomationsClient {
  private readonly root: string;
  constructor(
    readonly sessionId: string,
    private readonly transport: Transport,
  ) {
    this.root = `/sessions/${segment(sessionId)}/automations`;
  }

  /** Только для этого предложения. Старый сервер или отсутствие подтверждения требуют ручного выбора. */
  async assist(
    input: AutomationAssistRequest,
    signal?: AbortSignal,
  ): Promise<AutomationAssistResult & { readonly autoApply?: true }> {
    const body = checked(AutomationAssistRequest, input);
    let full = false;
    const onResponse = (status: number, headers: Headers) => {
      full = status === 200 && headers.get("X-Luna-Draft-Access") === "full";
    };
    const path = `${this.root}/assist`;
    const { draftAccessRevision, ...data } = await this.request(
      "POST",
      path,
      { body, onResponse, query: { draftAccess: "1" } },
      signal,
    );
    const result = checked(AutomationAssistResult, data);
    signal?.throwIfAborted();
    if (
      !full ||
      !result.proposal ||
      typeof draftAccessRevision !== "string" ||
      !/^[a-f0-9]{64}$/.test(draftAccessRevision)
    )
      return result;

    // Заголовки POST могли устареть за время чтения тела. При сбое оставляем предпросмотр.
    let statusOk = false;
    const onAccess = (status: number) => {
      statusOk = status === 200;
    };
    const timeout = AbortSignal.timeout(2_000);
    const current = await this.request(
      "GET",
      `${path}/access`,
      { onResponse: onAccess },
      signal ? AbortSignal.any([signal, timeout]) : timeout,
    ).catch(() => null);
    signal?.throwIfAborted();
    return statusOk &&
      !timeout.aborted &&
      current?.sessionId === this.sessionId &&
      current.revision === draftAccessRevision &&
      Object.keys(current).length === 2
      ? { ...result, autoApply: true }
      : result;
  }

  async httpConnections(signal?: AbortSignal) {
    return checked(
      connection.array(),
      (await this.request("GET", `${this.root}/http-connections`, {}, signal)).items,
    );
  }
  async httpApprovals(id: string, signal?: AbortSignal) {
    return checked(
      httpApproval.array(),
      (await this.request("GET", `${this.root}/${segment(id)}/http-approvals`, {}, signal)).items,
    );
  }
  /** Only the current chat, without opening a project scope or enumerating other sessions. */
  async currentRecipient(signal?: AbortSignal) {
    return checked(
      AutomationRecipients,
      await this.request("GET", `${this.root}/recipients?current=1`, {}, signal),
    ).items[0];
  }
  async recipients(signal?: AbortSignal) {
    return checked(
      AutomationRecipients,
      await this.request("GET", `${this.root}/recipients`, {}, signal),
    );
  }

  private async request(...args: Parameters<Transport["request"]>) {
    try {
      return await this.transport.request(...args);
    } catch (error) {
      throw automationError(error);
    }
  }

  /** Маршрут регистрируется только при включённом automationsV1. /health одинаков у обеих версий. */
  async available(signal?: AbortSignal): Promise<boolean> {
    try {
      await this.snapshot(signal ? { signal } : {});
      return true;
    } catch (error) {
      if (error instanceof ServerError && error.status === 404) return false;
      throw error;
    }
  }

  readonly table: TableRequest = (command, signal) =>
    requestTable(command, (body) => this.request("POST", `${this.root}/tables`, { body }, signal));

  async intake(
    id: string,
    nodeId: string,
    version: number,
    action: "rotate" | "revoke" | "status",
  ) {
    const data = await this.request(
      "POST",
      `${this.root}/${segment(id)}/intake/${segment(nodeId)}`,
      { body: { action, version } },
    );
    if (typeof data.enabled !== "boolean") return invalid();
    if (
      data.url !== undefined &&
      (typeof data.url !== "string" || !/^http:\/\/127\.0\.0\.1:\d+\/in\/[\w-]{43}$/.test(data.url))
    )
      return invalid();
    return { enabled: data.enabled, url: data.url as string | undefined };
  }

  async snapshot(
    options: { search?: string; offset?: number; signal?: AbortSignal } = {},
  ): Promise<AutomationSnapshot> {
    const query: Record<string, string> = {};
    if (options.search !== undefined) query.search = options.search;
    if (options.offset !== undefined)
      query.offset = String(checked(AutomationSnapshot.shape.seq, options.offset));
    const data = await this.request(
      "GET",
      this.root,
      Object.keys(query).length ? { query } : {},
      options.signal,
    );
    const snapshot = checked(AutomationSnapshot, data);
    for (const item of snapshot.items) this.scoped(item);
    return snapshot;
  }

  async catalog(signal?: AbortSignal): Promise<AutomationCard[]> {
    const data = await this.request("GET", `${this.root}/catalog`, {}, signal);
    return checked(cards, data.items);
  }

  async refreshCatalog(input: { confirmed: true; type: string }, signal?: AbortSignal) {
    if (input.confirmed !== true) invalid();
    const body = { confirmed: true, type: checked(AutomationId, input.type) };
    const data = await this.request("POST", `${this.root}/catalog/refresh`, { body }, signal);
    return checked(cards, data.items);
  }

  async library(signal?: AbortSignal) {
    const data = await this.request("GET", `${this.root}/library`, {}, signal);
    return checked(base.pick({}).extend({ ref: BlockRef, draft: BlockDraft }).array(), data.items);
  }

  async publishBlock(
    input: { draft: BlockDraft; previous?: BlockRef; confirmed: true },
    signal?: AbortSignal,
  ) {
    if (input.confirmed !== true) invalid();
    const previous = input.previous === undefined ? undefined : checked(BlockRef, input.previous);
    const body = {
      confirmed: true,
      draft: checked(BlockDraft, input.draft),
      ...(previous ? { previous } : {}),
    };
    const result = checked(
      BlockRef,
      await this.request("POST", `${this.root}/library/publish`, { body }, signal),
    );
    if (
      (previous && result.blockId !== previous.blockId) ||
      result.version !== (previous?.version ?? 0) + 1
    )
      invalid();
    return result;
  }

  async compareBlocks(from: BlockRef, to: BlockRef, signal?: AbortSignal) {
    const body = { from: checked(BlockRef, from), to: checked(BlockRef, to) };
    if (body.from.blockId !== body.to.blockId) invalid();
    const data = await this.request(
      "POST",
      `${this.root}/library/compare`,
      { body, array: true },
      signal,
    );
    return checked(BlockDraft.keyof().array(), data.items);
  }

  async blockUsages(ref: BlockRef, signal?: AbortSignal) {
    const data = await this.request(
      "POST",
      `${this.root}/library/usages`,
      { body: { ref: checked(BlockRef, ref) } },
      signal,
    );
    return checked(AutomationId.array(), data.items);
  }

  async proposeUpgrade(input: BlockUpgrade, signal?: AbortSignal): Promise<AutomationDraft[]> {
    const body = checked(BlockUpgrade, input);
    const ids = body.automationIds;
    const data = await this.request("POST", `${this.root}/library/upgrade`, { body }, signal);
    return checked(AutomationDraft.array().length(ids.length), data.items).map((item, i) => {
      const expected = body.revisions[i];
      if (
        !expected ||
        (expected.expectedDraftId !== null && item.draftId !== expected.expectedDraftId)
      )
        invalid();
      return this.scoped(item, ids[i]);
    });
  }

  async rollbackBlock(input: { ref: BlockRef; confirmed: true }, signal?: AbortSignal) {
    if (input.confirmed !== true) invalid();
    const body = { confirmed: true, ref: checked(BlockRef, input.ref) };
    return checked(
      BlockDraft,
      await this.request("POST", `${this.root}/library/rollback`, { body }, signal),
    );
  }

  async resolveApproval(runId: string, input: AutomationApproval, signal?: AbortSignal) {
    const { stepId, reviewId, revision, decision } = input;
    if (decision !== "approve" && decision !== "reject") invalid();
    const body = {
      stepId: checked(AutomationId, stepId),
      reviewId: checked(AutomationId, reviewId),
      revision: checked(count, revision),
      decision,
    };
    const result = await this.request(
      "POST",
      `${this.root}/approvals/${segment(runId)}`,
      { body },
      signal,
    );
    if (result.ok !== true || result.runId !== runId) invalid();
    return { ok: true as const, runId };
  }

  /** Только явно выбранные версии. При ошибке прекращаем запись без автоповтора. */
  async pauseAll(
    input: { confirmed: true; items: readonly AutomationPauseTarget[] },
    signal?: AbortSignal,
  ) {
    if (input.confirmed !== true || !input.items.length) invalid();
    const commands = input.items.map(({ automationId, expectedRevision, requestId }) => {
      segment(automationId);
      return {
        automationId,
        expectedRevision: checked(count, expectedRevision),
        requestId: checked(AutomationId, requestId),
      };
    });
    if (
      new Set(commands.map((c) => c.automationId)).size !== commands.length ||
      new Set(commands.map((c) => c.requestId)).size !== commands.length
    )
      invalid();
    const paused: string[] = [];
    for (const { automationId, ...request } of commands) {
      await this.action(automationId, { ...request, action: "pause" }, signal);
      paused.push(automationId);
    }
    return { paused };
  }

  private scoped<T extends { sessionId: string; automationId: string }>(item: T, id?: string): T {
    if (item.sessionId !== this.sessionId || (id !== undefined && item.automationId !== id))
      invalid();
    return item;
  }

  async details(id: string, signal?: AbortSignal): Promise<AutomationDetails> {
    const data = await this.request("GET", `${this.root}/${segment(id)}`, {}, signal);
    const details = checked(AutomationDetails, data);
    this.scoped(details.definition, id);
    if (details.draft) this.scoped(details.draft, id);
    if ((details.draft?.draftId ?? null) !== details.definition.draftId) invalid();
    return details;
  }

  async versions(id: string, signal?: AbortSignal): Promise<AutomationVersionRef[]> {
    const data = await this.request("GET", `${this.root}/${segment(id)}/versions`, {}, signal);
    return checked(versions, data.versions).map((item) => this.scoped(item, id));
  }

  stepApprovals(id: string) {
    const path = `${this.root}/${segment(id)}/step-approvals`;
    return new StepApprovalsClient(this.sessionId, id, (body, signal) =>
      body ? this.request("POST", path, { body }, signal) : this.request("GET", path, {}, signal),
    );
  }

  async heldGroups(id: string, signal?: AbortSignal) {
    const data = await this.request("GET", `${this.root}/${segment(id)}/groups`, {}, signal);
    return checked(HeldAutomationGroup.array().max(50), data.items);
  }
  async resolveGroup(
    id: string,
    groupId: string,
    input: AutomationGroupDecision,
    signal?: AbortSignal,
  ) {
    const body = checked(AutomationGroupDecision, input);
    const data = await this.request(
      "POST",
      `${this.root}/${segment(id)}/groups/${segment(groupId)}`,
      { body },
      signal,
    );
    if (data.ok !== true) invalid();
  }
  async runs(id: string, signal?: AbortSignal): Promise<AutomationRunSummary[]> {
    const data = await this.request("GET", `${this.root}/${segment(id)}/runs`, {}, signal);
    const history = checked(runs, data.runs);
    if (history.some((run) => run.automationId !== id)) invalid();
    return history;
  }

  async runHistory(
    id: string,
    filter: Omit<AutomationHistoryFilter, "preview" | "runId"> = {},
    signal?: AbortSignal,
  ) {
    const query = { ...queryFor(filter), view: "runs" };
    const result = checked(
      page.extend({ items: entry.array().max(100) }),
      await this.request("GET", `${this.root}/${segment(id)}/history`, { query }, signal),
    );
    if (result.items.some((r) => r.automationId !== id)) invalid();
    return result;
  }

  async history(id: string, filter: AutomationHistoryFilter = {}, signal?: AbortSignal) {
    const result = checked(
      page,
      await this.request(
        "GET",
        `${this.root}/${segment(id)}/history`,
        { query: queryFor(filter) },
        signal,
      ),
    );
    for (const item of result.items) {
      this.scoped(item, id);
      if (
        (filter.runId && filter.runId !== item.runId) ||
        item.preview !== (filter.preview ?? false)
      )
        invalid();
    }
    return result;
  }

  inspect(id: string, runId: string, signal?: AbortSignal) {
    return this.runDetails(id, runId, {}, signal);
  }

  async runDetails(
    id: string,
    runId: string,
    filter: Omit<AutomationHistoryFilter, "preview" | "runId"> = {},
    signal?: AbortSignal,
  ) {
    const result = checked(
      detailed,
      await this.request(
        "GET",
        `${this.root}/${segment(id)}/runs/${segment(runId)}`,
        { query: queryFor(filter) },
        signal,
      ),
    );
    if (result.automationId !== id || result.runId !== runId) invalid();
    for (const item of result.items) {
      this.scoped(item, id);
      if (item.runId !== runId || item.version !== result.version || item.preview) invalid();
    }
    return result;
  }

  async stats(
    id: string,
    filter: Pick<AutomationHistoryFilter, "from" | "to"> = {},
    signal?: AbortSignal,
  ) {
    return readStats(
      await this.request(
        "GET",
        `${this.root}/${segment(id)}/stats`,
        { query: queryFor(filter) },
        signal,
      ),
    );
  }

  async debug(id: string, command: AutomationDebugCommand, signal?: AbortSignal) {
    checked(count, command.version);
    if (command.draftRevision !== undefined) checked(count.positive(), command.draftRevision);
    if (command.input) checked(AutomationItem, command.input);
    if (
      (command.model || command.read) &&
      (command.draftRevision !== undefined || command.version === 0)
    )
      invalid();
    if (command.read) {
      if (command.id || !command.source) invalid();
      checked(AutomationId, command.source);
      checked(AutomationId, command.read.ref);
      checked(AutomationId, command.read.version);
    }
    if (command.model) {
      const { consent, fields, name, nodeId } = command.model;
      checked(AutomationId, name);
      checked(AutomationId, nodeId);
      checked(AutomationId.array().min(1).max(64), fields);
      if (consent !== true || new Set(fields).size !== fields.length) invalid();
    }
    if ([command.input, command.sample, command.read].filter(Boolean).length > 1) invalid();
    const result = checked(
      trial,
      await this.request("POST", `${this.root}/${segment(id)}/debug`, { body: command }, signal),
    );
    if (
      !["checked", "paused", "ok", "cancelled"].includes(result.status) ||
      (command.id && result.id !== command.id)
    )
      invalid();
    return result;
  }

  async control(
    id: string,
    runId: string,
    command: AutomationControlCommand | AutomationResolutionCommand,
    signal?: AbortSignal,
  ) {
    checked(count.positive(), command.version);
    if (command.action === "resolve") {
      checked(AutomationId, command.stepId);
      checked(count.positive(), command.attempt);
      if (command.decision !== "verified" && command.decision !== "abandon") invalid();
    }
    if (command.action === "retry") {
      checked(AutomationItem.array().min(1).max(500), command.items);
      if (command.replaceStep !== undefined && command.items.length !== 1) invalid();
    }
    const result = checked(
      base.extend({ parentRunId: AutomationId.optional() }),
      await this.request(
        "POST",
        `${this.root}/${segment(id)}/runs/${segment(runId)}/control`,
        { body: command },
        signal,
      ),
    );
    if (
      result.version !== command.version ||
      (command.action === "retry"
        ? result.parentRunId !== runId || result.runId === runId
        : result.runId !== runId)
    )
      invalid();
    return result;
  }

  createDraft(input: AutomationSave, signal?: AbortSignal): Promise<AutomationDraft> {
    return this.save(undefined, input, signal);
  }

  updateDraft(
    draftId: string,
    input: AutomationSave,
    signal?: AbortSignal,
  ): Promise<AutomationDraft> {
    return this.save(draftId, input, signal);
  }

  private async save(draftId: string | undefined, input: AutomationSave, signal?: AbortSignal) {
    const body = checked(AutomationSave, input);
    const create = draftId === undefined;
    if (!create && !body.automationId) invalid();
    const path = `${this.root}/drafts${create ? "" : `/${segment(draftId)}`}`;
    const data = await this.request(create ? "POST" : "PATCH", path, { body }, signal);
    const draft = this.scoped(checked(AutomationDraft, data), body.automationId);
    if (!create && draft.draftId !== draftId) invalid();
    return draft;
  }

  validate(
    draftId: string,
    input: AutomationReview,
    signal?: AbortSignal,
  ): Promise<AutomationValidation> {
    return this.review("validate", draftId, input, signal).then((data) =>
      checked(AutomationValidation, data),
    );
  }

  preview(draftId: string, input: AutomationPreview, signal?: AbortSignal) {
    return this.review("preview", draftId, input, signal).then((data) =>
      checked(
        AutomationValidation.extend({
          executedSteps: count.positive(),
          simulatedSteps: count,
        }).refine((v) => v.valid && v.simulatedSteps <= v.executedSteps),
        data,
      ),
    );
  }

  private async review(
    operation: "validate" | "preview",
    draftId: string,
    input: AutomationReview,
    signal?: AbortSignal,
  ) {
    const path = `${this.root}/drafts/${segment(draftId)}/${operation}`;
    const body = checked(operation === "preview" ? AutomationPreview : AutomationReview, input);
    return this.request("POST", path, { body }, signal);
  }

  /** При потере ответа повторять явно с тем же input, включая requestId и ревизии. */
  async publish(
    draftId: string,
    input: AutomationPublish,
    signal?: AbortSignal,
  ): Promise<AutomationVersionRef> {
    const path = `${this.root}/drafts/${segment(draftId)}/publish`;
    const body = checked(AutomationPublish, input);
    const data = await this.request("POST", path, { body }, signal);
    return this.scoped(checked(AutomationVersionRef, data), body.automationId);
  }

  action(
    id: string,
    input: AutomationActionRequest & { action: "rollback" },
    signal?: AbortSignal,
  ): Promise<AutomationDraft>;
  action(
    id: string,
    input: AutomationActionRequest & {
      action: Exclude<AutomationActionRequest["action"], "rollback">;
    },
    signal?: AbortSignal,
  ): Promise<AutomationActionResult>;
  action(
    id: string,
    input: AutomationActionRequest,
    signal?: AbortSignal,
  ): Promise<AutomationActionResult | AutomationDraft>;
  async action(
    id: string,
    input: AutomationActionRequest,
    signal?: AbortSignal,
  ): Promise<AutomationActionResult | AutomationDraft> {
    const body = checked(AutomationActionRequest, input);
    const data = await this.request(
      "POST",
      `${this.root}/${segment(id)}/actions`,
      { body },
      signal,
    );
    if (body.action === "rollback") return this.scoped(checked(AutomationDraft, data), id);
    if (data.ok !== true || Object.keys(data).some((k) => k !== "ok" && k !== "runId")) invalid();
    return data.runId === undefined
      ? { ok: true }
      : { ok: true, runId: checked(AutomationId, data.runId) };
  }

  /** Один поток. После reset номер может уменьшиться, нужен новый снимок. */
  async *events(
    after: Seq = 0,
    signal?: AbortSignal,
    onOpen?: () => void,
  ): AsyncGenerator<AutomationUpdate> {
    let cursor = checked(AutomationSnapshot.shape.seq, after);
    try {
      for await (const update of this.transport.stream(
        `${this.root}/events`,
        cursor,
        signal,
        onOpen,
      )) {
        if (signal?.aborted) return;
        if (update.kind !== "reset" && update.seq <= cursor) continue;
        cursor = update.seq;
        yield update;
      }
    } catch (error) {
      if (!signal?.aborted) throw automationError(error);
    }
  }
}
