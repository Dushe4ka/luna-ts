import { expect, spyOn, test } from "bun:test";
import { Session, toAbsPath } from "@luna/core";
import { AutomationVersion } from "@luna/protocol";
import { shutdown } from "../src/server/app.ts";
import { reviewOf } from "../src/server/automation/suggestions.ts";
import { cleanup, makeApp, makeEnv, until } from "./support/server.ts";

const content = AutomationVersion.parse({
  schemaVersion: 1,
  settings: {},
  dependencies: [],
  permissions: [],
  graph: {
    nodes: [
      { nodeId: "start", type: "manual", version: 1, config: {}, inputs: {} },
      {
        nodeId: "send",
        type: "notify",
        version: 1,
        config: { target: "telegram", text: "Готово" },
        inputs: {},
      },
    ],
    edges: [{ from: { nodeId: "start" }, to: { nodeId: "send" } }],
  },
});

type Point = "beforeReceipt" | "afterConfirmation";

async function checkRecovery(point: Point, boundary: "gap" | "submitted") {
  const { tmp, env } = makeEnv("notify-recovery-");
  const app = makeApp({ ...env, LUNA_AUTOMATIONS_V1: "1", LUNA_PLUGIN_MODE: "online" });
  try {
    const { log, automations: api, channels } = app.state;
    if (!api) throw Error("Автоматизации недоступны");
    const chat = Session.create(log, toAbsPath(tmp)).id;
    let sends = 0;
    channels.delivery.resolve = () => ({ id: "test", version: 1 });
    channels.delivery.send = async () => {
      sends++;
      return "sent";
    };
    const draft = api.save(chat, {
      title: "Проверка восстановления",
      requestId: "draft",
      expectedRevision: 0,
      expectedDraftRevision: 0,
      baseVersion: 0,
      content,
    });
    const { draftId, automationId } = draft;
    const review = reviewOf(draft);
    const { telegram } = api.validate(chat, draftId, review);
    if (!telegram) throw Error("Нет подтверждённой привязки");
    const { revision, version } = api.publish(chat, draftId, {
      ...review,
      telegramRevision: telegram.revision,
      requestId: "publish",
      confirmed: true,
    });
    const { runner, runs } = api.execution;
    const db = log.automationStore((db) => db);
    const start = () =>
      api.action(chat, automationId, {
        action: "run",
        requestId: "run",
        expectedRevision: revision,
      });
    const run = start();
    if (!("runId" in run)) throw Error("Нет запуска");
    const { runId } = run;
    const status = () => runs.run(runId)?.status;
    const step = db.query<
      {
        stepId: string;
        attempt: number;
        status: string;
        expiresAt: number | null;
        effectKey: string | null;
        receipt: string | null;
      },
      [string]
    >(`SELECT s.stepId,s.attempt,s.status,s.expiresAt,s.effectKey,e.state AS receipt
       FROM automation_steps s LEFT JOIN automation_effects e ON e.key=s.effectKey
       WHERE s.runId=? AND json_extract(s.body,'$.nodeId')='send'
       ORDER BY e.attempt DESC LIMIT 1`);

    // Смотрим только на зафиксированные данные перед следующей транзакцией.
    // Внутри общей транзакции между записями восстанавливать аренду нельзя.
    const beforeSend = point === "beforeReceipt";
    let observed = false;
    let expired = false;
    const transaction = db.transaction.bind(db);
    const hook = spyOn(db, "transaction").mockImplementation((fn) => {
      if (!db.inTransaction && !expired) {
        const row = step.get(runId);
        if (row?.status === "running" && row.expiresAt !== null && row.effectKey) {
          observed = true;
          const interrupt =
            boundary === "gap"
              ? row.receipt === (beforeSend ? null : "confirmed")
              : row.receipt === "submitted" && sends === (beforeSend ? 0 : 1);
          if (interrupt) {
            expired = true;
            runner.recover(row.expiresAt + 1);
          }
        }
      }
      return transaction(fn);
    });
    try {
      await until(() => status() === "uncertain" || runs.run(runId)?.finishedAt != null, 1500);
    } finally {
      hook.mockRestore();
    }
    expect(observed).toBeTrue();
    if (boundary === "submitted") expect(expired).toBeTrue();
    const expectedSends = expired && beforeSend ? 0 : 1;
    expect(sends).toBe(expectedSends);
    if (status() === "uncertain") {
      expect(expired).toBeTrue();
      const row = step.get(runId);
      if (!row) throw Error("Нет шага для сверки");
      const resolve = () =>
        app.request(`/sessions/${chat}/automations/${automationId}/runs/${runId}/control`, {
          method: "POST",
          headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "resolve",
            version,
            stepId: row.stepId,
            attempt: row.attempt,
            decision: expectedSends ? "verified" : "abandon",
          }),
        });
      expect((await resolve()).status).toBe(200);
      expect((await resolve()).status).toBe(409);
    }
    if (!expired) {
      // Окно недостижимо при атомарной записи. Проверяем, что отправка действительно прошла.
      expect(step.get(runId)).toMatchObject({ status: "succeeded", receipt: "confirmed" });
    }
    const final = status();
    if (!final) throw Error("После восстановления запуск не найден");
    if (expectedSends) expect(final).toBe("ok");
    else expect(["skipped", "failed"]).toContain(final);
    expect(runs.run(runId)?.finishedAt).toBeNumber();

    runner.recover(Date.now() + 60_000);
    expect(start()).toMatchObject({ runId });
    await new Promise<void>((done) => setImmediate(done));
    expect(status()).toBe(final);
    expect(sends).toBe(expectedSends);
    return expired;
  } finally {
    await shutdown(app);
    cleanup(tmp);
  }
}

// Если старый промежуточный снимок больше не возникает, прерываем ближайшее
// достижимое состояние — до вызова транспорта или после его ответа, до COMMIT.
test("Telegram · истечение аренды после записи ключа до создания квитанции", async () => {
  if (!(await checkRecovery("beforeReceipt", "gap"))) {
    await checkRecovery("beforeReceipt", "submitted");
  }
});

test("Telegram · истечение аренды после подтверждения до завершения шага", async () => {
  if (!(await checkRecovery("afterConfirmation", "gap"))) {
    await checkRecovery("afterConfirmation", "submitted");
  }
});
