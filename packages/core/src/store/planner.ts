import type { Database } from "bun:sqlite";
import {
  type PlannerData,
  resolveReminder,
  ScheduleBinding,
  type ScheduleDelivery,
  ScheduledTask,
  type ScheduleRun,
  type TelegramDeliveryStatus,
} from "@luna/protocol";
import { LunaError } from "../errors.ts";

const HISTORY_LIMIT = 25;
const REVOCABLE = "telegram IN ('pending','sending','unknown','failed')";
const READY = "state = 'active' AND runId IS NULL AND nextAt IS NOT NULL";
const SESSION_FREE = `NOT EXISTS (
  SELECT 1 FROM planner_tasks AS busy
  WHERE busy.sessionId = planner_tasks.sessionId AND busy.runId IS NOT NULL
)`;
const INTERRUPTED = "Этот запуск прерван и не будет повторён.";

export function initPlannerSchema(db: Database): void {
  db.run(`CREATE TABLE IF NOT EXISTS planner_tasks(
    id TEXT PRIMARY KEY, sessionId TEXT NOT NULL, spec TEXT NOT NULL,
    state TEXT NOT NULL, nextAt INTEGER, revision INTEGER NOT NULL, runId TEXT)`);
  db.run("CREATE INDEX IF NOT EXISTS planner_by_session ON planner_tasks(sessionId)");
  db.run(`CREATE INDEX IF NOT EXISTS planner_due ON planner_tasks(nextAt, id) WHERE ${READY}`);
  db.run(`CREATE INDEX IF NOT EXISTS planner_session_due
    ON planner_tasks(sessionId, nextAt, id) WHERE ${READY}`);
  db.run(`CREATE INDEX IF NOT EXISTS planner_busy
    ON planner_tasks(sessionId) WHERE runId IS NOT NULL`);

  // Снимок не зависит от последующих правок или удаления расписания.
  db.run(`CREATE TABLE IF NOT EXISTS planner_runs(
    id TEXT PRIMARY KEY, taskId TEXT NOT NULL, sessionId TEXT NOT NULL,
    title TEXT NOT NULL, project TEXT NOT NULL, profile TEXT NOT NULL,
    at INTEGER NOT NULL, startedAt INTEGER NOT NULL, status TEXT NOT NULL, detail TEXT NOT NULL,
    pid INTEGER, keepSchedule INTEGER NOT NULL DEFAULT 0)`);
  const columns = db.query<{ name: string }, []>("PRAGMA table_info(planner_runs)").all();
  if (!columns.some((column) => column.name === "pid")) {
    db.run("ALTER TABLE planner_runs ADD COLUMN pid INTEGER");
  }
  if (!columns.some((column) => column.name === "keepSchedule")) {
    db.run("ALTER TABLE planner_runs ADD COLUMN keepSchedule INTEGER NOT NULL DEFAULT 0");
    db.run("DROP TRIGGER IF EXISTS finish_planner_run");
  }
  // initPlannerSchema выполняется под BEGIN IMMEDIATE. Адрес старых задач не зависит
  // от подключения бота. notify остаётся отдельным выбором локального баннера.
  if (!columns.some((column) => column.name === "delivery")) {
    db.run("DROP TRIGGER IF EXISTS finish_planner_run");
    db.run("ALTER TABLE planner_runs ADD COLUMN delivery TEXT DEFAULT 'local'");
    db.run("ALTER TABLE planner_runs ADD COLUMN recipient TEXT");
    db.run("ALTER TABLE planner_runs ADD COLUMN telegram TEXT");
    db.run("ALTER TABLE planner_runs ADD COLUMN attempt INTEGER NOT NULL DEFAULT 0");
    db.run("ALTER TABLE planner_runs ADD COLUMN body TEXT");
    db.run(`UPDATE planner_tasks SET spec = json_insert(spec, '$.delivery', 'local', '$.origin', 'local')
      WHERE json_valid(spec)`);
  }
  db.run(`CREATE INDEX IF NOT EXISTS planner_sending ON planner_runs(pid)
    WHERE telegram = 'sending'`);
  db.run("DROP INDEX IF EXISTS planner_revocable");
  db.run(
    `CREATE INDEX IF NOT EXISTS planner_revocable_runs ON planner_runs(taskId) WHERE ${REVOCABLE}`,
  );
  db.run("CREATE INDEX IF NOT EXISTS planner_runs_by_session ON planner_runs(sessionId)");
  db.run("CREATE INDEX IF NOT EXISTS planner_history ON planner_runs(at)");
  db.run(`CREATE INDEX IF NOT EXISTS planner_running ON planner_runs(startedAt)
    WHERE status = 'running'`);

  // finish и recover освобождают только свой запуск, в той же операции записи.
  db.run(`CREATE TRIGGER IF NOT EXISTS finish_planner_run AFTER UPDATE OF status ON planner_runs
    WHEN OLD.status = 'running' AND NEW.status <> 'running' BEGIN
      UPDATE planner_tasks SET runId = NULL, revision = revision + 1,
        state = CASE WHEN OLD.keepSchedule = 0 AND nextAt IS NULL
          AND (state <> 'paused' OR json_extract(spec,'$.deliveryIssue') IS NULL) THEN 'done' ELSE state END
      WHERE id = OLD.taskId AND runId = OLD.id;
    END`);
  db.run(`CREATE TRIGGER IF NOT EXISTS delete_session_planner AFTER DELETE ON sessions BEGIN
    DELETE FROM planner_tasks WHERE sessionId = OLD.id;
    DELETE FROM planner_runs WHERE sessionId = OLD.id;
  END`);
}

