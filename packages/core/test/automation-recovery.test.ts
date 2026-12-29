import type { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AutomationRunner,
  type AutomationRunnerOptions,
  type Continuation,
  type Lease,
  type Outcome,
  type Step,
} from "../src/automation/runner.ts";
import { toAbsPath } from "../src/platform/paths.ts";
import { AutomationRuns } from "../src/store/automation-runs.ts";
import { EventLog } from "../src/store/eventlog.ts";
import { openSqlite } from "../src/store/sqlite.ts";

const dir = () => mkdtempSync(join(tmpdir(), "luna-recovery-"));
const databases = new Set<Database>();
let directory: string | undefined;
let now = 100;

function open(
  path = ":memory:",
  authorize: AutomationRunnerOptions["authorize"] = () => true,
  maxRuns = 3,
) {
  const db = openSqlite(path, { wal: true });
  databases.add(db);
  const runs = new AutomationRuns(db);
  const runner = new AutomationRunner(runs, { now: () => now, leaseMs: 10, authorize, maxRuns });
  return { db, runs, runner };
}

afterEach(() => {
  for (const db of databases) db.close();
  databases.clear();
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
  now = 100;
});

const run = {
  runId: "r",
  automationId: "flow",
  version: 4,
  grantId: "grant-4",
  grantRevision: 2,
  sessionId: "chat",
  trigger: { nodeId: "manual", type: "manual" as const },
};
function step(id: string): Step {
  return { stepId: id, nodeId: "read", input: { id, fields: { title: `Документ ${id}` } } };
}

function claim(runner: AutomationRunner, worker = "worker"): Lease {
  const lease = runner.claim(now, worker);
  if (!lease) throw new Error("Нет готового шага");
  return lease;
}

test("после 346/500 восстановление отвергает старое поколение того же владельца", () => {
  directory = dir();
  const path = join(directory, "runs.db");
  const first = open(path);
  const items = Array.from({ length: 500 }, (_, i) => step(String(i + 1)));
  first.runner.start(run, items);
  for (let i = 0; i < 346; i++) {
    const lease = claim(first.runner);
    expect(first.runner.commitStep(lease, { status: "succeeded", result: i + 1 })).toBe(true);
  }
  const stale = claim(first.runner);
  expect(stale.step.input.id).toBe("347");
  first.db.close();
  databases.delete(first.db);

  const { runner, runs } = open(path);
  now = stale.expiresAt;
  expect(runner.recover(now)).toEqual({ requeued: 1, uncertain: 0 });
  expect(runner.recover(now)).toEqual({ requeued: 0, uncertain: 0 });
  const current = claim(runner);
  expect(current.step.input).toEqual({ id: "347", fields: { title: "Документ 347" } });
  expect(current.generation).toBeGreaterThan(stale.generation);
  const staleAccepted = runner.commitStep(stale, {
    status: "succeeded",
    next: [step("duplicate")],
  });
  const resumed = [current.step.input.id];
  expect(runner.commitStep(current, { status: "succeeded" })).toBe(true);
  for (let lease = runner.claim(now, "worker"); lease; lease = runner.claim(now, "worker")) {
    resumed.push(lease.step.input.id);
    expect(runner.commitStep(lease, { status: "succeeded" })).toBe(true);
  }
  const currentCount = runs.run("r")?.succeeded;
  expect([resumed.length, staleAccepted, currentCount]).toEqual([154, false, 500]);
  expect(new Set(resumed).size).toBe(154);
  expect(runs.step("r", "346")?.result).toBe(346);
  expect(runs.run("r")).toMatchObject({ ...run, status: "ok", total: 500, started: 500 });
});

