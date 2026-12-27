import { type LunaClient, type SendOptions, ServerError } from "@luna/client";
import type { MessageQueue, QueueAction, SessionStatusRow } from "@luna/protocol";
import { realWatchTimers } from "@luna/react";

export const QUEUE_COMMAND = {
  name: "/queue",
  kind: "ui",
  help: "очередь сообщений и режим отправки",
} as const;
export const QUEUE_MODES = { queue: "В очередь", interrupt: "Прерывать и отправлять" };

type SendAction = Extract<QueueAction, { action: "send" }>;

/** Ровно те поля /messages, которые пришли от отправителя. AbortSignal остаётся в клиенте. */
export function queueSend(content: string, options: SendOptions, now = false): SendAction {
  const body: Record<string, unknown> = { workdir: options.workdir, content };
  if (options.expectedProfile !== undefined) body.expected_profile = options.expectedProfile;
  if (options.images?.length) body.images = options.images;
  if (options.materialIds) body.material_ids = options.materialIds;
  if (options.materialReadings) body.material_readings = options.materialReadings;
  if (options.ocrIds?.length) body.ocr_ids = options.ocrIds;
  if (options.clientMessageId !== undefined) body.client_message_id = options.clientMessageId;
  if (options.reloadAfter) body.reload_after = true;
  if (options.literalSummary) body.literal_summary = true;
  return {
    action: "send",
    requestId: options.clientMessageId ?? crypto.randomUUID(),
    source: "tui",
    ...(now ? { now: true } : {}),
    body,
  };
}

export function queueError(error: unknown): string {
  if (error instanceof ServerError) {
    if (error.code === "queue_full") return "Очередь заполнена. Освободите место в /queue.";
    if (error.status === 409) return "Очередь изменилась. Проверьте сообщения в /queue.";
    if (error.status === 404) return "Очередь недоступна. Обновите сервер Luna.";
    if (error.status === 413) return "Сообщение слишком большое.";
  }
  return "Не удалось обновить очередь. Проверьте /queue перед повтором.";
}

type QueueClient = Pick<LunaClient, "messageQueue" | "queueAction" | "stream">;

/** Один экземпляр на открытый чат. Содержимое и порядок сообщений определяет только сервер. */
export class TuiQueue {
  private readonly listeners = new Set<() => void>();
  private snapshot: { queue: MessageQueue | null; running: boolean } = {
    queue: null,
    running: false,
  };
  private version = 0;
  private pending = 0;
  private writes = Promise.resolve();
  private uncertain: SendAction | null = null;
  // null до первого снимка, undefined у уже наблюдаемого idle без noticeRunId.
  private runId: string | null | undefined = null;
  private runs = 0;

  constructor(
    private client: QueueClient,
    readonly sessionId: string,
  ) {}

  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  get active(): boolean {
    const { queue, running } = this.snapshot;
    return running || !!queue?.items.length || !!queue?.paused || this.pending > 0;
  }

  get activeRunId(): string | undefined {
    return this.snapshot.running ? (this.runId ?? undefined) : undefined;
  }

  /** Смена запуска по SSE, включая короткий ход без промежуточного running. */
  get runRevision(): number {
    return this.runs;
  }

  /** После обрыва только явный повтор того же черновика получает прежний ключ. */
  retry(content: string, options: SendOptions, now: boolean): SendAction | null {
    const prior = this.uncertain;
    this.uncertain = null;
    if (!prior || !!prior.now !== now) return null;
    const next = queueSend(content, options, now);
    return JSON.stringify(prior.body) === JSON.stringify(next.body) ? prior : null;
  }

  private update(queue: MessageQueue | null, running = this.snapshot.running): void {
    if (queue && queue.sessionId !== this.sessionId && queue.sessionId !== "_")
      throw new Error("queue_session_changed");
    if (queue === this.snapshot.queue && running === this.snapshot.running) return;
    this.snapshot = { queue, running };
    for (const listener of this.listeners) listener();
  }