interface TaskRow {
  id: string;
  sessionId: string;
  spec: string;
  state: ScheduledTask["state"];
  nextAt: number | null;
  revision: number;
  runId: string | null;
}

type DeliveryOutcome = Extract<TelegramDeliveryStatus, "sent" | "failed" | "unknown" | "revoked">;

interface HistoryRow extends ScheduleRun {
  delivery: ScheduleDelivery | null;
  telegram: TelegramDeliveryStatus | null;
  attempt: number;
}

function history({ delivery, telegram, attempt, ...run }: HistoryRow): ScheduleRun {
  if (!delivery) return run;
  const status = run.status === "ok" ? "sent" : run.status === "running" ? "pending" : "skipped";
  run.deliveries = {
    ...(delivery === "local" || delivery === "both" ? { local: status } : {}),
    ...(delivery === "journal" ? { journal: status } : {}),
    ...(telegram ? { telegram, attempt } : {}),
  };
  return run;
}

function decode({ spec, runId, ...row }: TaskRow): ScheduledTask {
  return resolveReminder(
    ScheduledTask.parse({ ...JSON.parse(spec), ...row, running: runId !== null }),
  );
}

export class PlannerStore {
  constructor(private readonly db: Database) {}

  get(id: string): ScheduledTask | null {
    const row = this.db
      .query<TaskRow, [string]>("SELECT * FROM planner_tasks WHERE id = ?")
      .get(id);
    return row ? decode(row) : null;
  }

  forSession(sessionId: string): ScheduledTask[] {
    return this.db
      .query<TaskRow, [string]>(
        "SELECT * FROM planner_tasks WHERE sessionId = ? ORDER BY rowid DESC",
      )
      .all(sessionId)
      .map(decode);
  }

  /** Расписания и история читаются из одного снимка, включая ещё выполняющиеся запуски. */
  list(): PlannerData {
    return this.db
      .transaction(() => ({
        tasks: this.db
          .query<TaskRow, []>("SELECT * FROM planner_tasks ORDER BY nextAt IS NULL, nextAt, id")
          .all()
          .map(decode),
        history: this.db
          .query<HistoryRow, [number]>(
            `SELECT id, taskId, sessionId, title, project, profile, at, status, detail,
                    delivery, telegram, attempt
             FROM planner_runs ORDER BY at DESC, rowid DESC LIMIT ?`,
          )
          .all(HISTORY_LIMIT)
          .map(history),
      }))
      .deferred();
  }