test("две очереди делят слот запуска, ветви резервируются независимо и фиксируются ровно раз", () => {
  directory = dir();
  const path = join(directory, "shared.db");
  const a = open(path, undefined, 1);
  const b = open(path, undefined, 1);
  expect(a.runner.start(run, [step("root")])).toBe(true);
  expect(b.runner.start({ ...run, version: 5 }, [step("other")])).toBe(false);
  const parent = claim(a.runner);
  expect(b.runner.claim(now, "b")).toBeNull();
  const left = { ...step("L"), branch: "left", iterationPath: [3, 2], state: { index: 7 } };
  const right = { ...step("R"), branch: "right" };
  expect(a.runner.commitStep(parent, { status: "succeeded", next: [left, right] })).toBe(true);
  expect(b.runner.commitStep(parent, { status: "failed" })).toBe(false);
  const one = claim(a.runner);
  expect(one.run.version).toBe(4);
  expect(one.step).toMatchObject(left);
  b.runner.start({ ...run, runId: "other" }, [step("L")]);
  const two = claim(b.runner, "b");
  expect(two.step).toMatchObject(right);
  expect(b.runner.claim(now, "b")).toBeNull();
  expect(b.runner.commitStep(two, { status: "failed", result: { code: "unreadable" } })).toBe(true);
  expect(a.runs.run("r")?.status).toBe("running");
  expect(b.runner.claim(now, "b")).toBeNull();
  expect(a.runner.commitStep(one, { status: "succeeded" })).toBe(true);
  expect(b.runs.run("r")).toMatchObject({
    status: "partial",
    finishedAt: 100,
    succeeded: 2,
    failed: 1,
  });
  expect(claim(b.runner).runId).toBe("other");
});

test("сбой вставки последней ветви откатывает результат, счётчики и первую ветвь", () => {
  const { db, runner, runs } = open();
  runner.start(run, [step("a")]);
  const lease = claim(runner);
  db.run(`CREATE TRIGGER fail_child BEFORE INSERT ON automation_steps WHEN NEW.stepId='c'
    BEGIN SELECT RAISE(ABORT,'child'); END`);
  const result = { status: "succeeded", result: 17, next: [step("b"), step("c")] } as const;
  expect(() => runner.commitStep(lease, result)).toThrow("child");
  expect(runs.step("r", "b")).toBeNull();
  expect(runs.step("r", "a")).toMatchObject({ status: "running", result: null });
  expect(runs.run("r")).toMatchObject({ total: 1, succeeded: 0 });
  db.run("DROP TRIGGER fail_child");
  expect(runner.commitStep(lease, result)).toBe(true);
  expect(runs.run("r")).toMatchObject({ total: 3, succeeded: 1 });
});

test("владелец продлевает только действующую аренду, просроченный ответ не ждёт recover", () => {
  const { runner, runs } = open();
  runner.start(run, [step("a")]);
  const lease = claim(runner);
  now = 105;
  expect(runner.renew({ ...lease, worker: "wrong" })).toBeNull();
  expect(runner.renew(lease)).toBe(115);
  expect(runs.nextExpiry()).toBe(115);
  expect(runner.recover(110).requeued).toBe(0);
  now = 115;
  expect(runner.renew(lease)).toBeNull();
  expect(runner.commitStep({ ...lease, expiresAt: 999 }, { status: "succeeded" })).toBe(false);
  expect(runner.recover(now).requeued).toBe(1);
  expect(runs.nextExpiry()).toBeNull();
});

test("отозванная версия останавливается, не блокируя следующий запуск", () => {
  let valid = true;
  const { runner, runs } = open(":memory:", (ref) => valid || ref.version === 5);
  runner.start(run, [step("a")]);
  runner.start({ ...run, runId: "allowed", version: 5 }, [step("b")]);
  valid = false;
  expect(claim(runner).runId).toBe("allowed");
  expect(runs.run("r")?.status).toBe("paused");
  expect(runner.resume("r")).toBe(false);
  valid = true;
  expect(runner.resume("r")).toBe(true);
  const active = claim(runner);
  valid = false;
  expect(runner.commitStep(active, { status: "succeeded" })).toBe(false);
});

