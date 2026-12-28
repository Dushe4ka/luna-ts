import type { Database } from "bun:sqlite";
import type { AutomationUpdate } from "@luna/protocol";

export class AutomationEvents {
  private listeners = new Map<string, Set<() => void>>();
  constructor(private db: Database) {
    db.run(
      `CREATE TABLE IF NOT EXISTS automation_events(seq INTEGER PRIMARY KEY AUTOINCREMENT, sessionId TEXT NOT NULL, automationId TEXT NOT NULL, kind TEXT NOT NULL)`,
    );
    db.run(
      "CREATE INDEX IF NOT EXISTS automation_events_session ON automation_events(sessionId,seq)",
    );
    db.run(
      "CREATE TRIGGER IF NOT EXISTS automation_events_cleanup AFTER DELETE ON sessions BEGIN DELETE FROM automation_events WHERE sessionId=OLD.id; END",
    );
  }
  seq(sessionId: string) {
    return (
      this.db
        .query<{ seq: number }, [string]>(
          "SELECT COALESCE(MAX(seq),0) AS seq FROM automation_events WHERE sessionId=?",
        )
        .get(sessionId)?.seq ?? 0
    );
  }
  append(sessionId: string, automationId: string, kind: AutomationUpdate["kind"]) {
    this.db.run("INSERT INTO automation_events(sessionId,automationId,kind) VALUES(?,?,?)", [
      sessionId,
      automationId,
      kind,
    ]);
    this.db.run(
      "DELETE FROM automation_events WHERE sessionId=? AND seq < (SELECT seq FROM automation_events WHERE sessionId=? ORDER BY seq DESC LIMIT 1 OFFSET 255)",
      [sessionId, sessionId],
    );
    queueMicrotask(() => {
      for (const fn of this.listeners.get(sessionId) ?? []) fn();
    });
  }
  subscribe(sessionId: string, after: number, canRead: () => boolean, signal: AbortSignal) {
    const encoder = new TextEncoder();
    let cleanup = () => {};
    return new ReadableStream<Uint8Array>({
      start: (controller) => {
        let closed = false;
        const stop = () => {
          if (!closed) {
            closed = true;
            cleanup();
            controller.close();
          }
        };
        const send = (e: AutomationUpdate) => {
          after = e.seq;
          controller.enqueue(
            encoder.encode(`id: ${e.seq}\nevent: automation\ndata: ${JSON.stringify(e)}\n\n`),
          );
        };
        const flush = () => {
          if (closed) return;
          if (!canRead() || (controller.desiredSize ?? 0) < -256) {
            stop();
            return;
          }
          const seq = this.seq(sessionId);
          if (seq === after) return;
          const rows = this.db
            .query<AutomationUpdate, [string, number]>(
              "SELECT seq,automationId,kind FROM automation_events WHERE sessionId=? AND seq>? ORDER BY seq LIMIT 256",
            )
            .all(sessionId, after);
          if (after > seq || rows.length === 256 || after === 0)
            send({ seq, automationId: "all", kind: "reset" });
          else for (const row of rows) send(row);
        };
        const group = this.listeners.get(sessionId) ?? new Set();
        this.listeners.set(sessionId, group);
        group.add(flush);
        cleanup = () => {
          group.delete(flush);
          if (!group.size) this.listeners.delete(sessionId);
          signal.removeEventListener("abort", stop);
        };
        if (signal.aborted) {
          stop();
          return;
        }
        signal.addEventListener("abort", stop, { once: true });
        controller.enqueue(encoder.encode(": ready\n\n"));
        flush();
      },
      cancel: () => cleanup(),
    });
  }
}
