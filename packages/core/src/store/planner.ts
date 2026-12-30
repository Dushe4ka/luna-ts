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
import { initCutoverSchema } from "./automation-cutover.ts";
import type { EffectDecision } from "./automation-effects.ts";

const HISTORY_LIMIT = 25;
const SNAPSHOT_LIMIT = 256;
const SNAPSHOT_CHARS = 4096;
// Ограничиваем дополнительную сериализацию при первом открытии большой базы.
const SNAPSHOT_BATCH = 16;
const SIGNAL_LIMIT = 256;
const SEMANTIC_LIMIT = 128;
const SIGNAL_SOURCE = "json_extract(spec,'$.rule.source.type') IS 'signal'";
// ?1 — запуск, ?2 — процесс. Поздний ответ не может затронуть уже захваченную заново задачу.
const EVENT_OWNER = `runId = ?1 AND id = (SELECT taskId FROM planner_runs
  WHERE id = ?1 AND pid = ?2 AND status = 'running') AND json_extract(spec,'$.rule.type') = 'event'`;
const REVOCABLE = "telegram IN ('pending','sending','unknown','failed')";
const READY = "state = 'active' AND runId IS NULL AND nextAt IS NOT NULL";
// IS NOT сохраняет задачи без kind для resolveReminder.
const REMINDER_CANDIDATE = "json_extract(spec, '$.kind') IS NOT 'agent'";
const DELIVERY_ONLY = `${REMINDER_CANDIDATE} AND json_extract(spec, '$.rule.type') != 'event'`;
const SESSION_FREE = `NOT EXISTS (
  SELECT 1 FROM planner_tasks AS busy
  WHERE busy.sessionId = planner_tasks.sessionId AND busy.runId IS NOT NULL
)`;
const INTERRUPTED = "Этот запуск прерван и не будет повторён.";

const DELIVERY_COLUMNS = Object.entries({
  delivery: "TEXT DEFAULT 'local'",
  recipient: "TEXT",
  telegram: "TEXT",
  attempt: "INTEGER NOT NULL DEFAULT 0",
  body: "TEXT",
}).map(([name, type]) => ({ name, sql: `${name} ${type}` }));