test("пауза сохраняет текущий результат и отдаёт слот, новый шаг ждёт продолжения", () => {
  const { runner, runs } = open(":memory:", undefined, 1);
  runner.start(run, [step("a")]);
  const lease = claim(runner);
  runner.start({ ...run, runId: "s" }, [step("b")]);
  expect(runner.pause("r")).toBe(true);
  expect(runner.renew(lease)).toBeNull();
  const other = claim(runner);
  expect(other.runId).toBe("s");
  expect(runner.resume("r")).toBe(false);
  expect(runs.run("r")?.status).toBe("paused");
  expect(runner.commitStep(lease, { status: "succeeded", next: [step("c")] })).toBe(true);
  expect(runs.run("r")?.status).toBe("paused");
  runner.commitStep(other, { status: "skipped" });
  expect(runner.claim(now, "w")).toBeNull();
  expect(runner.resume("r")).toBe(true);
  const tail = claim(runner);
  expect(tail.stepId).toBe("c");
  runner.commitStep(tail, { status: "failed" });
  expect(runs.run("r")?.status).toBe("failed");
  expect(runner.pause("r")).toBe(false);
  expect(runs.run("s")?.status).toBe("skipped");
});

test("ожидание потомка переживает два открытия без отмены или повторной выдачи", () => {
  directory = dir();
  const path = join(directory, "child.db");
  const first = open(path, undefined, 1);
  first.runner.start(run, [step("agent")]);
  const lease = claim(first.runner);
  const continuation: Continuation = {
    data: { history: ["read", "write"] },
    batch: {
      parentPath: ["root", "child"],
      sessionId: "leaf",
      scope: { grantRevision: 2 },
      number: 3,
      calls: [
        { id: "first", fingerprint: "A", status: "confirmed", receipt: "ok-1", result: 7 },
        { id: "second", fingerprint: "B", status: "waiting", parameters: { file: "doc-ref" } },
        { id: "third", fingerprint: "C", status: "pending" },
      ],
    },
  };
  expect(
    first.runner.commitStep(lease, { status: "waiting", reason: "approval", continuation }),
  ).toBe(true);
  expect(lease.signal.aborted).toBe(false);
  expect(first.runs.nextExpiry()).toBeNull();
  first.runner.start({ ...run, runId: "other" }, [step("x")]);
  const other = claim(first.runner);
  expect(other.runId).toBe("other");
  first.runner.commitStep(other, { status: "succeeded" });
  first.db.close();
  databases.delete(first.db);
  const revoked = open(path, () => false);
  expect(revoked.runs.run("r")).toMatchObject({ status: "waiting", finishedAt: null });
  expect(revoked.runs.wait("r", "agent")).toMatchObject({
    reason: "approval",
    wakeAt: null,
    generation: 1,
  });
  expect(revoked.runner.wake(lease)).toBe(false);
  expect(revoked.runner.claim(now, "other")).toBeNull();
  revoked.db.close();
  databases.delete(revoked.db);
  const { runner, runs } = open(path);
  expect(runner.wake(lease)).toBe(true);
  expect(runner.wake(lease)).toBe(false);
  const next = claim(runner);
  expect(next.step.continuation).toEqual(continuation);
  expect(next.step.attempt).toBe(1);
  expect(runs.wait("r", "agent")).toBeNull();
  expect(runner.checkpoint(lease, { data: "stale" })).toBe(false);
  expect(runner.checkpoint(next, { ...continuation, data: "checked" })).toBe(true);
  now = next.expiresAt;
  runner.recover(now);
  const resumed = claim(runner);
  expect(resumed.step.continuation).toEqual({ ...continuation, data: "checked" });
  expect(runner.commitStep(resumed, { status: "waiting", reason: "approval", continuation })).toBe(
    true,
  );
  expect(runner.wake(lease)).toBe(false);
});

