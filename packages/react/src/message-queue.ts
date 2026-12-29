import { type LunaClient, ServerError } from "@luna/client";
import type { MessageQueue, QueueAction } from "@luna/protocol";
import type { SendTurnOptions, SubmissionResult } from "./session-store.ts";

type SendAction = Extract<QueueAction, { action: "send" }>;
export type QueueControl = Exclude<QueueAction, SendAction | { action: "mode" }>;
export interface QueueView {
  queue: MessageQueue | null;
  /** Список оставляем для чтения и локальных правок, режим нужно получить заново. */
  stale?: boolean;
  pending: boolean;
  error: string | null;
}

interface Submission {
  source: SendAction["source"];
  workdir: string;
  text: string;
  options?: SendTurnOptions;
  busy: boolean;
  now?: boolean;
  expectedMode?: MessageQueue["mode"] | undefined;
  // biome-ignore lint/suspicious/noConfusingVoidType: обычная отправка текста возвращает Promise<void>.
  direct: (text: string, options: SendTurnOptions) => Promise<SubmissionResult | void>;
}

// Тот же JSON, что у /messages. Объекты файлов, обработчики и прочее состояние UI в него не входят.
function body(workdir: string, content: string, o: SendTurnOptions): Record<string, unknown> {
  return {
    workdir,
    content,
    ...(o.materialIds === undefined ? {} : { material_ids: [...o.materialIds] }),
    ...(o.materialReadings === undefined ? {} : { material_readings: o.materialReadings }),
    ...(o.ocrIds?.length ? { ocr_ids: [...o.ocrIds] } : {}),
    ...(o.images?.length ? { images: [...o.images] } : {}),
    ...(o.clientMessageId === undefined ? {} : { client_message_id: o.clientMessageId }),
    ...(o.expectedProfile === undefined ? {} : { expected_profile: o.expectedProfile }),
    ...(o.automationSuggestions === undefined
      ? {}
      : { automation_suggestions: o.automationSuggestions }),
    ...(o.literalSummary ? { literal_summary: true } : {}),
    ...(o.reloadAfter ? { reload_after: true } : {}),
  };
}

export const EMPTY_QUEUE_VIEW: QueueView = { queue: null, pending: false, error: null };

/** Один чат или глобальная настройка "_". Снимок обновляют только действия и события сервера. */
export class MessageQueueStore {
  private view = EMPTY_QUEUE_VIEW;
  private readonly listeners = new Set<() => void>();
  private version = 0;
  private refreshAfter = false;
  private loading: Promise<void> | null = null;
  private retry: SendAction | null = null;

  constructor(
    private readonly client: Pick<LunaClient, "messageQueue" | "queueAction">,
    readonly sessionId: string,
  ) {}

  getSnapshot = () => this.view;
  /** Сервер мог принять сообщение до обрыва ответа. Вложения пока нельзя удалять. */
  get unconfirmedRequestId() {
    return this.retry?.requestId;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private update(change: Partial<QueueView>) {
    this.view = { ...this.view, ...change };
    for (const listener of this.listeners) listener();
  }

  refresh = () => {
    const task = this.read(null);
    this.loading = task;
    return task;
  };

  refreshMode = () => {
    if (this.view.queue) this.update({ stale: true });
    return this.refresh();
  };

  private async read(error: string | null) {
    if (this.view.pending) {
      this.refreshAfter = true;
      return;
    }
    const version = ++this.version;
    try {
      const queue = await this.client.messageQueue(this.sessionId);
      if (version === this.version) this.update({ queue, error, stale: false });
    } catch {
      if (version === this.version)
        this.update({ error: "Не удалось загрузить очередь.", stale: true });
    }
  }

  act = async (action: QueueAction): Promise<boolean> => {
    if (this.view.pending || (this.view.stale && action.action !== "mode")) return false;
    this.version++;
    this.update({ pending: true, error: null });
    try {
      const queue = await this.client.queueAction(this.sessionId, action);
      this.update({ queue, pending: false, stale: this.refreshAfter && this.view.stale === true });
      return true;
    } catch (err) {
      const conflict = err instanceof ServerError && (err.status === 409 || err.status === 404);
      // В том числе HTTP 200 с оборванным JSON: приём сервером ещё возможен.
      const status = err instanceof ServerError ? err.status : undefined;
      if (action.action === "send" && (!status || status < 400 || status >= 500))
        this.retry = action;
      const error =
        err instanceof ServerError && err.code === "queue_full"
          ? "Очередь заполнена. Удалите одно из сообщений."
          : conflict
            ? "Очередь изменилась. Проверьте сообщения."
            : "Не удалось изменить очередь.";
      this.update({ pending: false, error });
      if (conflict) this.refreshAfter = true;
      return false;
    } finally {
      if (this.refreshAfter) {
        this.refreshAfter = false;
        void this.read(this.view.error);
      }
    }
  };

  async send({
    source,
    workdir,
    text,
    options = {},
    busy,
    now,
    direct,
    expectedMode = this.view.queue?.mode,
  }: Submission) {
    if (!this.view.queue && this.loading) await this.loading;
    const queue = this.view.queue;
    const previous = this.retry;
    const payload = body(workdir, text, options);
    const retry =
      previous &&
      previous.source === source &&
      !!previous.now === !!now &&
      JSON.stringify(previous.body) === JSON.stringify(payload)
        ? previous
        : null;
    if (!retry) this.retry = null;
    if (!busy && !now && !queue?.items.length && !queue?.paused && !retry) {
      try {
        const result = await direct(text, { ...options, returnBusy: true });
        if (
          result?.status !== "rejected" ||
          result.error?.status !== 409 ||
          result.error.code !== "session_busy"
        )
          return result;
      } catch (error) {
        if (
          !(error instanceof ServerError && error.status === 409 && error.code === "session_busy")
        )
          throw error;
      }
    }
    // Пока готовились вложения или ожидался /messages, режим мог смениться.
    if (this.view.stale) return { status: "rejected" as const };
    if (!this.view.queue) {
      if (!this.loading) await this.refresh();
      if (!this.view.queue || this.view.stale) return { status: "rejected" as const };
    }
    if (!now && expectedMode !== "interrupt" && this.view.queue.mode === "interrupt") {
      this.update({ error: "Режим отправки изменился. Проверьте его и повторите отправку." });
      return { status: "rejected" as const };
    }
    const action: SendAction = retry ?? {
      action: "send",
      source,
      requestId: options.clientMessageId ?? crypto.randomUUID(),
      ...(now ? { now: true } : { expectedMode: this.view.queue.mode }),
      body: payload,
    };
    if (!(await this.act(action))) return { status: "rejected" as const };
    this.retry = null;
    return { status: "accepted" as const, materialIds: options.materialIds ?? [] };
  }
}