  create(task: ScheduledTask): void {
    const { id, sessionId, state, nextAt, revision, running, ...spec } = ScheduledTask.parse(task);
    if (running) throw new LunaError("Cannot create a running task");
    const result = this.db
      .query(
        `INSERT INTO planner_tasks(id, sessionId, spec, state, nextAt, revision)
         SELECT ?, id, ?, ?, ?, ? FROM sessions WHERE id = ?`,
      )
      .run(id, JSON.stringify(spec), state, nextAt, revision, sessionId);
    if (!result.changes) throw new LunaError("Missing planner session");
  }

  update(task: ScheduledTask): boolean {
    const { id, sessionId, state, nextAt, revision, running, ...spec } = ScheduledTask.parse(task);
    if (running) return false;
    const result = this.db
      .query(
        `UPDATE planner_tasks SET spec = ?, state = ?, nextAt = ?, revision = revision + 1
         WHERE id = ? AND sessionId = ? AND revision = ? AND runId IS NULL`,
      )
      .run(JSON.stringify(spec), state, nextAt, id, sessionId, revision);
    return result.changes === 1;
  }

  remove(id: string, revision: number): boolean {
    const result = this.db
      .query("DELETE FROM planner_tasks WHERE id = ? AND revision = ? AND runId IS NULL")
      .run(id, revision);
    return result.changes === 1;
  }

  count(visible: (sessionId: string) => boolean = () => true, activeOnly = false): number {
    // Ручной запуск возможен и с паузы. Одна строка задачи учитывается ровно один раз.
    const filter = activeOnly
      ? "state = 'active' OR runId IS NOT NULL"
      : "state IN ('active','paused')";
    const rows = this.db
      .query<{ sessionId: string; n: number }, []>(
        `SELECT sessionId, count(*) AS n FROM planner_tasks WHERE ${filter} GROUP BY sessionId`,
      )
      .all();
    return rows.reduce((n, row) => n + (visible(row.sessionId) ? row.n : 0), 0);
  }

  nextDue(): number | null {
    const row = this.db
      .query<{ nextAt: number }, []>(
        `SELECT nextAt FROM planner_tasks WHERE ${READY} AND ${SESSION_FREE} ORDER BY nextAt LIMIT 1`,
      )
      .get();
    return row?.nextAt ?? null;
  }

  due(now: number, limit: number): ScheduledTask[] {
    if (limit <= 0) return [];
    return this.db
      .query<TaskRow, [number, number]>(
        `SELECT * FROM planner_tasks WHERE ${READY} AND nextAt <= ? AND ${SESSION_FREE}
         AND id = (SELECT head.id FROM planner_tasks AS head
           WHERE head.sessionId = planner_tasks.sessionId AND ${READY}
           ORDER BY head.nextAt, head.id LIMIT 1)
         ORDER BY nextAt, id LIMIT ?`,
      )
      .all(now, limit)
      .map(decode);
  }

  /** Плановое время остаётся в истории. Для восстановления отсчитываем возраст от захвата. */
  claim(
    task: ScheduledTask,
    nextAt: number | null,
    now: number,
    duringRun?: string,
  ): ScheduleRun | null {
    if (task.running || task.state !== "active" || task.nextAt === null) return null;
    return this.start(task, now, { at: task.nextAt, nextAt }, duringRun);
  }

  /** Ручной запуск повтора не расходует плановый интервал и не снимает паузу. */
  claimNow(task: ScheduledTask, now: number): ScheduleRun | null {
    if (task.running || (task.state !== "active" && task.state !== "paused")) return null;
    return this.start(task, now, null);
  }