test("срок ожидания не будит паузу и не допускает четвёртой попытки", () => {
  const { runner, runs } = open();
  runner.start(run, [step("a")]);
  for (let attempt = 1; attempt <= 3; attempt++) {
    const lease = claim(runner);
    expect(lease.step.attempt).toBe(attempt);
    const wait = {
      status: "waiting",
      reason: "retry",
      wakeAt: now + 15,
      continuation: { data: attempt },
    } as const;
    if (attempt === 3) {
      expect(runner.commitStep(lease, wait)).toBe(false);
      expect(runner.commitStep(lease, { status: "failed" })).toBe(true);
      break;
    }
    expect(runner.commitStep(lease, wait)).toBe(true);
    expect(runner.wake(lease)).toBe(false);
    now += 15;
    runner.pause("r");
    expect(runs.due(now, 5)).toEqual([]);
    expect(runner.wake(lease)).toBe(false);
    runner.resume("r");
    expect(runs.due(now, 5)).toEqual([
      { runId: "r", stepId: "a", generation: attempt, reason: "retry", wakeAt: now },
    ]);
    expect(runner.wake(lease)).toBe(true);
  }
  expect(runs.run("r")).toMatchObject({ status: "failed", started: 1 });
});

test("отмена прерывает активный шаг и снимает ожидание, сохраняя принятый результат", () => {
  const { runner, runs } = open();
  runner.start(run, ["done", "wait", "active", "ready"].map(step));
  runner.commitStep(claim(runner), { status: "succeeded", result: 42 });
  const waiting = claim(runner);
  runner.commitStep(waiting, {
    status: "waiting",
    reason: "delay",
    wakeAt: 110,
    continuation: { data: 1 },
  });
  const active = claim(runner);
  expect(runner.cancel("r")).toBe(true);
  expect(active.signal.aborted).toBe(true);
  expect(waiting.signal.aborted).toBe(false);
  expect(runner.cancel("r")).toBe(false);
  expect(runner.commitStep(active, { status: "succeeded" })).toBe(false);
  expect(runs.step("r", "done")?.result).toBe(42);
  for (const id of ["active", "wait", "ready"])
    expect(runs.step("r", id)?.status).toBe("cancelled");
  expect(runs.wait("r", "wait")).toBeNull();
  expect(runner.wake(waiting)).toBe(false);
  expect(runner.recover(110)).toEqual({ requeued: 0, uncertain: 0 });
  expect(runs.run("r")).toMatchObject({ status: "cancelled", finishedAt: 100 });
  expect(runner.claim(now, "w")).toBeNull();
});

test("потеря аренды отделяет вычисление от начатого эффекта и требует явной сверки", () => {
  const { runner, runs } = open();
  runner.start(run, [step("send"), step("safe")]);
  const send = claim(runner);
  const safe = claim(runner);
  expect(runner.beginEffect(send, "receipt-key")).toBe(true);
  expect(runner.beginEffect(send, "different")).toBe(false);
  expect(
    runner.commitStep(send, { status: "waiting", reason: "retry", continuation: { data: null } }),
  ).toBe(false);
  now = safe.expiresAt;
  expect(runner.isCurrent(send)).toBe(false);
  expect(runner.beginEffect(safe, "expired")).toBe(false);
  expect(runner.recover(now)).toEqual({ requeued: 1, uncertain: 1 });
  expect(runner.recover(now)).toEqual({ requeued: 0, uncertain: 0 });
  expect(runs.step("r", "send")).toMatchObject({ status: "uncertain", effectKey: "receipt-key" });
  expect(runner.commitStep(send, { status: "succeeded", next: [step("late")] })).toBe(false);
  const resumed = claim(runner);
  expect(resumed.stepId).toBe("safe");
  runner.commitStep(resumed, { status: "succeeded" });
  expect(runs.run("r")?.status).toBe("uncertain");
  expect(runner.claim(now, "w")).toBeNull();
  const confirmed = { status: "succeeded", next: [step("confirmed")] } as const;
  expect(runner.resolveUncertain(send, "wrong", confirmed)).toBe(false);
  expect(runner.resolveUncertain(send, "receipt-key", confirmed)).toBe(true);
  expect(runner.resolveUncertain(send, "receipt-key", confirmed)).toBe(false);
  expect(claim(runner).stepId).toBe("confirmed");
});

