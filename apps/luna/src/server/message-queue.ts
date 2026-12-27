import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { type ChannelJob, type RunInfo, toAbsPath } from "@luna/core";
import { type MessageQueue, QueueAction, type QueueItem } from "@luna/protocol";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { loadConfig } from "../config/config.ts";
import type { ServerState } from "./app.ts";
import { isChatSession, type SessionRuntime } from "./runtime.ts";
import { sessionThread } from "./session-threads.ts";
import { INTERRUPTED } from "./status.ts";
import { trustError } from "./trust.ts";
import { interruptPreparation, startQueued, validatePending } from "./turns.ts";

const changedContext =
  "Изменились настройки чата, модель или доступ. Проверьте очередь перед продолжением.";
const launchFailed = "Не удалось отправить сообщение. Проверьте чат и вложения.";
const interrupted = "Предыдущая задача остановлена.";
const failed = "Предыдущая задача завершилась с ошибкой.";

type LocalPayload = { body: Record<string, unknown>; stamp: string };

function stamp(runtime: SessionRuntime) {
  const cfg = runtime.config();
  return JSON.stringify([
    runtime.workdir,
    runtime.routeKey(cfg),
    runtime.binding()?.reviewId,
    runtime.state.access ?? cfg.access,
    cfg.offline,
    runtime.state.plan,
  ]);
}

function source(job: Pick<ChannelJob, "binding">): QueueItem["source"] {
  switch (job.binding) {
    case "local:desktop":
      return "desktop";
    case "local:orb":
      return "orb";
    case "local:tui":
      return "tui";
    default:
      return "telegram";
  }
}
function pendingItem(
  job: Pick<ChannelJob, "seq" | "now" | "binding" | "body" | "material_ids" | "extra_attachments">,
): QueueItem {
  const origin = source(job);
  const attachments =
    (job.extra_attachments ?? 0) + (job.material_ids ? JSON.parse(job.material_ids).length : 0);
  return { id: job.seq, content: job.body, source: origin, attachments, now: !!job.now };
}

/** A chat has one ordered inbox. The adapter which accepted a job owns its delivery. */
export class ChatQueue {
  private readonly store;
  private readonly launching = new Set<string>();
  private readonly wakeups = new Set<string>();
  private readonly cancelling = new WeakMap<RunInfo, number>();
  private readonly superseded = new Map<string, number>();
  private readonly claimed = new Map<string, number>();
  private readonly cancelledPreparation = new Set<string>();
  private stopped = false;
  constructor(private readonly state: ServerState) {
    this.store = state.log.channels();
  }
  start() {
    this.store.recoverLocal();
    for (const id of this.store.pendingSessions()) {
      if (this.state.runtimes.store.status(id)?.error === INTERRUPTED) {
        this.store.resetPriority(id);
        this.store.pauseQueue(id, interrupted);
      }
      this.wake(id);
    }
  }
  stop() {
    this.stopped = true;
    for (const id of this.launching) this.state.runtimes.peek(id)?.cancelPreparation();
  }
  private chat(id: string) {
    const info = this.state.log.info(id);
    if (
      !info ||
      !isChatSession(info) ||
      sessionThread(info)?.deletedAt !== undefined ||
      trustError(this.state.trustCheck, info.workdir)
    )
      throw new Error("queue_unavailable");
    return info;
  }
  snapshot(id: string): MessageQueue {
    if (id !== "_") this.chat(id);
    const reason = id === "_" ? null : this.store.pauseReason(id);
    return {
      sessionId: id,
      mode: this.store.queueMode(),
      paused: reason !== null,
      ...(reason ? { reason } : {}),
      items: id === "_" ? [] : this.store.pendingPreview(id).map(pendingItem),
    };
  }

  hasPending(id: string) {
    return this.launching.has(id) || this.store.hasPending(id);
  }
  cancelPreparing(id: string): boolean {
    if (this.launching.has(id)) this.cancelledPreparation.add(id);
    if (this.store.hasPending(id)) {
      this.store.resetPriority(id);
      this.store.pauseQueue(id, interrupted);
      this.state.status.queueChanged(id);
    }
    return this.launching.has(id);
  }

