import { expect, test } from "bun:test";
import { EventLog, toAbsPath } from "@luna/core";
import type { AgentRun } from "@luna/protocol";
import { ActivityTracker } from "../src/server/activity.ts";

test("отмена по id, повтор, восстановление и удаление сессии", () => {
  const log = new EventLog(":memory:");
  try {
    const sessionId = log.create(toAbsPath(process.cwd()));
    const tracker = new ActivityTracker(sessionId, log);
    const run: AgentRun = {
      sessionId,
      id: "one",
      parentId: null,
      childId: null,
      callId: "c",
      name: "demo",
      dynamic: false,
      background: false,
      status: "queued",
      createdAt: 1,
      startedAt: null,
      endedAt: null,
      maxSteps: 10,
      steps: 0,
    };
    let stopped = 0;
    const stop = () => {
      stopped++;
    };
    tracker.observe(run, stop);
    tracker.observe({ ...run, id: "two", status: "running", startedAt: 2 }, stop);
    tracker.observe({ ...run, id: "other", sessionId: "other" }, stop);
    expect(tracker.stop("other")).toBe(false);
    expect(tracker.stop("one")).toBe(true);
    tracker.observe({ ...run, status: "running", startedAt: 2 }, stop);
    expect(tracker.stop("one")).toBe(true);
    expect(stopped).toBe(1);
    tracker.observe({ ...run, status: "cancelled", endedAt: 3 }, stop);
    tracker.observe(run, stop);
    tracker.dispose();
    const restored = new ActivityTracker(sessionId, log);
    expect(restored.snapshot().map((r) => r.status)).toEqual(["cancelled", "error"]);
    expect(log.delete(sessionId)).toBe(true);
    log.recordActivity(run);
    expect(log.activity(sessionId)).toEqual([]);
  } finally {
    log.close();
  }
});