test("отмена после выхода сохраняет неопределённость и блокирует продолжение", () => {
  const { runner, runs } = open();
  runner.start(run, [step("send")]);
  const lease = claim(runner);
  expect(runner.beginEffect(lease, "key")).toBe(true);
  runner.cancel("r");
  expect(lease.signal.aborted).toBe(true);
  expect(runs.step("r", "send")).toMatchObject({ status: "uncertain", effectKey: "key" });
  expect(runner.resolveUncertain(lease, "key", { status: "succeeded", next: [step("late")] })).toBe(
    false,
  );
  expect(runner.claim(now, "w")).toBeNull();
});

test("действие требует активной версии, прав и отдельной фиксации до отправки", () => {
  let valid = true;
  const { db, runner } = open(":memory:", () => valid);
  runner.start(run, [step("send")]);
  const lease = claim(runner);
  expect(db.transaction(() => runner.beginEffect(lease, "key"))()).toBe(false);
  runner.pause("r");
  expect(runner.beginEffect(lease, "key")).toBe(false);
  runner.resume("r");
  valid = false;
  expect(runner.isCurrent(lease)).toBe(false);
  expect(runner.beginEffect(lease, "key")).toBe(false);
  valid = true;
  expect(runner.beginEffect(lease, "key")).toBe(true);
  expect(runner.isCurrent(lease)).toBe(true);
  expect(runner.commitStep(lease, { status: "uncertain" })).toBe(true);
  expect(runner.claim(now, "w")).toBeNull();
});

test("SQLITE_FULL при записи результата останавливает приём и даже уже выданный новый эффект", () => {
  const { db, runner, runs } = open();
  runner.start(run, [step("read"), step("send"), step("third")]);
  const read = claim(runner);
  const send = claim(runner);
  db.run("PRAGMA max_page_count=1");
  const result = { status: "succeeded", result: "x".repeat(256 * 1024) } as const;
  expect(() => runner.commitStep(read, result)).toThrow(/full/i);
  expect(runs.step("r", "read")?.status).toBe("running");
  expect(runner.beginEffect(send, "key")).toBe(false);
  expect(runner.start({ ...run, runId: "new" }, [step("new")])).toBe(false);
  expect(runner.claim(now, "w")).toBeNull();
  db.run("PRAGMA max_page_count=10000");
  expect(runner.commitStep(read, result)).toBe(true);
  // Приём отдельно включает сервер, подтвердивший наличие места для последующих записей.
  expect(runner.beginEffect(send, "key")).toBe(false);
  runs.resumeAfterSpaceCheck();
  expect(runner.beginEffect(send, "key")).toBe(true);
  expect(claim(runner).stepId).toBe("third");
});

test("отложенная ошибка COMMIT оставляет владельцу исходную аренду и ни одного потомка", () => {
  const { db, runner, runs } = open();
  runner.start(run, [step("a")]);
  const lease = claim(runner);
  db.run(`PRAGMA foreign_keys=ON;
    CREATE TABLE parents(id INTEGER PRIMARY KEY);
    CREATE TABLE children(id INTEGER REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER fail_commit AFTER INSERT ON automation_steps
    BEGIN INSERT INTO children VALUES(1); END;`);
  const outcome = { status: "succeeded", result: 25, next: [step("b")] } as const;
  expect(() => runner.commitStep(lease, outcome)).toThrow(/foreign key/i);
  expect(db.inTransaction).toBe(false);
  expect(runs.step("r", "b")).toBeNull();
  expect(runs.step("r", "a")).toMatchObject({ status: "running", result: null });
  expect(runs.run("r")).toMatchObject({ total: 1, succeeded: 0 });
  db.run("DROP TRIGGER fail_commit");
  expect(runner.commitStep(lease, outcome)).toBe(true);
});