  /** Also works for an unloaded Telegram chat. Do not open an undo journal just to list the queue. */
  contextKey(id: string): string {
    const info = this.chat(id);
    const { workdir } = info;
    const cfg = loadConfig({ cli: { workdir }, env: this.state.env, cwd: workdir });
    const session =
      this.state.runtimes.peek(id)?.state ?? this.state.runtimes.store.load(id, workdir);
    return createHash("sha256")
      .update(
        JSON.stringify([
          workdir,
          info.meta.leadProfile,
          session.provider ?? cfg.provider,
          session.model ?? cfg.model,
          session.plan,
          session.access ?? cfg.access,
          cfg.offline,
          cfg.roles,
          cfg.customProviders,
          cfg.subagentsModels,
          this.state.env.OLLAMA_HOST,
          this.state.env.YANDEX_FOLDER_ID,
        ]),
      )
      .digest("hex");
  }

  canStart(id: string, seq: number, contextKey?: string | null) {
    if (this.stopped || this.launching.has(id) || this.state.runtimes.finishing.has(id))
      return false;
    const first = this.store.pendingKey(id);
    if (first?.seq !== seq || (!first.now && this.store.pauseReason(id) !== null)) return false;
    if (contextKey && contextKey !== this.contextKey(id)) {
      this.store.resetPriority(id);
      this.store.pauseQueue(id, changedContext);
      this.state.status.queueChanged(id);
      return false;
    }
    return true;
  }

  async act(id: string, input: QueueAction, allowed?: () => boolean): Promise<MessageQueue> {
    if (this.stopped || (allowed && !allowed())) throw new Error("queue_unavailable");
    if (input.action === "mode") {
      if (id !== "_") this.chat(id);
      this.store.setQueueMode(input.mode);
      this.state.status.publish({ event: "settings_changed" });
      if (id !== "_") this.state.status.queueChanged(id);
      return this.snapshot(id);
    }
    if (id === "_") throw new Error("queue_unavailable");
    const info = this.chat(id);
    switch (input.action) {
      case "send": {
        const { content, ...body } = input.body;
        if (
          typeof body.workdir !== "string" ||
          toAbsPath(resolve(body.workdir)) !== info.workdir ||
          typeof content !== "string" ||
          input.requestId.length > 256
        )
          throw new Error("bad_request");
        const runtime = await this.state.runtimes.get(id, info.workdir);
        this.chat(id);
        if (
          this.stopped ||
          (allowed && !allowed()) ||
          this.state.runtimes.peek(id) !== runtime ||
          ("expected_profile" in body &&
            body.expected_profile !== (runtime.binding()?.reviewId ?? null))
        )
          throw new Error("queue_changed");
        if (this.store.exists(`local:${input.source}`, JSON.stringify([id, input.requestId])))
          return this.snapshot(id);
        // Проверяем после ожидания runtime, но до записи и отмены текущего хода.
        if (!input.now && input.expectedMode && input.expectedMode !== this.store.queueMode())
          throw new Error("queue_changed");
        if (this.store.pendingPreview(id).length >= 64) throw new Error("queue_full");
        if (!validatePending(this.state, id, input.body)) throw new Error("bad_request");
        const seq = this.store.putLocal(
          id,
          input.source,
          input.requestId,
          content,
          JSON.stringify({ body, stamp: stamp(runtime) }),
        );
        if (seq !== null) this.accepted(id, seq, input.now, true, false);
        break;
      }
      case "pause":
        this.store.resetPriority(id);
        this.store.pauseQueue(id, "Очередь на паузе.");
        break;
      case "clear":
        for (const job of this.store.pendingPreview(id))
          this.store.setPending(id, job.seq, "remove");
        this.store.pauseQueue(id, null);
        break;
      case "resume":
        if (this.store.pauseReason(id) === changedContext) {
          const runtime = await this.state.runtimes.get(id, info.workdir);
          this.chat(id);
          if (
            this.stopped ||
            (allowed && !allowed()) ||
            this.store.pauseReason(id) !== changedContext
          )
            throw new Error("queue_changed");
          this.store.restampLocal(id, stamp(runtime));
          this.store.stampChannel(id, this.contextKey(id));
        }
        this.store.pauseQueue(id, null);
        break;
      case "now":
        this.prioritize(id, input.id);
        break;
      case "edit":
      case "remove": {
        const text = input.action === "edit" ? input.content : undefined;
        if (text !== undefined && !text.trim()) throw new Error("bad_request");
        if (!this.store.setPending(id, input.id, input.action, text))
          throw new Error("queue_changed");
        if (!this.store.hasPending(id)) this.store.pauseQueue(id, null);
        break;
      }
    }
    if (input.action === "remove" || input.action === "clear") this.state.channels.wakeQueue();
    if (input.action !== "send") this.changed(id);
    return this.snapshot(id);
  }
  accepted(id: string, seq: number, now = false, allowInterrupt = true, remote = true) {
    if (remote) this.store.stampChannel(id, this.contextKey(id), seq);
    if (allowInterrupt && (now || this.store.queueMode() === "interrupt"))
      this.prioritize(id, seq, remote);
    this.changed(id);
  }
  private prioritize(id: string, item: number, follow = false) {
    if (!this.store.setPending(id, item, follow ? "follow" : "now"))
      throw new Error("queue_changed");
    const seq = follow ? (this.store.pendingKey(id)?.seq ?? item) : item;
    const run = this.state.manager.get(id);
    // В afterTurn отмена уже завершилась, но finished() ещё предстоит
    // обработать причину остановки и сохранить приоритет нового запроса.
    if (run && this.state.runtimes.finishing.has(id)) {
      this.cancelling.set(run, seq);
      return;
    }
    if (run?.finished === null) {
      this.cancelling.set(run, seq);
      this.state.manager.cancel(id);
    } else {
      if (this.launching.has(id)) this.superseded.set(id, seq);
      this.state.channels.interruptTurn(id);
      const runtime = this.state.runtimes.peek(id);
      const stoppedBeforeStart = runtime && interruptPreparation(runtime);
      // У внешнего хода, прерванного до старта, не будет finished().
      if (stoppedBeforeStart && !this.launching.has(id)) this.pauseRemaining(id, seq, interrupted);
      if (runtime?.lock.locked) {
        // During local preparation there may be no RunInfo yet. Only interrupt
        // the run that held this lock, while this very request is still first.
        void runtime.lock.whenReleased().then(() => {
          if (this.stopped) return;
          const first = this.store.pendingKey(id);
          if (first?.seq !== seq || !first.now) return;
          const current = this.state.manager.get(id);
          if (!stoppedBeforeStart && current?.finished === null) {
            this.cancelling.set(current, seq);
            this.state.manager.cancel(id);
          }
          this.wake(id);
        });
      }
    }
  }

