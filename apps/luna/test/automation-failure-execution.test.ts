import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { AutomationRunner, FakeProvider, toAbsPath } from "@luna/core";
import type { AutomationNode } from "@luna/protocol";
import { shutdown } from "../src/server/app.ts";
import { classifyFailure } from "../src/server/automation/failures.ts";
import { AutomationWorkspace } from "../src/server/automation/workspace.ts";
import { cleanup, makeApp, makeEnv, until } from "./support/server.ts";

let fake: FakeProvider;
let tmp: string, app: ReturnType<typeof makeApp>, id: string;
beforeEach(() => {
  const fixture = makeEnv();
  tmp = fixture.tmp;
  fake = new FakeProvider([
    FakeProvider.text(
      '[{"id":"manual","value":{"proposal":"проверить число"},"reason":"нет числа"}]',
    ),
  ]);
  app = makeApp(
    { ...fixture.env, LUNA_AUTOMATIONS_V1: "1", LUNA_PLUGIN_MODE: "online" },
    { wrap: () => fake },
  );
  id = app.state.log.create(toAbsPath(tmp), { meta: { access: "full" } });
});
afterEach(async () => {
  await shutdown(app);
  cleanup(tmp);
});

function node(nodeId: string, type: string, config: AutomationNode["config"] = {}): AutomationNode {
  return { nodeId, type, version: 1, config, inputs: {} };
}
function edge(from: string, to: string, port = "out") {
  return { from: { nodeId: from, port }, to: { nodeId: to, port: "in" } };
}
function start(
  config: AutomationNode["config"],
  type = "calculate",
  handlers = [node("handler", "template", { text: "исправлено" })],
  count = 1,
) {
  const service = app.state.automations;
  if (!service) throw Error("disabled");
  const content = {
    schemaVersion: 1 as const,
    settings: {},
    dependencies: [],
    permissions: [],
    graph: {
      nodes: [
        node("start", "manual"),
        node("action", type, config),
        node("normal", "template", { text: "OK" }),
        ...handlers,
      ],
      edges: [
        edge("start", "action"),
        edge("action", "normal"),
        ...handlers.map((n, i) => edge(handlers[i - 1]?.nodeId ?? "action", n.nodeId, "error")),
      ],
    },
  };
  const draft = service.save(id, {
    title: "Сбой",
    requestId: "draft",
    baseVersion: 0,
    expectedRevision: 0,
    expectedDraftRevision: 0,
    content,
  });
  const { automationId } = draft;
  service.publish(id, draft.draftId, {
    automationId,
    baseVersion: 0,
    requestId: "publish",
    expectedRevision: draft.definitionRevision,
    expectedDraftRevision: draft.revision,
    confirmed: true,
  });
  const run = service.action(id, automationId, {
    action: "run",
    expectedRevision: 2,
    requestId: "run",
    ...(count > 1
      ? { items: Array.from({ length: count }, (_, i) => ({ id: String(i), fields: {} })) }
      : {}),
  });
  if (!("runId" in run)) throw Error("no run");
  const { runId } = run;
  const execution = service.execution;
  const { runs } = execution;
  const commits = spyOn(execution.runner, "commitStep");
  function steps() {
    return app.state.log.automationStore((db) =>
      db
        .query<{ stepId: string }, [string]>(
          "SELECT stepId FROM automation_steps WHERE runId=? ORDER BY seq",
        )
        .all(runId)
        .map((s) => runs.step(runId, s.stepId)),
    );
  }
  async function result() {
    // The workspace may still be waiting for disk I/O after many event loop turns.
    await until(() => {
      const status = runs.run(runId)?.status;
      return status !== undefined && status !== "ready" && status !== "running";
    }, 3000);
    return { status: runs.run(runId)?.status, steps: steps(), calls: commits.mock.calls };
  }
  return { result, execution, runId };
}

for (const onError of ["smart", "branch"])
  test(`${onError} routes only the error path with safe metadata`, async () => {
    const { status, steps, calls } = await start({ onError, value: "private" }).result();
    expect(status).toBe("ok");
    expect(steps.map((s) => s?.nodeId)).toEqual(["start", "action", "handler"]);
    expect(calls[2]?.[0].step.input.fields.error).toMatchObject({
      code: "invalid_input",
      attempt: 1,
      itemId: "manual",
      nodeId: "action",
    });
    expect(JSON.stringify(calls[2]?.[0].step.input)).not.toContain("private");
  });
test("skip marks the item", async () => {
  const { status, steps } = await start({ onError: "skip" }).result();
  expect([status, steps.length, steps[1]?.status]).toEqual(["skipped", 2, "skipped"]);
});
for (const onError of ["ask", "ai"])
  test(`${onError} persists a decision without timer or unapproved inference`, async () => {
    const { result, execution, runId } = start({ onError });
    const { status, steps } = await result();
    expect(status).toBe("waiting");
    expect(execution.runs.wait(runId, steps[1]?.stepId ?? "")).toMatchObject({
      reason: "ask",
      wakeAt: null,
    });
    expect(steps[1]?.continuation?.data).toMatchObject({ code: "invalid_input" });
  });