test("последняя из двух ветвей создаёт единственное продолжение в транзакции результата", () => {
  directory = dir();
  const path = join(directory, "fan-in.db");
  const a = open(path);
  const b = open(path);
  a.runner.start(run, [step("a"), step("b")]);
  const first = claim(a.runner);
  const second = claim(b.runner);
  const outcome = (result: number): Outcome => ({
    status: "succeeded",
    result,
    next: (read) => {
      const left = read("a");
      const right = read("b");
      if (left?.status !== "succeeded" || right?.status !== "succeeded") return [];
      return [{ ...step("join"), state: [left.result, right.result] }];
    },
  });
  expect(b.runner.commitStep(second, outcome(2))).toBe(true);
  expect(a.runner.claim(now, "early")).toBeNull();
  expect(a.runner.commitStep(first, outcome(1))).toBe(true);
  expect(b.runner.commitStep(second, outcome(3))).toBe(false);
  expect(claim(b.runner).step).toMatchObject({ stepId: "join", state: [1, 2] });
  expect(a.runner.claim(now, "duplicate")).toBeNull();
});

test("откат EventLog не оставляет шагов, удаление сессии очищает только её запуски", () => {
  const log = new EventLog(":memory:");
  try {
    log.create(toAbsPath(tmpdir()), { id: "chat" });
    log.create(toAbsPath(tmpdir()), { id: "other" });
    const runs = log.automationStore((db) => new AutomationRuns(db));
    const runner = new AutomationRunner(runs, { now: () => now, authorize: () => true });
    expect(() =>
      log.transaction(() => {
        runner.start(run, [step("orphan")]);
        throw new Error("rollback");
      }),
    ).toThrow("rollback");
    expect(runs.run("r")).toBeNull();
    expect(runs.step("r", "orphan")).toBeNull();
    runner.start(run, [step("wait"), step("next")]);
    runner.commitStep(claim(runner), {
      status: "waiting",
      reason: "delay",
      wakeAt: 150,
      continuation: { data: null },
    });
    runner.start({ ...run, runId: "s", sessionId: "other" }, [step("safe")]);
    log.delete("chat");
    expect(runs.run("r")).toBeNull();
    expect(runs.step("r", "next")).toBeNull();
    expect(runs.wait("r", "wait")).toBeNull();
    expect(claim(runner).runId).toBe("s");
  } finally {
    log.close();
  }
});

test("перед ожиданием следующего вызова подтверждённый эффект и его квитанция фиксируются вместе", () => {
  const { runner, runs } = open();
  runner.start(run, [step("agent")]);
  const lease = claim(runner);
  const continuation: Continuation = {
    data: null,
    batch: {
      parentPath: ["root"],
      sessionId: "child",
      number: 1,
      scope: "read",
      calls: [
        { id: "one", fingerprint: "A", status: "confirmed", receipt: "receipt-1", result: "ok" },
        { id: "two", fingerprint: "B", status: "waiting" },
      ],
    },
  };
  expect(runner.beginEffect(lease, "effect-1")).toBe(true);
  expect(runner.checkpoint(lease, continuation, "wrong-key")).toBe(false);
  expect(runner.checkpoint(lease, continuation, "effect-1")).toBe(true);
  expect(runner.commitStep(lease, { status: "waiting", reason: "approval", continuation })).toBe(
    true,
  );
  expect(runs.step("r", "agent")?.continuation?.batch?.calls[0]?.receipt).toBe("receipt-1");
  expect(runner.wake(lease)).toBe(true);
  expect(runner.beginEffect(claim(runner), "effect-2")).toBe(true);
});