/** Снимок запуска не зависит от последующих правок или удаления расписания. */
function initPlannerRuns(db: Database) {
  // Под BEGIN IMMEDIATE проверяем прежнюю схему до создания таблицы.
  const fields = db.query<{ name: string }, []>("PRAGMA table_info(planner_runs)").all();
  const columns = new Set(fields.map(({ name }) => name.toLowerCase()));
  const missing = DELIVERY_COLUMNS.filter(({ name }) => !columns.has(name));
  if (!columns.size) {
    db.run(`CREATE TABLE planner_runs(
      id TEXT PRIMARY KEY, taskId TEXT NOT NULL, sessionId TEXT NOT NULL,
      title TEXT NOT NULL, project TEXT NOT NULL, profile TEXT NOT NULL,
      at INTEGER NOT NULL, startedAt INTEGER NOT NULL, status TEXT NOT NULL, detail TEXT NOT NULL,
      pid INTEGER, keepSchedule INTEGER NOT NULL DEFAULT 0,
      ${DELIVERY_COLUMNS.map(({ sql }) => sql).join(", ")})`);
  } else {
    if (!columns.has("pid")) db.run("ALTER TABLE planner_runs ADD COLUMN pid INTEGER");
    if (!columns.has("keepschedule")) {
      db.run("ALTER TABLE planner_runs ADD COLUMN keepSchedule INTEGER NOT NULL DEFAULT 0");
    }
    if (!columns.has("keepschedule") || missing.length) {
      db.run("DROP TRIGGER IF EXISTS finish_planner_run");
    }
    for (const { sql } of missing) db.run(`ALTER TABLE planner_runs ADD COLUMN ${sql}`);
    // При потере квитанции достаточно одного признака адресной доставки,
    // даже если вместе с исходом утеряны текст или номер попытки.
    if (!columns.has("telegram") && missing.length < DELIVERY_COLUMNS.length) {
      db.run(`UPDATE planner_runs SET telegram = 'unknown'
        WHERE status = 'ok' AND (attempt > 0 OR body IS NOT NULL
          OR recipient IS NOT NULL OR delivery IN ('telegram', 'both'))`);
    }
    // DEFAULT 'local' верен для D9 без полей доставки. При частичной утрате
    // схемы нельзя отличить чат от журнала или подтвердить чат в паре с Telegram.
    if (!columns.has("delivery") && missing.length < DELIVERY_COLUMNS.length) {
      db.run(`UPDATE planner_runs SET delivery = CASE
        WHEN telegram IS NOT NULL OR recipient IS NOT NULL OR attempt > 0 OR body IS NOT NULL
        THEN 'telegram' ELSE 'unknown' END`);
    }
  }
  // В D9 были только календарные задачи без адреса. Даже если таблица запусков
  // утрачена целиком, не переписываем события D9.3: триггер правки сбросит pending.
  if (!columns.has("delivery") && db.query("SELECT 1 FROM planner_tasks LIMIT 1").get()) {
    if (!columns.size) {
      // Таблицы запусков не было. У всех оставшихся runId потерян владелец.
      // Пауза в той же записи не даёт триггеру разбудить очередь сигналов.
      db.run(`UPDATE planner_tasks SET runId = NULL, nextAt = NULL, revision = revision + 1,
        state = CASE WHEN state = 'active' THEN 'paused' ELSE state END
        WHERE runId IS NOT NULL`);
    }
    db.run(`UPDATE planner_tasks SET spec = json_insert(spec, '$.delivery', 'local', '$.origin', 'local')
      WHERE CASE WHEN json_valid(spec) THEN
        json_extract(spec, '$.rule.type') IN ('once', 'repeat', 'cron')
        AND json_type(spec, '$.delivery') IS NULL
        AND json_type(spec, '$.origin') IS NULL
        AND json_type(spec, '$.binding') IS NULL
      END`);
  }
}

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

  initCutoverSchema(db);
  initPlannerRuns(db);
  db.run(`CREATE INDEX IF NOT EXISTS planner_sending ON planner_runs(pid)
    WHERE telegram = 'sending'`);
  db.run("DROP INDEX IF EXISTS planner_revocable");
  db.run(
    `CREATE INDEX IF NOT EXISTS planner_revocable_runs ON planner_runs(taskId) WHERE ${REVOCABLE}`,
  );
  db.run("CREATE INDEX IF NOT EXISTS planner_by_task ON planner_runs(taskId, at DESC, id)");
  db.run("CREATE INDEX IF NOT EXISTS planner_runs_by_session ON planner_runs(sessionId)");
  db.run("CREATE INDEX IF NOT EXISTS planner_history ON planner_runs(at)");
  db.run(`CREATE INDEX IF NOT EXISTS planner_running ON planner_runs(startedAt)
    WHERE status = 'running'`);

  // В D9 NULL означал конец расписания. Для сигнала это ожидание следующего сообщения.
  if (
    !db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='planner_signals'").get()
  ) {
    db.run("DROP TRIGGER IF EXISTS finish_planner_run");
  }
  db.run(`CREATE TABLE IF NOT EXISTS planner_event_cursors(
    taskId TEXT PRIMARY KEY, cursor TEXT NOT NULL, pending TEXT) WITHOUT ROWID`);
  // Ранние сборки D9.3 теряли уже проверенное событие даже при переименовании.
  db.run("DROP TRIGGER IF EXISTS clear_pending_event");
  db.run(`CREATE TRIGGER IF NOT EXISTS clear_changed_pending_event AFTER UPDATE OF spec ON planner_tasks
    WHEN NEW.spec IS NOT OLD.spec
      AND json_remove(NEW.spec,'$.title') IS NOT json_remove(OLD.spec,'$.title') BEGIN
      UPDATE planner_event_cursors SET pending = NULL WHERE taskId = OLD.id;
    END`);
  db.run(`CREATE TABLE IF NOT EXISTS planner_signals(
    seq INTEGER PRIMARY KEY, taskId TEXT NOT NULL, id TEXT NOT NULL, text TEXT,
    receivedAt INTEGER NOT NULL, UNIQUE(taskId, id))`);
  db.run("CREATE INDEX IF NOT EXISTS planner_signals_fifo ON planner_signals(taskId, seq)");
  const clearEvents = `
    DELETE FROM planner_event_cursors WHERE taskId = OLD.id;
    DELETE FROM planner_signals WHERE taskId = OLD.id;`;
  db.run(`CREATE TRIGGER IF NOT EXISTS delete_planner_events AFTER DELETE ON planner_tasks
    BEGIN ${clearEvents} END`);
  // Срок, рассчитанный по старой очереди, не должен будить новый источник сигналов.
  db.run(`CREATE TRIGGER IF NOT EXISTS reset_planner_events AFTER UPDATE OF spec ON planner_tasks
    WHEN json_extract(OLD.spec,'$.rule.source') IS NOT json_extract(NEW.spec,'$.rule.source')
    BEGIN
      ${clearEvents}
      UPDATE planner_tasks SET nextAt = NULL
        WHERE id = NEW.id AND ${SIGNAL_SOURCE} AND nextAt IS NOT NULL;
    END`);

  // Отдельные триггеры устанавливаются и поверх D9.3. Смена критерия не сбрасывает
  // курсор источника и не удаляет сигналы, которые ещё ждут обработки.
  db.run(`CREATE TABLE IF NOT EXISTS planner_semantic_seen(
    seq INTEGER PRIMARY KEY, taskId TEXT NOT NULL, hash TEXT NOT NULL, UNIQUE(taskId, hash))`);
  db.run("CREATE INDEX IF NOT EXISTS planner_semantic_fifo ON planner_semantic_seen(taskId, seq)");
  db.run(`CREATE TRIGGER IF NOT EXISTS delete_planner_semantic AFTER DELETE ON planner_tasks
    BEGIN DELETE FROM planner_semantic_seen WHERE taskId = OLD.id; END`);
  db.run(`CREATE TRIGGER IF NOT EXISTS reset_planner_semantic AFTER UPDATE OF spec ON planner_tasks
    WHEN json_extract(OLD.spec,'$.rule.source') IS NOT json_extract(NEW.spec,'$.rule.source')
      OR json_extract(OLD.spec,'$.rule.condition') IS NOT json_extract(NEW.spec,'$.rule.condition')
    BEGIN DELETE FROM planner_semantic_seen WHERE taskId = OLD.id; END`);

  // Между claim и ack процесс мог упасть. Правка с тем же источником тоже может
  // вернуть nextAt в NULL, пока принятый сигнал ещё ждёт обработки.
  db.run(`CREATE TRIGGER IF NOT EXISTS wake_planner_signals AFTER UPDATE OF runId, spec ON planner_tasks
    WHEN NEW.runId IS NULL AND NEW.nextAt IS NULL AND NEW.state = 'active'
      AND json_extract(NEW.spec,'$.rule.source.type') = 'signal'
      AND json_extract(OLD.spec,'$.rule.source') = json_extract(NEW.spec,'$.rule.source')
      AND EXISTS (SELECT 1 FROM planner_signals WHERE taskId = NEW.id AND text IS NOT NULL)
    BEGIN
      UPDATE planner_tasks SET nextAt = (SELECT receivedAt FROM planner_signals
        WHERE taskId = NEW.id AND text IS NOT NULL ORDER BY seq LIMIT 1)
      WHERE id = NEW.id;
    END`);

  // finish и recover освобождают только свой запуск, в той же операции записи.
  db.run(`CREATE TRIGGER IF NOT EXISTS finish_planner_run AFTER UPDATE OF status ON planner_runs
    WHEN OLD.status = 'running' AND NEW.status <> 'running' BEGIN
      UPDATE planner_tasks SET runId = NULL, revision = revision + 1,
        state = CASE WHEN OLD.keepSchedule = 0 AND nextAt IS NULL AND NOT (${SIGNAL_SOURCE})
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
  delivery: ScheduleDelivery | "unknown" | null;
  telegram: TelegramDeliveryStatus | null;
  attempt: number;
}

function history({ delivery, telegram, attempt, ...run }: HistoryRow): ScheduleRun {
  // Отсутствие deliveries означает старый локальный запуск, пустой объект — утрату маршрута.
  if (delivery === null) return run;
  if (delivery === "unknown") return { ...run, deliveries: {} };
  const status = run.status === "ok" ? "sent" : run.status === "running" ? "pending" : "skipped";
  run.deliveries = {
    ...(delivery === "local" || delivery === "both" ? { local: status } : {}),
    ...(delivery === "journal" ? { journal: status } : {}),
    ...(telegram ? { telegram, attempt } : {}),
  };
  return run;
}

function decode({ spec, id, sessionId, state, nextAt, revision, runId }: TaskRow): ScheduledTask {
  // Без промежуточной копии строки на каждую задачу. Поля БД главнее снимка spec.
  return resolveReminder(
    ScheduledTask.parse({
      ...JSON.parse(spec),
      id,
      sessionId,
      state,
      nextAt,
      revision,
      running: runId !== null,
    }),
  );
}

export class PlannerStore {
  private readonly snapshots = new Map<string, { row: TaskRow; json: string }>();
  constructor(private readonly db: Database) {}

  // Ускоряем только список. Запуск, выдача прав и доставка по-прежнему
  // разбирают задачу из БД. Не удерживаем крупные документы и не разделяем
  // изменяемые вложенные объекты между вызывающими.
  private remember(row: TaskRow, task: ScheduledTask) {
    if (
      row.runId !== null ||
      row.spec.length + row.id.length + row.sessionId.length > SNAPSHOT_CHARS
    )
      return false;
    if (this.snapshots.size >= SNAPSHOT_LIMIT && !this.snapshots.has(row.id)) return false;
    this.snapshots.set(row.id, { row, json: JSON.stringify(task) });
    return true;
  }

  private snapshot(row: TaskRow): ScheduledTask | undefined {
    const entry = this.snapshots.get(row.id);
    const prior = entry?.row;
    // Внешняя запись, триггер и откат транзакции могут не менять revision.
    if (
      entry &&
      prior &&
      prior.spec === row.spec &&
      prior.sessionId === row.sessionId &&
      prior.state === row.state &&
      prior.nextAt === row.nextAt &&
      prior.revision === row.revision &&
      prior.runId === row.runId
    )
      return JSON.parse(entry.json);
    if (entry) this.snapshots.delete(row.id);
    return undefined;
  }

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
    const rows = this.db
      .transaction(() => ({
        tasks: this.db
          .query<TaskRow, []>("SELECT * FROM planner_tasks ORDER BY nextAt IS NULL, nextAt, id")
          .all(),
        history: this.db
          .query<HistoryRow, [number]>(
            `SELECT id, taskId, sessionId, title, project, profile, at, status, detail,
                    delivery, telegram, attempt
             FROM planner_runs ORDER BY at DESC, rowid DESC LIMIT ?`,
          )
          .all(HISTORY_LIMIT),
      }))
      .deferred();

    // Не вытесняем соседнюю задачу, пока обходим строки в порядке сроков.
    if (this.snapshots.size) {
      const visible = new Set(rows.tasks.slice(0, SNAPSHOT_LIMIT).map((row) => row.id));
      for (const id of this.snapshots.keys()) {
        if (!visible.has(id)) this.snapshots.delete(id);
      }
    }
    let remaining = SNAPSHOT_BATCH;
    const tasks = rows.tasks.map((row, index) => {
      if (index >= SNAPSHOT_LIMIT) return decode(row);
      const cached = this.snapshot(row);
      if (cached) return cached;
      const task = decode(row);
      if (remaining > 0 && this.remember(row, task)) remaining--;
      return task;
    });
    return { tasks, history: rows.history.map(history) };
  }

  create(task: ScheduledTask): void {
    const parsed = ScheduledTask.parse(task);
    const { id, sessionId, state, nextAt, revision, running, ...spec } = parsed;
    if (running) throw new LunaError("Cannot create a running task");
    const encoded = JSON.stringify(spec);
    const result = this.db
      .query(
        `INSERT INTO planner_tasks(id, sessionId, spec, state, nextAt, revision)
         SELECT ?, id, ?, ?, ?, ? FROM sessions WHERE id = ?`,
      )
      .run(id, encoded, state, nextAt, revision, sessionId);
    if (!result.changes) throw new LunaError("Missing planner session");
    this.remember(
      { id, sessionId, spec: encoded, state, nextAt, revision, runId: null },
      resolveReminder(parsed),
    );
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
    // Bun учитывает и строки, удалённые триггерами сброса источника и удаления задачи.
    return result.changes > 0;
  }

  remove(id: string, revision: number): boolean {
    const result = this.db
      .query("DELETE FROM planner_tasks WHERE id = ? AND revision = ? AND runId IS NULL")
      .run(id, revision);
    if (result.changes) this.snapshots.delete(id);
    return result.changes > 0;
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

  /** Один кандидат по сроку. Старые записи без kind разрешаем через resolveReminder. */
  earliestScheduled(deliveryOnly: boolean) {
    const filter = deliveryOnly ? `AND ${DELIVERY_ONLY}` : "";
    const row = this.db
      .query<TaskRow & { free: number }, []>(
        `SELECT *, ${SESSION_FREE} AS free FROM planner_tasks WHERE ${READY} ${filter}
         ORDER BY nextAt, id LIMIT 1`,
      )
      .get();
    if (!row) return null;
    return { free: !!row.free, task: decode(row) };
  }

  nextDue(): number | null {
    const row = this.db
      .query<{ nextAt: number }, []>(
        `SELECT nextAt FROM planner_tasks WHERE ${READY} AND ${SESSION_FREE} ORDER BY nextAt LIMIT 1`,
      )
      .get();
    return row?.nextAt ?? null;
  }

  /** Общий резерв видит свободные чаты. Владелец хода может проверить свой чат отдельно. */
  firstReminder(
    now: number,
    sessionId: string | null,
    accepts: (task: ScheduledTask) => boolean,
    mode: "all" | "deliveryOnly" = "all",
  ): ScheduledTask | undefined {
    const filter = mode === "deliveryOnly" ? DELIVERY_ONLY : REMINDER_CANDIDATE;
    const scope = sessionId === null ? SESSION_FREE : "sessionId = ?4";
    const query = this.db.query<
      TaskRow,
      [number, number, string] | [number, number, string, string]
    >(
      `SELECT * FROM planner_tasks WHERE ${READY} AND nextAt <= ?1
       AND (nextAt, id) > (?2, ?3) AND ${filter}
       AND ${scope} ORDER BY nextAt, id LIMIT 1`,
    );
    // Не оставляем открытый курсор в момент захвата запуска в той же БД.
    let at = Number.MIN_SAFE_INTEGER,
      id = "";
    for (;;) {
      const row = sessionId === null ? query.get(now, at, id) : query.get(now, at, id, sessionId);
      if (!row || row.nextAt === null) return undefined;
      const task = decode(row);
      if (task.kind === "reminder" && accepts(task)) return task;
      at = row.nextAt;
      id = row.id;
    }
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
        // Во время проверки запись защищает runId. Только finish меняет ревизию
        // правила события, чтобы пустая проверка не мешала сохранить открытую форму.
        this.db
          .query(
            "UPDATE planner_tasks SET runId = ?, nextAt = ?, revision = revision + ? WHERE id = ?",
          )
          .run(id, nextAt, Number(current.rule.type !== "event"), task.id);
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

  eventCursor(taskId: string): string | undefined {
    return this.eventRecord(taskId)?.cursor;
  }

  eventRecord(taskId: string) {
    return this.db
      .query<{ cursor: string; pending: string | null }, [string]>(
        "SELECT cursor, pending FROM planner_event_cursors WHERE taskId = ?",
      )
      .get(taskId);
  }

  /** Между совпадением и фактическим запуском источник может измениться или исчезнуть. */
  stageEvent(taskId: string, runId: string, pending: string): boolean {
    const result = this.db
      .query(
        `INSERT INTO planner_event_cursors(taskId, cursor, pending)
         SELECT id, '', ?4 FROM planner_tasks WHERE id = ?3 AND ${EVENT_OWNER}
         ON CONFLICT(taskId) DO UPDATE SET pending = excluded.pending WHERE pending IS NULL`,
      )
      .run(runId, process.pid, taskId, pending);
    return result.changes === 1;
  }

  checkpoint(taskId: string, runId: string, cursor: string): boolean {
    const result = this.db
      .query(
        `INSERT INTO planner_event_cursors(taskId, cursor)
         SELECT id, ?4 FROM planner_tasks WHERE id = ?3 AND ${EVENT_OWNER}
         ON CONFLICT(taskId) DO UPDATE SET cursor = excluded.cursor, pending = NULL`,
      )
      .run(runId, process.pid, taskId, cursor);
    return result.changes === 1;
  }

  semanticSeen(taskId: string): string[] {
    return this.db
      .query<{ hash: string }, [string]>(
        "SELECT hash FROM planner_semantic_seen WHERE taskId = ? ORDER BY seq",
      )
      .all(taskId)
      .map((row) => row.hash);
  }

  /** Повтор не меняет порядок вытеснения. Владельца проверяем и для пустой пачки. */
  rememberSemantic(taskId: string, runId: string, hashes: string[]): boolean {
    // В журнал попадают только SHA-256, даже если вызывающий код передал текст события.
    if (!hashes.every((hash) => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash))) {
      return false;
    }
    return this.db
      .transaction(() => {
        const owner = this.db
          .query(
            `SELECT 1 FROM planner_tasks WHERE id = ?3 AND ${EVENT_OWNER}
             AND json_extract(spec,'$.rule.condition.type') = 'semantic'`,
          )
          .get(runId, process.pid, taskId);
        if (!owner) return false;
        if (!hashes.length) return true;
        this.db
          .query(
            `INSERT INTO planner_semantic_seen(taskId, hash)
             SELECT ?, value FROM json_each(?) ORDER BY key
             ON CONFLICT(taskId, hash) DO NOTHING`,
          )
          .run(taskId, JSON.stringify(hashes));
        this.db
          .query(
            `DELETE FROM planner_semantic_seen WHERE taskId = ?1 AND seq < (
               SELECT seq FROM planner_semantic_seen WHERE taskId = ?1
               ORDER BY seq DESC LIMIT 1 OFFSET ?2)`,
          )
          .run(taskId, SEMANTIC_LIMIT - 1);
        return true;
      })
      .immediate();
  }

  /** Перенос проверки не должен отодвинуть сигнал, поступивший во время запуска. */
  postposeEvent(taskId: string, runId: string, nextAt: number): void {
    this.db
      .query(
        `UPDATE planner_tasks SET nextAt = ?4 WHERE id = ?3 AND ${EVENT_OWNER}
         AND state = 'active' AND (NOT (${SIGNAL_SOURCE}) OR nextAt IS NULL OR nextAt > ?4)`,
      )
      .run(runId, process.pid, taskId, nextAt);
  }

  /** Освобождаем только ещё выполняющуюся проверку, сохраняя nextAt и ревизию. */
  quiet(runId: string): void {
    this.db
      .transaction(() => {
        const result = this.db
          .query(`UPDATE planner_tasks SET runId = NULL WHERE ${EVENT_OWNER}`)
          .run(runId, process.pid);
        if (result.changes) this.db.query("DELETE FROM planner_runs WHERE id = ?").run(runId);
      })
      .immediate();
  }

  /** При переполнении отказываем новому событию, не теряя уже принятые. */
  emitEvent(
    taskId: string,
    sessionId: string,
    id: string,
    text: string,
    now: number,
    name: string,
  ): boolean {
    return this.db
      .transaction(() => {
        const result = this.db
          .query(
            `INSERT INTO planner_signals(taskId, id, text, receivedAt)
             SELECT id, ?3, ?4, ?5 FROM planner_tasks
             WHERE id = ?1 AND sessionId = ?2 AND state = 'active'
               AND json_extract(spec,'$.rule.type') = 'event' AND ${SIGNAL_SOURCE}
               AND json_extract(spec,'$.rule.source.name') = ?6 COLLATE BINARY
               AND (SELECT count(*) FROM planner_signals WHERE taskId = ?1 AND text IS NOT NULL) < ?7
             ON CONFLICT(taskId, id) DO NOTHING`,
          )
          .run(taskId, sessionId, id, text, now, name, SIGNAL_LIMIT);
        if (!result.changes) return false;
        this.syncSignals(taskId, now);
        return true;
      })
      .immediate();
  }

  eventSignals(taskId: string): Array<{ id: string; text: string }> {
    return this.db
      .query<{ id: string; text: string }, [string]>(
        `SELECT id, text FROM planner_signals
         WHERE taskId = ? AND text IS NOT NULL ORDER BY seq LIMIT 20`,
      )
      .all(taskId);
  }

  ackSignals(taskId: string, runId: string, ids: string[], now: number): boolean {
    return this.db
      .transaction(() => {
        const owner = this.db
          .query(
            `SELECT 1 FROM planner_tasks WHERE id = ?3 AND ${EVENT_OWNER} AND ${SIGNAL_SOURCE}`,
          )
          .get(runId, process.pid, taskId);
        if (!owner) return false;
        this.db
          .query(
            `UPDATE planner_signals SET text = NULL
             WHERE taskId = ? AND id IN (SELECT value FROM json_each(?))`,
          )
          .run(taskId, JSON.stringify(ids));
        this.syncSignals(taskId, now);
        return true;
      })
      .immediate();
  }

  /** Храним последние SIGNAL_LIMIT идентификаторов и все непрочитанные сообщения.
   * Порядок задаёт seq, даже при переводе часов. */
  private syncSignals(taskId: string, now: number): void {
    this.db
      .query(
        `DELETE FROM planner_signals WHERE taskId = ?1 AND text IS NULL AND seq < (
          SELECT seq FROM planner_signals WHERE taskId = ?1 ORDER BY seq DESC LIMIT 1 OFFSET ?2)`,
      )
      .run(taskId, SIGNAL_LIMIT - 1);
    this.db
      .query(
        `UPDATE planner_tasks SET nextAt = CASE WHEN EXISTS (
           SELECT 1 FROM planner_signals WHERE taskId = ?1 AND text IS NOT NULL
         ) THEN min(coalesce(nextAt, ?2), ?2) END
         WHERE id = ?1 AND state = 'active'`,
      )
      .run(taskId, now);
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

  /** Закрытие и повтор конкурируют за ту же попытку. NULL body блокирует и старые клиенты. */
  resolveUnknown(
    sessionId: string,
    runId: string,
    attempt: number,
    decision: Exclude<EffectDecision, "retry">,
    taskId?: string,
  ): boolean {
    if (decision !== "verified" && decision !== "abandon") return false;
    return this.db
      .transaction(() => {
        const result = this.db
          .query(`INSERT INTO planner_delivery_decisions(runId,attempt,sessionId,outcome,decision,actor,resolvedAt)
      SELECT id,attempt,sessionId,telegram,?,sessionId,? FROM planner_runs
      WHERE id=? AND attempt=? AND sessionId=? AND status='ok' AND telegram='unknown' AND (? IS NULL OR taskId=?)
      ON CONFLICT DO NOTHING`)
          .run(decision, Date.now(), runId, attempt, sessionId, taskId ?? null, taskId ?? null);
        if (!result.changes) return false;
        this.db
          .query("UPDATE planner_runs SET body=NULL WHERE id=? AND attempt=?")
          .run(runId, attempt);
        return true;
      })
      .immediate();
  }

  retryable(runId: string, attempt: number) {
    // Ноль после восстановления — номер утрачен. Разрешена только сверка.
    if (attempt < 1) return null;
    const row = this.db
      .query<{ taskId: string; recipient: string; body: string }, [string, number]>(
        `SELECT taskId, recipient, body FROM planner_runs
       WHERE id = ? AND status = 'ok' AND telegram IN ('unknown','failed')
       AND attempt = ? AND recipient IS NOT NULL AND body IS NOT NULL
       AND NOT EXISTS(SELECT 1 FROM automation_cutovers WHERE taskId=planner_runs.taskId)
       AND NOT EXISTS(SELECT 1 FROM planner_delivery_decisions d WHERE d.runId=planner_runs.id AND d.attempt=planner_runs.attempt)`,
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
    if (attempt < 1) return false;
    return this.db
      .transaction(() => {
        const previous = this.db
          .query<{ telegram: string; sessionId: string }, [string, number]>(
            "SELECT telegram,sessionId FROM planner_runs WHERE id=? AND attempt=?",
          )
          .get(runId, attempt);
        if (!previous) return false;
        const result = this.db
          .query(`UPDATE planner_runs SET telegram='sending', pid=?, attempt=attempt+1
        WHERE id=? AND status='ok' AND telegram IN ('unknown','failed')
          AND attempt=? AND body IS NOT NULL
          AND NOT EXISTS(SELECT 1 FROM automation_cutovers WHERE taskId=planner_runs.taskId)
          AND NOT EXISTS(SELECT 1 FROM planner_delivery_decisions d WHERE d.runId=planner_runs.id AND d.attempt=planner_runs.attempt)`)
          .run(process.pid, runId, attempt);
        if (!result.changes) return false;
        if (previous.telegram === "unknown") {
          this.db
            .query(`INSERT INTO planner_delivery_decisions(runId,attempt,sessionId,outcome,decision,actor,resolvedAt)
          VALUES(?,?,?,'unknown','retry',?,?)`)
            .run(runId, attempt, previous.sessionId, previous.sessionId, Date.now());
        }
        return true;
      })
      .immediate();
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
