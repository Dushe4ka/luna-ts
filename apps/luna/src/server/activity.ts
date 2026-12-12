import type { EventLog } from "@luna/core";
import type { AgentRun } from "@luna/protocol";

function active(run: AgentRun) {
  return run.status === "queued" || run.status === "running";
}

/** Живые команды отмены принадлежат только одному runtime, независимо от смены бандла. */
export class ActivityTracker {
  private readonly runs = new Map<string, AgentRun>();
  private readonly stops = new Map<string, () => void>();
  private disposed = false;

  constructor(
    private readonly sessionId: string,
    private readonly log: EventLog,
  ) {
    for (const row of log.activity(sessionId)) {
      // После аварийного выхода нет исполняющегося процесса, ожидающего отмены.
      const run: AgentRun = active(row) ? { ...row, status: "error", endedAt: Date.now() } : row;
      this.runs.set(run.id, run);
      if (run !== row) this.log.recordActivity(run);
    }
  }

  observe = (run: AgentRun, stop: () => void): void => {
    if (this.disposed || run.sessionId !== this.sessionId) return;
    const previous = this.runs.get(run.id);
    if (previous && !active(previous)) return;
    this.runs.set(run.id, { ...run });
    if (!active(run)) this.stops.delete(run.id);
    else if (!previous || this.stops.has(run.id)) this.stops.set(run.id, stop);
    this.log.recordActivity(run);
  };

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
    this.stops.clear();
    this.runs.clear();
  }
}
