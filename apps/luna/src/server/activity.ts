import type { EventLog, RunChat } from "@luna/core";
import type { AgentChat, AgentRun } from "@luna/protocol";

function active(run: AgentRun) {
  return run.status === "queued" || run.status === "running";
}

/** Живые команды отмены принадлежат только одному runtime, независимо от смены бандла. */
export class ActivityTracker {
  private readonly runs = new Map<string, AgentRun>();
  private readonly stops = new Map<string, () => void>();
  private readonly chats = new Map<string, RunChat>();
  private disposed = false;

  constructor(
    private readonly sessionId: string,
    private readonly log: EventLog,
    recover = true,
  ) {
    if (!recover) return;
    for (const row of log.activity(sessionId)) {
      // После аварийного выхода нет исполняющегося процесса, ожидающего отмены.
      const run: AgentRun = active(row) ? { ...row, status: "error", endedAt: Date.now() } : row;
      this.runs.set(run.id, run);
      if (run !== row) this.log.recordActivity(run);
    }
  }

  observe = (run: AgentRun, stop: () => void, chat?: RunChat): void => {
    if (this.disposed || run.sessionId !== this.sessionId) return;
    const previous = this.runs.get(run.id);
    if (previous && !active(previous)) return;
    this.runs.set(run.id, { ...run });
    if (!active(run)) {
      this.stops.delete(run.id);
      this.chats.delete(run.id);
    } else {
      if (!previous || this.stops.has(run.id)) this.stops.set(run.id, stop);
      if (chat) this.chats.set(run.id, chat);
    }
    // Частичные ответы видны при опросе без записи в SQLite на каждый токен.
    this.log.transaction(() => {
      this.log.recordActivity(run);
      if (chat) this.log.recordAgentChat(this.sessionId, run.id, chat.messages);
    });
  };

  chat(id: string, text?: string): AgentChat | null | "read_only" {
    if (!this.runs.has(id)) return null;
    const live = this.chats.get(id);
    const canSend = this.stops.has(id) && !!live?.canSend;
    if (text !== undefined) {
      if (!canSend || !live?.send(text)) return "read_only";
      this.log.recordAgentChat(this.sessionId, id, live.messages);
    }
    const messages =
      live?.messages.map(({ role, text }) => ({ role, text })) ??
      this.log.agentMessages(this.sessionId, id);
    return { messages, canSend };
  }

  snapshot(): AgentRun[] {
    return Array.from(this.runs.values(), (run) => ({ ...run }));
  }

  stop(id: string): boolean {
    if (this.disposed || !this.runs.has(id)) return false;
    const cancel = this.stops.get(id);
    this.stops.delete(id);
    cancel?.();
    return true;
  }

  dispose() {
    this.disposed = true;
    this.chats.clear();
    this.stops.clear();
    this.runs.clear();
  }
}