  async refresh(): Promise<void> {
    // Событие SSE могло опередить HTTP-ответ на нашу запись. Сначала принять её снимок.
    if (this.pending) await this.writes;
    await this.read();
  }

  private async read(): Promise<void> {
    const version = ++this.version;
    let queue: MessageQueue;
    try {
      queue = await this.client.messageQueue(this.sessionId);
    } catch (err) {
      // До первого сообщения у чата может ещё не быть записи в журнале.
      if (!(err instanceof ServerError) || err.status !== 404 || this.sessionId === "_") throw err;
      queue = await this.client.messageQueue("_");
    }
    if (version === this.version) this.update(queue);
  }

  /** Даже два быстрых Enter не меняют порядок. Ответ старого GET не отменяет новый POST. */
  change(action: QueueAction): Promise<MessageQueue> {
    this.version++;
    this.pending++;
    const write = this.writes.then(async () => {
      try {
        const id =
          action.action === "mode" && this.snapshot.queue?.sessionId === "_" ? "_" : this.sessionId;
        const queue = await this.client.queueAction(id, action);
        this.version++;
        this.update(queue);
        return queue;
      } catch (err) {
        // Даже при HTTP 200 тело могло оборваться уже после приёма сообщения.
        const status = err instanceof ServerError ? err.status : undefined;
        if (action.action === "send" && (status === undefined || status < 400 || status >= 500))
          this.uncertain = action;
        await this.read().catch(() => {});
        throw err;
      } finally {
        this.pending--;
      }
    });
    this.writes = write.then(
      () => {},
      () => {},
    );
    return write;
  }

  /** /stream сообщает только ревизии. Не перезагружаем список на каждой дельте ответа. */
  async watch(
    signal: AbortSignal,
    onRun: (running: boolean, missed: boolean) => void,
    onAccess?: (value: string) => void,
  ): Promise<void> {
    if (!this.client.messageQueue) return;
    try {
      await this.refresh();
    } catch (err) {
      if (err instanceof ServerError && err.status === 404) return;
    }
    if (!this.client.stream || this.sessionId === "_") return;
    let revision = 0;
    let access: string | undefined;
    let reconnect = false;
    while (!signal.aborted) {
      try {
        for await (const event of this.client.stream(signal)) {
          if (signal.aborted) return;
          let row: SessionStatusRow | undefined;
          if (event.event === "snapshot") {
            row = event.sessions.find((item) => item.id === this.sessionId);
          } else if (event.event === "session_status" && event.session.id === this.sessionId) {
            row = event.session;
          } else if (event.event === "settings_changed") {
            await this.refresh();
            continue;
          } else if (event.event === "session_removed" && event.id === this.sessionId) {
            this.version++;
            this.runId = null;
            access = undefined;
            this.update(null, false);
            continue;
          } else continue;
          if (row?.access && row.access !== access) {
            access = row.access;
            onAccess?.(access);
          }
          const running =
            row?.status === "running" || row?.status === "waiting" || row?.status === "queued";
          // Два запуска подряд могут дать running → running без промежуточного idle.
          const runId = this.runId;
          const nextRun = running ? (row?.activeRunId ?? row?.noticeRunId) : row?.noticeRunId;
          if (nextRun && nextRun !== runId && (running || runId !== null)) this.runs++;
          this.runId = nextRun;
          // За время переподключения короткий ход может завершиться целиком.
          const missed =
            !running && !this.snapshot.running && runId !== null && !!nextRun && nextRun !== runId;
          if (running !== this.snapshot.running || (running && nextRun !== runId) || missed) {
            this.update(this.snapshot.queue, running);
            onRun(running, missed);
          }
          const next = row?.queueRevision ?? 0;
          if (
            next !== revision ||
            reconnect ||
            !this.snapshot.queue ||
            (row && this.snapshot.queue.sessionId === "_")
          ) {
            await this.refresh();
            revision = next;
            reconnect = false;
          }
        }
      } catch (err) {
        if (err instanceof ServerError && err.status === 404) return;
      }
      if (signal.aborted) return;
      reconnect = true;
      await realWatchTimers.sleep(2000, signal);
    }
  }
}
