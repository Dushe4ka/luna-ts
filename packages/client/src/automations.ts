/** Автоматизации одного чата. HTTP, отменой и временем жизни потоков управляет LunaClient. */
import {
  AutomationActionRequest,
  AutomationCard,
  AutomationDetails,
  AutomationDraft,
  AutomationId,
  AutomationPublish,
  AutomationReview,
  AutomationRunSummary,
  AutomationSave,
  AutomationSnapshot,
  AutomationUpdate,
  AutomationValidation,
  AutomationVersionRef,
  parseSse,
} from "@luna/protocol";
import { decode, type JsonObject, ServerError } from "./sse.ts";

export type {
  AutomationActionRequest,
  AutomationCard,
  AutomationDetails,
  AutomationDraft,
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
    spec: { query?: Record<string, string>; body?: JsonObject },
    signal?: AbortSignal,
  ): Promise<JsonObject>;
  stream(path: string, after: Seq, signal?: AbortSignal): AsyncIterable<AutomationUpdate>;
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

const cards = AutomationCard.array();
const versions = AutomationVersionRef.array();
const runs = AutomationRunSummary.array();

export class AutomationsClient {
  private readonly root: string;
  constructor(
    readonly sessionId: string,
    private readonly transport: Transport,
  ) {
    this.root = `/sessions/${segment(sessionId)}/automations`;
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

  async runs(id: string, signal?: AbortSignal): Promise<AutomationRunSummary[]> {
    const data = await this.request("GET", `${this.root}/${segment(id)}/runs`, {}, signal);
    const history = checked(runs, data.runs);
    if (history.some((run) => run.automationId !== id)) invalid();
    return history;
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
    return this.review("validate", draftId, input, signal);
  }

  preview(
    draftId: string,
    input: AutomationReview,
    signal?: AbortSignal,
  ): Promise<AutomationValidation> {
    return this.review("preview", draftId, input, signal);
  }

  private async review(
    operation: "validate" | "preview",
    draftId: string,
    input: AutomationReview,
    signal?: AbortSignal,
  ) {
    const path = `${this.root}/drafts/${segment(draftId)}/${operation}`;
    const body = checked(AutomationReview, input);
    return checked(AutomationValidation, await this.request("POST", path, { body }, signal));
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
  async *events(after: Seq = 0, signal?: AbortSignal): AsyncGenerator<AutomationUpdate> {
    let cursor = checked(AutomationSnapshot.shape.seq, after);
    try {
      for await (const update of this.transport.stream(`${this.root}/events`, cursor, signal)) {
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