test("пачка с повторяющимся ID или неучтённым вызовом не становится безопасным ожиданием", () => {
  const { runner, runs } = open();
  runner.start(run, [step("agent")]);
  const lease = claim(runner);
  const call = { id: "id", fingerprint: "tool", status: "pending" } as const;
  const batch = { parentPath: [], sessionId: "s", number: 1, scope: "child" };
  expect(runner.checkpoint(lease, { data: null, batch: { ...batch, calls: [call, call] } })).toBe(
    false,
  );
  expect(
    runner.commitStep(lease, {
      status: "waiting",
      reason: "delay",
      continuation: { data: null, batch: { ...batch, calls: [{ ...call, status: "submitted" }] } },
    }),
  ).toBe(false);
  expect(runs.step("r", "agent")?.status).toBe("running");
});

test("некорректное время не снимает защиту просроченной аренды", () => {
  const { runner } = open();
  runner.start(run, [step("a")]);
  expect(() => runner.claim(Number.POSITIVE_INFINITY, "w")).toThrow();
  const lease = claim(runner);
  now = Number.NaN;
  expect(runner.beginEffect(lease, "key")).toBe(false);
  expect(runner.commitStep(lease, { status: "succeeded" })).toBe(false);
});

test("при более новом формате контрольной точки старый исполнитель не принимает работу", () => {
  const { db, runner, runs } = open();
  runner.start(run, [step("a")]);
  db.run("UPDATE automation_runs SET schemaVersion=2");
  expect(() => runner.claim(now, "w")).toThrow(/формат/i);
  expect(() => new AutomationRuns(db)).toThrow(/формат/i);
  expect(runs.step("r", "a")?.status).toBe("ready");
});

test("отмена и восстановление сигнализируют владельцу через общую БД сервера", () => {
  const { runner, db } = open();
  const control = new AutomationRunner(new AutomationRuns(db), {
    now: () => now,
    authorize: () => true,
  });
  runner.start(run, [step("a")]);
  const old = claim(runner);
  now = old.expiresAt;
  control.recover(now);
  expect(old.signal.aborted).toBe(true);
  const current = claim(runner);
  expect(control.cancel("r")).toBe(true);
  expect(current.signal.aborted).toBe(true);
});

test("ожидание таймера принимает продолжение v1 без дочерней пачки, будущий формат отклоняется", () => {
  const { runner } = open();
  runner.start(run, [step("delay")]);
  const lease = claim(runner);
  const delay = { status: "waiting", reason: "delay", wakeAt: 125 } as const;
  const unknown = JSON.parse('{"schemaVersion":2,"data":null}');
  expect(runner.commitStep(lease, { ...delay, continuation: unknown })).toBe(false);
  expect(
    runner.commitStep(lease, { ...delay, continuation: { schemaVersion: 1, data: null } }),
  ).toBe(true);
  now = 125;
  expect(runner.wake(lease)).toBe(true);
  expect(claim(runner).step.continuation).toEqual({ schemaVersion: 1, data: null });
});
test("an uncommitted transaction cannot hand out a lease", () => {
  const { db, runner } = open();
  runner.start(run, [step("first")]);
  expect(db.transaction(() => runner.claim(now, "same"))()).toBeNull();
  expect(claim(runner, "same").stepId).toBe("first");
});
test("early branch waiting for a join does not count as a successful leaf", () => {
  const { runs, runner } = open();
  runner.start(run, [step("a"), step("b")]);
  runner.commitStep(claim(runner), { status: "succeeded", next: () => [] });
  runner.commitStep(claim(runner), { status: "succeeded", next: () => [step("join")] });
  runner.commitStep(claim(runner), { status: "failed" });
  expect(runs.run(run.runId)?.status).toBe("failed");
});
test("reverting an outer cancellation keeps the lease current and usable", async () => {
  const { db, runner } = open();
  runner.start(run, [step("a")]);
  const lease = claim(runner);
  expect(() =>
    db.transaction(() => {
      runner.cancel(run.runId);
      throw Error("rollback");
    })(),
  ).toThrow("rollback");
  await Promise.resolve();
  expect(lease.signal.aborted).toBeFalse();
  expect(runner.isCurrent(lease)).toBeTrue();
  db.transaction(() => runner.cancel(run.runId))();
  await Promise.resolve();
  expect(lease.signal.aborted).toBeTrue();
});