  private start(
    task: ScheduledTask,
    now: number,
    scheduled: { at: number; nextAt: number | null } | null,
    duringRun?: string,
  ): ScheduleRun | null {
    return this.db
      .transaction(() => {
        // IMMEDIATE удерживает блокировку записи от проверки всей сессии до вставки запуска.
        const row = this.db
          .query<TaskRow, [string, string, number, string, number | null, string | null, number]>(
            `SELECT * FROM planner_tasks WHERE id = ? AND sessionId = ? AND revision = ?
             AND state = ? AND nextAt IS ? AND runId IS NULL
             AND CASE WHEN ?6 IS NULL THEN ${SESSION_FREE}
               ELSE EXISTS (SELECT 1 FROM planner_runs WHERE id = ?6 AND pid = ?7
                 AND sessionId = planner_tasks.sessionId AND status = 'running') END`,
          )
          .get(
            task.id,
            task.sessionId,
            task.revision,
            task.state,
            task.nextAt,
            duringRun ?? null,
            process.pid,
          );
        if (!row) return null;
        const current = decode(row);
        // Исключение только для доставки без хода. Проверяем сохранённую задачу,
        // а не переданный вызывающим кодом вид или флаг уведомления.
        if (
          duringRun !== undefined &&
          (current.kind !== "reminder" || (current.notify && current.delivery !== "telegram"))
        )
          return null;
        const keepSchedule = !scheduled && current.rule.type !== "once";
        const nextAt = keepSchedule ? current.nextAt : (scheduled?.nextAt ?? null);
        const at = scheduled?.at ?? now;
        const id = crypto.randomUUID();
        this.db
          .query(
            "UPDATE planner_tasks SET runId = ?, nextAt = ?, revision = revision + 1 WHERE id = ?",
          )
          .run(id, nextAt, task.id);
        const { sessionId, title, project, profile, binding, delivery } = current;
        const telegram =
          delivery === "both" || delivery === "telegram"
            ? (current.deliveryIssue ?? "pending")
            : null;
        this.db
          .query(
            `INSERT INTO planner_runs(id, taskId, sessionId, title, project, profile, at, startedAt,
              status, detail, pid, keepSchedule, delivery, recipient, telegram)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', '', ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            task.id,
            sessionId,
            title,
            project,
            profile,
            at,
            now,
            process.pid,
            Number(keepSchedule),
            delivery ?? null,
            telegram && binding ? JSON.stringify(binding) : null,
            telegram,
          );
        return history({
          id,
          taskId: task.id,
          sessionId,
          title,
          project,
          profile,
          at,
          status: "running" as const,
          detail: "",
          delivery: delivery ?? null,
          telegram,
          attempt: 0,
        });
      })
      .immediate();
  }

  /** Фиксируем результат и право на первую отправку одной записью до обращения к сети. */
  finish(
    runId: string,
    status: "ok" | "error" | "skipped",
    detail: string,
    delivery?: { body: string } | "revoked" | "failed",
  ): boolean {
    const send = status === "ok" && typeof delivery === "object";
    const result = this.db
      .query<{ telegram: string | null }, [string, string, string, string | null, number, string]>(
        `UPDATE planner_runs SET status = ?, detail = ?,
         telegram = CASE WHEN telegram = 'pending' THEN ? ELSE telegram END,
         body = CASE WHEN telegram = 'pending' THEN ? END,
         attempt = CASE WHEN telegram = 'pending' THEN ? ELSE attempt END
       WHERE id = ? AND status = 'running' RETURNING telegram`,
      )
      .get(
        status,
        detail,
        send ? "sending" : typeof delivery === "string" ? delivery : "skipped",
        send ? delivery.body : null,
        Number(send),
        runId,
      );
    return result?.telegram === "sending";
  }

  /** Поздняя квитанция предыдущей попытки не меняет следующую. Текст нужен лишь до успеха. */
  delivered(runId: string, attempt: number, outcome: DeliveryOutcome): void {
    this.db
      .query(`UPDATE planner_runs SET telegram = ?,
      body = CASE WHEN ? IN ('unknown', 'failed') THEN body END
      WHERE id = ? AND attempt = ? AND telegram = 'sending'`)
      .run(outcome, outcome, runId, attempt);
  }

  retryable(runId: string, attempt: number) {
    const row = this.db
      .query<{ taskId: string; recipient: string; body: string }, [string, number]>(
        `SELECT taskId, recipient, body FROM planner_runs
       WHERE id = ? AND status = 'ok' AND telegram IN ('unknown','failed')
       AND attempt = ? AND recipient IS NOT NULL AND body IS NOT NULL`,
      )
      .get(runId, attempt);
    if (!row) return null;
    return {
      taskId: row.taskId,
      binding: ScheduleBinding.parse(JSON.parse(row.recipient)),
      text: row.body,
    };
  }

  retry(runId: string, attempt: number): boolean {
    return (
      this.db
        .query(`UPDATE planner_runs SET telegram = 'sending', pid = ?, attempt = attempt + 1
      WHERE id = ? AND status = 'ok' AND telegram IN ('unknown','failed')
      AND attempt = ? AND body IS NOT NULL`)
        .run(process.pid, runId, attempt).changes === 1
    );
  }

  /** Отзыв касается и выполняющейся задачи. Пауза не превращает черновик в активируемый повтор. */
  revoke(binding: Pick<ScheduleBinding, "id" | "version">, taskId?: string): number {
    return this.db
      .transaction(() => {
        this.db
          .query(`UPDATE planner_runs SET telegram = 'revoked', body = NULL
        WHERE ${REVOCABLE} AND (?1 IS NULL OR taskId = ?1)
        AND json_extract(recipient, '$.id') = ?2 AND (?3 = '*' OR json_extract(recipient, '$.version') = ?3
          OR json_extract(recipient, '$.historyVersion') = ?3)`)
          .run(taskId ?? null, binding.id, binding.version);
        const pause = `state = 'active' AND (json_extract(spec,'$.origin') = 'telegram'
        OR (json_extract(spec,'$.delivery') = 'telegram' AND json_extract(spec,'$.kind') = 'reminder'))`;
        return this.db
          .query(`UPDATE planner_tasks SET spec = json_set(spec,'$.deliveryIssue','revoked'),
        state = CASE WHEN ${pause} THEN 'paused' ELSE state END,
        nextAt = CASE WHEN ${pause} THEN NULL ELSE nextAt END, revision = revision + 1
        WHERE state <> 'done' AND (?1 IS NULL OR id = ?1) AND json_extract(spec,'$.deliveryIssue') IS NULL
        AND json_extract(spec,'$.binding.id') = ?2 AND (?3 = '*' OR json_extract(spec,'$.binding.version') = ?3
          OR json_extract(spec,'$.binding.historyVersion') = ?3)`)
          .run(taskId ?? null, binding.id, binding.version).changes;
      })
      .immediate();
  }

  recover(before: number): void {
    this.db
      .query(
        `UPDATE planner_runs SET status = 'error', detail = ?,
         telegram = CASE WHEN telegram = 'pending' THEN 'skipped' ELSE telegram END
         WHERE status = 'running' AND startedAt < ?`,
      )
      .run(INTERRUPTED, before);
  }

  /** Не полагаемся на системные часы. У запусков из старой схемы нет PID владельца. */
  recoverAbandoned(alive: (pid: number) => boolean): void {
    const sending = this.db
      .query<{ id: string; pid: number; attempt: number }, []>(
        "SELECT id, pid, attempt FROM planner_runs WHERE telegram = 'sending'",
      )
      .all();
    for (const { id, pid, attempt } of sending) {
      if (!alive(pid)) this.delivered(id, attempt, "unknown");
    }
    const runs = this.db
      .query<{ id: string; pid: number | null }, []>(
        "SELECT id, pid FROM planner_runs WHERE status = 'running'",
      )
      .all();
    for (const { id, pid } of runs) {
      if (pid === null || !alive(pid)) this.finish(id, "error", INTERRUPTED);
    }
  }
}