  changed(id: string, error = false) {
    if (this.stopped) return;
    if (error && this.store.hasPending(id)) this.store.pauseQueue(id, failed);
    this.state.status.queueChanged(id);
    this.wake(id);
  }
  finished(info: RunInfo) {
    const id = info.sessionId;
    const requested = this.cancelling.get(info);
    this.cancelling.delete(info);
    const claim = this.claimed.get(id);
    if (claim !== undefined) {
      this.claimed.delete(id);
      this.store.settleLocal(claim, info.status === "done" ? "sent" : "interrupted");
    }
    if (this.stopped) {
      if (this.store.hasPending(id)) this.store.pauseQueue(id, interrupted);
      return;
    }
    if (!this.store.hasPending(id)) return;
    if (info.status === "failed" || info.status === "cancelled") {
      this.pauseRemaining(id, requested, info.status === "failed" ? failed : interrupted);
      this.state.status.queueChanged(id);
    }
    this.wake(id);
  }

  private pauseRemaining(id: string, requested: number | undefined, reason: string) {
    const pending = this.store.pendingPreview(id);
    if (!pending.length) return;
    // Во время afterTurn первый запрос серии можно снять с любого клиента.
    // Остальные now того же канала сохраняют приоритет. Явная пауза сбрасывает now.
    const head = pending[0];
    const selected =
      head?.now &&
      requested !== undefined &&
      (head.seq === requested || (head.seq > requested && source(head) === "telegram"));
    if (!selected) this.store.resetPriority(id);
    if (!selected || pending.some((item) => !item.now)) this.store.pauseQueue(id, reason);
  }