test("a failed handler cannot spawn a fourth error branch", async () => {
  const { status, steps } = await start(
    {},
    "calculate",
    Array.from({ length: 4 }, (_, i) => node(`h${i}`, "calculate")),
  ).result();
  expect([status, steps.length]).toEqual(["failed", 5]);
});
test("stop does not dispatch the handler", async () => {
  const { status, steps, calls } = await start({ onError: "stop" }).result();
  expect([status, steps.length, calls[1]?.[1]]).toEqual([
    "failed",
    2,
    expect.objectContaining({ result: expect.objectContaining({ strategy: "stop" }) }),
  ]);
});
test("retry wakes twice, then routes persistent read failure", async () => {
  const apply = spyOn(AutomationWorkspace.prototype, "apply").mockRejectedValue(
    Object.assign(Error("private"), { code: "EBUSY", retryAfter: 5 }),
  );
  try {
    const { result, execution, runId } = start({ onError: "retry", path: "x.txt" }, "read", [
      node("handler", "notify", { text: "Ошибка чтения" }),
    ]);
    for (let attempt = 1; attempt < 3; attempt++) {
      const { status, steps } = await result();
      expect([status, steps[1]?.attempt]).toEqual(["waiting", attempt]);
      const wait = execution.runs.wait(runId, steps[1]?.stepId ?? "");
      if (!wait?.wakeAt) throw Error("missing timer");
      expect(wait.reason).toBe("retry");
      expect(wait.wakeAt - Date.now()).toBeGreaterThan(4000);
      const now = wait.wakeAt;
      const clock = new AutomationRunner(execution.runs, {
        now: () => now,
        authorize: (run) => run.runId === runId,
      });
      expect(clock.wake(wait)).toBe(true);
      execution.wakeReady();
    }
    const { status, steps } = await result();
    expect([status, steps[1]?.attempt, apply.mock.calls.length]).toEqual(["ok", 3, 3]);
  } finally {
    apply.mockRestore();
  }
});
test("unknown write never retries or starts an error handler", async () => {
  const apply = spyOn(AutomationWorkspace.prototype, "apply").mockRejectedValue(Error("timeout"));
  try {
    const { status, steps } = await start(
      { onError: "retry", path: "out.txt", text: "x" },
      "write",
    ).result();
    expect([status, steps.length, apply.mock.calls.length]).toEqual(["uncertain", 2, 1]);
    expect(steps[1]?.effectKey).toBeTruthy();
  } finally {
    apply.mockRestore();
  }
});
test("diagnosis uses only safe metadata and leaves the proposed change pending", async () => {
  const { result } = start({ onError: "ai", value: "private" }, "calculate", [
    node("help", "ai", {
      prompt: "Диагностика",
      maxTokens: 128,
      limits: { block: { tokens: 5000 } },
    }),
  ]);
  const { status, steps } = await result();
  expect(fake.requests).toHaveLength(1);
  expect(JSON.stringify(fake.requests)).not.toContain("private");
  expect(JSON.stringify(fake.requests)).toContain("invalid_input");
  expect(status).toBe("waiting");
  expect(steps[1]?.continuation?.data).toMatchObject({
    draft: "проверить число",
    explanation: "нет числа",
  });
});
test("a rejected write can wait for a decision after a version conflict", async () => {
  writeFileSync(join(tmp, "out.txt"), "old");
  const { status, steps } = await start({ path: "out.txt", text: "new" }, "write").result();
  expect([status, steps[1]?.effectKey]).toEqual(["waiting", null]);
  expect(steps[1]?.continuation?.data).toMatchObject({ code: "version_conflict" });
});

test("stop cancels queued siblings before they acquire a slot", async () => {
  const slots = spyOn(app.state.planner, "automationSlots").mockImplementation(
    (active) => 1 - active,
  );
  try {
    const { steps, status } = await start({ onError: "stop" }, "calculate", [], 3).result();
    expect(status).toBe("cancelled");
    expect(steps.filter((s) => s?.nodeId === "action").map((s) => s?.status)).toEqual([
      "failed",
      "cancelled",
      "cancelled",
    ]);
  } finally {
    slots.mockRestore();
  }
});

test("offline saves a timed retry with no exposure of the adapter exception", async () => {
  const apply = spyOn(AutomationWorkspace.prototype, "apply").mockRejectedValue(
    Object.assign(Error("private"), { code: "ENETDOWN" }),
  );
  try {
    const { result, runId, execution } = start({ path: "x.txt" }, "read");
    const { steps, status } = await result();
    expect(status).toBe("waiting");
    expect(steps[1]?.continuation?.data).toMatchObject({ code: "offline", strategy: "wait" });
    expect(JSON.stringify(steps[1]?.continuation)).not.toContain("private");
    expect(execution.runs.wait(runId, steps[1]?.stepId ?? "")?.wakeAt).toBeGreaterThan(Date.now());
  } finally {
    apply.mockRestore();
  }
});

test("unknown effect code takes precedence even if an adapter reports failed", async () => {
  const apply = spyOn(AutomationWorkspace.prototype, "apply").mockImplementation(
    async ({ step }) => ({
      status: "failed",
      failure: classifyFailure(
        { code: "unknown_effect" },
        { input: step.input, nodeId: step.nodeId, attempt: 1, safe: false },
      ),
    }),
  );
  try {
    const { status, steps } = await start(
      { onError: "skip", path: "out.txt", text: "x" },
      "write",
    ).result();
    expect(status).toBe("uncertain");
    const receipt = app.state.log.automationStore((db) =>
      db.query("SELECT state FROM automation_effects WHERE key=?").get(steps[1]?.effectKey ?? ""),
    );
    expect(receipt).toEqual({ state: "unknown" });
  } finally {
    apply.mockRestore();
  }
});