  /** Coalesce notifications; no interval, no worker or socket per idle conversation. */
  wake(id: string) {
    if (this.stopped || this.wakeups.has(id)) return;
    this.wakeups.add(id);
    const job = Promise.resolve()
      .then(async () => {
        this.wakeups.delete(id);
        await this.pump(id);
      })
      .catch(() => {
        if (!this.stopped && this.store.hasPending(id)) {
          this.store.resetPriority(id);
          this.store.pauseQueue(id, launchFailed);
          this.state.status.queueChanged(id);
        }
      })
      .finally(() => this.state.finishing.delete(job));
    this.state.finishing.add(job);
  }
  private async pump(id: string) {
    const state = this.state;
    if (
      this.stopped ||
      this.launching.has(id) ||
      state.runtimes.running(id) ||
      state.runtimes.finishing.has(id) ||
      state.planner.reserved(id)
    )
      return;
    const first = this.store.pendingKey(id);
    if (!first || (!first.now && this.store.pauseReason(id) !== null)) return;
    if (source(first) === "telegram") {
      state.channels.wakeQueue();
      return;
    }
    if (state.channels.waitForTurn(id)) return;
    const info = this.chat(id);
    const runtime = await state.runtimes.get(id, info.workdir);
    if (
      !this.canStart(id, first.seq) ||
      state.runtimes.running(id) ||
      state.runtimes.finishing.has(id) ||
      state.planner.reserved(id)
    )
      return;
    if (runtime.lock.locked) {
      await runtime.lock.whenReleased();
      this.wake(id);
      return;
    }
    // Re-read after the await. A pending message may just have been edited on another device.
    const job = this.store.pendingHead(id);
    if (!job || job.seq !== first.seq) return;
    this.chat(id);
    const payload = JSON.parse(job.control ?? "") as LocalPayload;
    if (stamp(runtime) !== payload.stamp) {
      this.store.resetPriority(id);
      this.store.pauseQueue(id, changedContext);
      state.status.queueChanged(id);
      return;
    }
    if (!this.store.claimLocal(job.seq)) return;
    this.launching.add(id);
    this.claimed.set(id, job.seq);
    let sent = false;
    try {
      sent = await startQueued(state, id, { ...payload.body, content: job.body }, () => {
        if (
          this.stopped ||
          this.cancelledPreparation.has(id) ||
          this.superseded.has(id) ||
          state.runtimes.peek(id) !== runtime
        )
          return false;
        this.chat(id);
        return stamp(runtime) === payload.stamp;
      });
    } finally {
      const cancelled = this.cancelledPreparation.delete(id);
      const urgent = this.superseded.get(id);
      this.superseded.delete(id);
      this.launching.delete(id);
      if (!sent) {
        this.claimed.delete(id);
        this.store.settleLocal(job.seq, urgent || cancelled ? "interrupted" : "queued");
        if (urgent || cancelled) this.pauseRemaining(id, urgent, interrupted);
        else if (this.store.hasPending(id)) {
          this.store.resetPriority(id);
          this.store.pauseQueue(id, this.stopped ? interrupted : launchFailed);
        }
      } else if (!this.store.hasPending(id)) this.store.pauseQueue(id, null);
      if (!this.stopped) state.status.queueChanged(id);
      if (sent || urgent) this.wake(id);
    }
  }
}

export function queueRoutes(app: Hono, state: ServerState) {
  app.get("/sessions/:id/queue", (c) => {
    try {
      return c.json(state.messageQueue.snapshot(c.req.param("id")));
    } catch {
      return c.json({ error: "queue_unavailable" }, 404);
    }
  });
  app.post("/sessions/:id/queue", bodyLimit({ maxSize: 32 * 1024 * 1024 }), async (c) => {
    const input = QueueAction.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: "bad_request" }, 400);
    try {
      return c.json(await state.messageQueue.act(c.req.param("id"), input.data));
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      if (code === "bad_request") return c.json({ error: code }, 400);
      return c.json({ error: code === "queue_full" ? code : "queue_changed" }, 409);
    }
  });
}
