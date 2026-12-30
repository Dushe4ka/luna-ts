import type { Database } from "bun:sqlite";

export interface ChannelJob {
  seq: number;
  binding: string;
  event: string;
  session: string;
  body: string;
  received: number;
  /** Permission under which the update was accepted, including shared desktop chats. */
  grant_version: string | null;
  /** Additional permission used to read desktop context in a native Telegram chat. */
  history_version: string | null;
  thread_id?: number | null;
  /** Session-local D8 ids only. Never store the transport URL or token. */
  material_ids?: string | null;
  control?: string | null;
  /** 1 — приоритет над обычной очередью. В пределах приоритета сохраняется FIFO. */
  now?: number;
  extra_attachments?: number;
  context_key?: string | null;
  state: string;
  result: string;
}

type QueueMode = "queue" | "interrupt";
const localJob = "binding IN ('local:desktop','local:orb','local:tui')";
const clearLocal = "body='', control=NULL, material_ids=NULL";

// Match Desktop grouping without scanning every session. Keep this expression
// identical in the index and the lookup so SQLite can use the index directly.
const chatProject = `CASE WHEN json_valid(meta) THEN
  CASE WHEN json_extract(meta,'$.taskTree.workdir')=workdir AND json_type(meta,'$.taskTree.projectRoot')='text'
  THEN json_extract(meta,'$.taskTree.projectRoot') ELSE workdir END END`;

const CHANNEL_BASE = [
  `CREATE TABLE IF NOT EXISTS channel_subscriptions(owner TEXT,session TEXT,automation TEXT,version INTEGER,mode TEXT,revision TEXT,PRIMARY KEY(owner,session,automation))`,
  `CREATE TABLE IF NOT EXISTS channel_batches(batch TEXT PRIMARY KEY,binding TEXT,session TEXT,groupKey TEXT,targets TEXT,due INTEGER)`,
  `CREATE INDEX IF NOT EXISTS channel_batch_key ON channel_batches(groupKey,due)`,
  `CREATE TABLE IF NOT EXISTS channel_parts(binding TEXT,event TEXT,batch TEXT,received INTEGER,payload TEXT,PRIMARY KEY(binding,event))`,
  `CREATE INDEX IF NOT EXISTS channel_batch_parts ON channel_parts(batch)`,
  `CREATE TABLE IF NOT EXISTS channel_routes (
      binding TEXT PRIMARY KEY, config TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS channel_jobs (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, binding TEXT NOT NULL, event TEXT NOT NULL,
      session TEXT NOT NULL, received INTEGER NOT NULL, body TEXT NOT NULL,
      state TEXT NOT NULL, result TEXT NOT NULL DEFAULT '', grant_version TEXT,
      thread_id INTEGER, history_version TEXT, material_ids TEXT, control TEXT,
      context_key TEXT, extra_attachments INTEGER NOT NULL DEFAULT 0, now INTEGER NOT NULL DEFAULT 0, UNIQUE(binding,event))`,
];

const CHANNEL_DEPENDENTS = [
  // One private Telegram topic per conversation and owner. Never store the bot token here.
  `CREATE TABLE IF NOT EXISTS channel_topics (
      binding TEXT NOT NULL, thread INTEGER NOT NULL, session TEXT NOT NULL, version TEXT NOT NULL,
      PRIMARY KEY(binding, thread), UNIQUE(binding, session)) WITHOUT ROWID`,
  `CREATE TRIGGER IF NOT EXISTS channel_topic_deleted AFTER DELETE ON sessions
      BEGIN DELETE FROM channel_topics WHERE session=OLD.id; END`,
  `CREATE TABLE IF NOT EXISTS channel_updates (
      binding TEXT NOT NULL, event TEXT NOT NULL, accepted INTEGER NOT NULL,
      PRIMARY KEY(binding,event)) WITHOUT ROWID`,
  "CREATE INDEX IF NOT EXISTS channel_expiry ON channel_updates(accepted)",
  "CREATE INDEX IF NOT EXISTS channel_recent ON channel_jobs(binding,seq)",
  "CREATE INDEX IF NOT EXISTS channel_queue ON channel_jobs(binding,state,now DESC,seq)",
  `CREATE INDEX IF NOT EXISTS channel_by_session
      ON channel_jobs(session,state,now DESC,seq)`,
  `CREATE TABLE IF NOT EXISTS channel_queue_settings (
      id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL CHECK(mode IN ('queue','interrupt')))`,
  `CREATE TABLE IF NOT EXISTS channel_queue_pauses (
      session TEXT PRIMARY KEY, reason TEXT NOT NULL) WITHOUT ROWID`,
  `CREATE TRIGGER IF NOT EXISTS channel_pause_deleted AFTER DELETE ON sessions
      BEGIN DELETE FROM channel_queue_pauses WHERE session=OLD.id; END`,
  `CREATE INDEX IF NOT EXISTS channel_project ON sessions((${chatProject}), updated DESC, id DESC)`,
  // Пока задание в кэше, решает его текущее состояние. При вытеснении
  // сохраняем только происхождение завершённой реплики, в той же транзакции.
  `CREATE TABLE IF NOT EXISTS channel_standalone (
      session TEXT NOT NULL, event TEXT NOT NULL, binding TEXT NOT NULL, version TEXT NOT NULL,
      PRIMARY KEY(session,event)) WITHOUT ROWID`,
  "CREATE INDEX IF NOT EXISTS channel_standalone_grant ON channel_standalone(binding,version)",
  `CREATE TRIGGER IF NOT EXISTS channel_archive_turn AFTER DELETE ON channel_jobs
      WHEN OLD.state IN ('sent','unknown','failed') AND OLD.session!='' AND OLD.history_version IS NULL
      BEGIN
        INSERT OR IGNORE INTO channel_standalone(session,event,binding,version)
        SELECT id, OLD.event, OLD.binding, json_extract(meta,'$.telegram.version')
        FROM sessions WHERE id=OLD.session AND json_valid(meta)
          AND json_extract(meta,'$.telegram.binding')=OLD.binding
          AND json_type(meta,'$.telegram.version')='text'
          AND (OLD.grant_version IS NULL OR OLD.grant_version=json_extract(meta,'$.telegram.version'));
      END`,
  // Повторное использование id после истечения квитанции не наследует разрешение.
  `CREATE TRIGGER IF NOT EXISTS channel_replace_turn AFTER INSERT ON channel_jobs
      WHEN NEW.session!=''
      BEGIN DELETE FROM channel_standalone
        WHERE session=NEW.session AND event=NEW.event AND binding=NEW.binding; END`,
  // Keep the idempotency receipts only. This also runs for CLI deletes and cascades.
  `CREATE TRIGGER IF NOT EXISTS channel_workflow_deleted AFTER DELETE ON sessions
      BEGIN
        UPDATE channel_parts SET payload=NULL,batch=NULL WHERE batch IN (SELECT batch FROM channel_batches WHERE session=OLD.id);
        DELETE FROM channel_batches WHERE session=OLD.id;
        DELETE FROM channel_subscriptions WHERE session=OLD.id;
      END`,
  `CREATE TRIGGER IF NOT EXISTS channel_session_deleted AFTER DELETE ON sessions
      BEGIN DELETE FROM channel_jobs WHERE session=OLD.id; END`,
  `CREATE TRIGGER IF NOT EXISTS channel_standalone_deleted AFTER DELETE ON sessions
      BEGIN DELETE FROM channel_standalone WHERE session=OLD.id; END`,
];

// SQLite сохраняет CREATE без IF NOT EXISTS. Сверяем все определения, включая
// триггеры. Даже разница в пробелах после ALTER отправляет нас на обычный путь миграции.
const CHANNEL_DEFINITIONS = [...CHANNEL_BASE, ...CHANNEL_DEPENDENTS].map((sql) =>
  sql.replace(" IF NOT EXISTS", ""),
);

/** Same SQLite transaction as sessions and turn_started. No second worker or polling timer. */
export class ChannelStore {
  constructor(private db: Database) {
    // Replace the archive trigger atomically with the migration, also on concurrent opens.
    db.transaction(() => this.init()).immediate();
  }

  setWorkflowSubscription(
    owner: string,
    session: string,
    automation: string,
    version: number,
    mode: "chat" | "only" | "off",
  ) {
    if (mode === "off") {
      this.db.run(
        "DELETE FROM channel_subscriptions WHERE owner=? AND session=? AND automation=?",
        [owner, session, automation],
      );
      return;
    }
    this.db.run("INSERT OR REPLACE INTO channel_subscriptions VALUES(?,?,?,?,?,?)", [
      owner,
      session,
      automation,
      version,
      mode,
      crypto.randomUUID(),
    ]);
  }
  workflowSubscriptions(owner: string, session: string) {
    return this.db
      .query<
        { automation: string; version: number; mode: "chat" | "only"; revision: string },
        [string, string]
      >(
        "SELECT automation,version,mode,revision FROM channel_subscriptions WHERE owner=? AND session=? ORDER BY automation",
      )
      .all(owner, session);
  }
  receivedPart(binding: string, event: string) {
    return !!this.db
      .query("SELECT 1 FROM channel_parts WHERE binding=? AND event=?")
      .get(binding, event);
  }
  /** Состав группы, срок и оба назначения фиксируются до подтверждения offset. */
  receivePart(
    binding: string,
    event: string,
    session: string,
    groupKey: string,
    targets: string | undefined,
    payload: string,
    now: number,
    delay: number,
  ) {
    return this.db
      .transaction(() => {
        if (this.receivedPart(binding, event)) return;
        const previous = this.db
          .query<{ batch: string }, [string, number]>(
            "SELECT batch FROM channel_batches WHERE groupKey=? AND due>?",
          )
          .get(groupKey, now);
        // После отписки продолжаем уже принятый альбом с исходными назначениями.
        const batch = previous?.batch ?? crypto.randomUUID();
        if (previous) {
          this.db.run("UPDATE channel_batches SET due=? WHERE batch=?", [now + delay, batch]);
        } else {
          if (!targets) return;
          this.db.run("INSERT INTO channel_batches VALUES(?,?,?,?,?,?)", [
            batch,
            binding,
            session,
            groupKey,
            targets,
            now + delay,
          ]);
        }
        this.db.run("INSERT INTO channel_parts VALUES(?,?,?,?,?)", [
          binding,
          event,
          batch,
          now,
          payload,
        ]);
        return batch;
      })
      .immediate();
  }
  pendingBatches(binding: string) {
    return this.db
      .query<{ batch: string; session: string; targets: string; due: number }, [string]>(
        "SELECT batch,session,targets,due FROM channel_batches WHERE binding=? ORDER BY due",
      )
      .all(binding);
  }
  batchParts(batch: string) {
    return this.db
      .query<{ payload: string }, [string]>(
        "SELECT payload FROM channel_parts WHERE batch=? ORDER BY rowid",
      )
      .all(batch);
  }
  finishBatch(batch: string) {
    this.db
      .transaction(() => {
        this.db.run("UPDATE channel_parts SET payload=NULL,batch=NULL WHERE batch=?", [batch]);
        this.db.run("DELETE FROM channel_batches WHERE batch=?", [batch]);
        this.db.run("DELETE FROM channel_parts WHERE batch IS NULL AND received<?", [
          Date.now() - 86400000,
        ]);
      })
      .immediate();
  }

  private init() {
    const db = this.db;
    // Полное совпадение схемы уже гарантирует состав колонок channel_jobs.
    const definitions = db
      .query<{ sql: string }, []>("SELECT sql FROM sqlite_schema WHERE name GLOB 'channel_*'")
      .all();
    if (definitions.length >= CHANNEL_DEFINITIONS.length) {
      const installed = new Set(definitions.map(({ sql }) => sql));
      if (CHANNEL_DEFINITIONS.every((sql) => installed.has(sql))) return;
    }

    const columns = db.query<{ name: string }, []>("PRAGMA table_info(channel_jobs)").all();
    for (const sql of CHANNEL_BASE) db.run(sql);
    if (columns.length > 0) this.migrateJobs(columns);
    for (const sql of CHANNEL_DEPENDENTS) db.run(sql);
  }

  private migrateJobs(columns: { name: string }[]) {
    const db = this.db;
    if (!columns.some((column) => column.name === "context_key"))
      db.run("ALTER TABLE channel_jobs ADD COLUMN context_key TEXT");
    if (!columns.some((column) => column.name === "extra_attachments"))
      db.run("ALTER TABLE channel_jobs ADD COLUMN extra_attachments INTEGER NOT NULL DEFAULT 0");
    if (!columns.some((column) => column.name === "now")) {
      db.run("ALTER TABLE channel_jobs ADD COLUMN now INTEGER NOT NULL DEFAULT 0");
      db.run("DROP INDEX IF EXISTS channel_queue");
      db.run("DROP TRIGGER IF EXISTS channel_replace_turn");
    }
    if (!columns.some((column) => column.name === "material_ids"))
      db.run("ALTER TABLE channel_jobs ADD COLUMN material_ids TEXT");
    if (!columns.some((column) => column.name === "control"))
      db.run("ALTER TABLE channel_jobs ADD COLUMN control TEXT");
    if (!columns.some((column) => column.name === "grant_version"))
      db.run("ALTER TABLE channel_jobs ADD COLUMN grant_version TEXT");
    if (!columns.some((column) => column.name === "thread_id"))
      db.run("ALTER TABLE channel_jobs ADD COLUMN thread_id INTEGER");
    if (!columns.some((column) => column.name === "history_version")) {
      db.run("ALTER TABLE channel_jobs ADD COLUMN history_version TEXT");
      // Старый bindHistory затирал исходную версию только в собственном чате бота.
      // Сохраняем отличающуюся версию как обязательную зависимость, даже после рестарта.
      db.run(`UPDATE channel_jobs AS j SET history_version=j.grant_version,
          grant_version=json_extract(s.meta,'$.telegram.version')
        FROM sessions AS s WHERE s.id=j.session AND j.grant_version IS NOT NULL
          AND json_valid(s.meta) AND json_extract(s.meta,'$.telegram.binding')=j.binding
          AND json_type(s.meta,'$.telegram.version')='text'
          AND j.grant_version!=json_extract(s.meta,'$.telegram.version')`);
      db.run("DROP TRIGGER IF EXISTS channel_archive_turn");
    }
  }

  /** Only when the same owner's grant remains active across a change of access. */
  rotateProjectChats(binding: string, path: string, from: string, to: string, personal = false) {
    // В Личном project — явный JSON null. Отсутствующее поле не подходит.
    const project = personal
      ? "json_type(meta,'$.telegram.project')='null'"
      : "json_extract(meta,'$.telegram.project')=?";
    const owned = `workdir=? AND json_extract(meta,'$.telegram.binding')=?
        AND ${project} AND json_extract(meta,'$.telegram.version')=?`;
    const args = personal ? [path, binding, from] : [path, binding, path, from];
    // Preserve only completed phone-only turns. No queued commands, desktop
    // context, approvals or schedules survive a change of access level.
    this.db
      .query(`UPDATE channel_standalone SET version=? WHERE binding=? AND version=?
      AND session IN (SELECT id FROM sessions WHERE ${owned})`)
      .run(to, binding, from, ...args);
    this.db
      .query(`UPDATE channel_jobs SET grant_version=? WHERE binding=? AND (grant_version=? OR grant_version IS NULL)
      AND history_version IS NULL AND state IN ('sent','unknown','failed')
      AND session IN (SELECT id FROM sessions WHERE ${owned})`)
      .run(to, binding, from, ...args);
    // Старые задания без grant_version проверяют версию по метаданным сессии.
    // Отзываем их в той же транзакции ДО смены версии диалога.
    this.invalidate(binding, from);
    this.db
      .query(`UPDATE sessions SET meta=json_set(meta,'$.telegram.version',?) WHERE ${owned}`)
      .run(to, ...args);
  }
  bindingsForProject(path: string) {
    return this.db
      .query<{ binding: string }, [string, string]>(
        `SELECT binding FROM channel_routes WHERE json_extract(config, '$.personal.path') = ? OR EXISTS (
        SELECT 1 FROM json_each(config, '$.projects') WHERE json_extract(value, '$.path') = ?)`,
      )
      .all(path, path);
  }
  /** Index-backed page of conversation IDs. Never load entire transcripts for a menu. */
  chats(
    path: string,
    binding: string,
    version: string,
    shared: boolean,
    offset: number,
    count: number,
    query?: string,
  ) {
    const statement = this.db.query<
      { id: string; title: string | null },
      [string, string, string, number, number, number]
    >(
      `SELECT id,title FROM sessions WHERE (${chatProject})=?
      AND (parent_id IS NULL OR json_extract(meta,'$.kind')='fork')
      AND coalesce(json_extract(meta,'$.kind'),'')!='subagent'
      AND json_extract(meta,'$.thread.deletedAt') IS NULL
      AND NOT coalesce(json_extract(meta,'$.thread.editPending'),0)
      AND NOT coalesce(json_extract(meta,'$.forkStatePending'),0)
      AND ((json_extract(meta,'$.telegram.binding')=? AND json_extract(meta,'$.telegram.version')=?)
          OR (? AND json_type(meta,'$.telegram') IS NULL))
      AND EXISTS(SELECT 1 FROM events WHERE session_id=sessions.id AND type='user')
      ORDER BY updated DESC, id DESC LIMIT ? OFFSET ?`,
    );
    if (!query)
      return statement
        .all(path, binding, version, Number(shared), count, offset)
        .map(({ id }) => ({ id }));
    // SQLite NOCASE does not fold Cyrillic. Stream titles in recency order, never load messages.
    const matches: { id: string }[] = [];
    const needle = query.normalize("NFC").toLowerCase();
    for (const { id, title } of statement.iterate(path, binding, version, Number(shared), -1, 0)) {
      if (!title?.normalize("NFC").toLowerCase().includes(needle)) continue;
      if (offset > 0) {
        offset--;
        continue;
      }
      matches.push({ id });
      if (matches.length >= count) break;
    }
    return matches;
  }

  config(binding: string): string | undefined {
    return this.db
      .query<{ config: string }, [string]>("SELECT config FROM channel_routes WHERE binding=?")
      .get(binding)?.config;
  }
  save(binding: string, config: string) {
    this.db.query("INSERT OR REPLACE INTO channel_routes VALUES (?,?)").run(binding, config);
  }
  topic(binding: string, thread: number) {
    return this.db
      .query<{ session: string; version: string }, [string, number]>(
        "SELECT session,version FROM channel_topics WHERE binding=? AND thread=?",
      )
      .get(binding, thread);
  }
  topicFor(binding: string, session: string) {
    return this.db
      .query<{ thread: number; version: string }, [string, string]>(
        "SELECT thread,version FROM channel_topics WHERE binding=? AND session=?",
      )
      .get(binding, session);
  }
  bindTopic(binding: string, thread: number, session: string, version: string) {
    return !!this.db
      .query("INSERT OR IGNORE INTO channel_topics(binding,thread,session,version) VALUES(?,?,?,?)")
      .run(binding, thread, session, version).changes;
  }
  forgetTopic(binding: string, thread: number) {
    this.db.query("DELETE FROM channel_topics WHERE binding=? AND thread=?").run(binding, thread);
  }
  revoke(binding: string) {
    this.db.transaction(() => {
      this.db.query("DELETE FROM channel_batches WHERE binding=?").run(binding);
      this.db.query("DELETE FROM channel_parts WHERE binding=?").run(binding);
      this.db
        .query("DELETE FROM channel_subscriptions WHERE json_extract(owner,'$[1]')=?")
        .run(binding);
      this.db.query("DELETE FROM channel_updates WHERE binding=?").run(binding);
      this.db.query("DELETE FROM channel_topics WHERE binding=?").run(binding);
      this.db.query("DELETE FROM channel_routes WHERE binding=?").run(binding);
      this.db.query("DELETE FROM channel_jobs WHERE binding=?").run(binding);
      this.db.query("DELETE FROM channel_standalone WHERE binding=?").run(binding);
    })();
  }
  invalidate(binding: string, version: string) {
    this.db.transaction(() => {
      this.db
        .query("DELETE FROM channel_topics WHERE binding=? AND version=?")
        .run(binding, version);
      this.db
        .query(`UPDATE channel_jobs SET state='revoked',body='',result=''
        WHERE binding=?1 AND (grant_version=?2 OR history_version=?2 OR
          (grant_version IS NULL AND EXISTS (SELECT 1 FROM sessions
            WHERE id=channel_jobs.session AND json_valid(meta)
              AND json_extract(meta,'$.telegram.version')=?2)))`)
        .run(binding, version);
      this.db
        .query("DELETE FROM channel_standalone WHERE binding=? AND version=?")
        .run(binding, version);
    })();
  }
  suspend(binding: string) {
    this.db
      .query(
        "UPDATE channel_jobs SET state='cancelled',body='' WHERE binding=? AND state IN ('queued','starting','running','sending')",
      )
      .run(binding);
  }
  recover(binding: string) {
    this.db
      .query(`DELETE FROM channel_jobs WHERE binding=? AND session!=''
        AND NOT EXISTS (SELECT 1 FROM sessions WHERE id=channel_jobs.session)`)
      .run(binding);
    // No user event or tool call can precede the atomic move to running.
    // Retain both versions so the gateway rechecks them before retrying.
    this.db
      .query("UPDATE channel_jobs SET state='queued' WHERE binding=? AND state='starting'")
      .run(binding);
    // A crash during a tool call or delivery is not a reason to repeat that action.
    this.db
      .query(
        "UPDATE channel_jobs SET state='interrupted', body='' WHERE binding=? AND state IN ('running','sending')",
      )
      .run(binding);
  }
  enqueue(
    binding: string,
    event: string,
    session: string,
    received: number,
    body: string,
    version?: string,
    thread?: number,
    materialIds: readonly string[] = [],
    control: "limited" | "session" | "ask" | "full" = "limited",
    historyVersion?: string,
  ): boolean {
    return (
      this.insertJob({
        binding,
        event,
        session,
        received,
        body,
        grant_version: version ?? null,
        history_version: historyVersion ?? null,
        thread_id: thread ?? null,
        material_ids: materialIds.length ? JSON.stringify(materialIds) : null,
        control,
      }) !== null
    );
  }

  putLocal(
    session: string,
    source: "desktop" | "orb" | "tui",
    requestId: string,
    body: string,
    context: string,
  ): number | null {
    const payload = JSON.parse(context)?.body;
    const ids = payload?.material_ids;
    const extra =
      (Array.isArray(payload?.images) ? payload.images.length : 0) +
      (Array.isArray(payload?.ocr_ids) ? payload.ocr_ids.length : 0);
    if (ids !== undefined && (!Array.isArray(ids) || ids.some((id) => typeof id !== "string"))) {
      throw new TypeError("Invalid material_ids");
    }
    return this.db
      .transaction(() => {
        if (!this.db.query("SELECT 1 FROM sessions WHERE id=?").get(session)) return null;
        return this.insertJob({
          binding: `local:${source}`,
          // Квитанция и запись задания используют один ключ (binding,event).
          event: JSON.stringify([session, requestId]),
          session,
          received: Date.now(),
          body,
          grant_version: null,
          history_version: null,
          material_ids: ids?.length ? JSON.stringify(ids) : null,
          control: context,
          extra_attachments: extra,
        });
      })
      .immediate();
  }

  private insertJob(job: Omit<ChannelJob, "seq" | "state" | "result" | "now">): number | null {
    const { binding, event } = job;
    // The 256-row transcript cache must not determine idempotency. Keep IDs
    // longer than Telegram's update lifetime without duplicating message text.
    const now = Date.now();
    const seen = this.db
      .query("INSERT OR IGNORE INTO channel_updates VALUES(?,?,?)")
      .run(binding, event, now);
    if (!seen.changes) return null;
    this.db.query("DELETE FROM channel_updates WHERE accepted < ?").run(now - 48 * 60 * 60_000);
    const { changes, lastInsertRowid } = this.db
      .query(
        "INSERT OR IGNORE INTO channel_jobs(binding,event,session,received,body,state,grant_version,thread_id,material_ids,control,history_version,extra_attachments) VALUES(?,?,?,?,?,'queued',?,?,?,?,?,?)",
      )
      .run(
        binding,
        event,
        job.session,
        job.received,
        job.body,
        job.grant_version,
        job.thread_id ?? null,
        job.material_ids ?? null,
        job.control ?? null,
        job.history_version,
        job.extra_attachments ?? 0,
      );
    if (changes)
      this.db
        .query(
          `DELETE FROM channel_jobs WHERE binding=? AND seq < (SELECT seq FROM channel_jobs WHERE binding=? ORDER BY seq DESC LIMIT 1 OFFSET 255) AND state NOT IN ('starting','running','queued','sending')`,
        )
        .run(binding, binding);
    return changes ? Number(lastInsertRowid) : null;
  }
  exists(binding: string, event: string) {
    return !!this.db
      .query("SELECT 1 FROM channel_updates WHERE binding=? AND event=?")
      .get(binding, event);
  }
  queue(binding: string) {
    return this.db
      .query<ChannelJob, [string]>(
        "SELECT * FROM channel_jobs WHERE binding=? AND state='queued' ORDER BY now DESC,seq LIMIT 17",
      )
      .all(binding);
  }

  pending(session: string): ChannelJob[] {
    return this.db
      .query<ChannelJob, [string]>(
        "SELECT * FROM channel_jobs WHERE session=? AND state='queued' ORDER BY now DESC,seq",
      )
      .all(session);
  }

  // Не поднимать в память изображения из control при открытии списка или при проверке FIFO.
  pendingPreview(session: string) {
    return this.db
      .query<
        Pick<ChannelJob, "seq" | "now" | "binding" | "body" | "material_ids" | "extra_attachments">,
        [string]
      >(
        "SELECT seq,now,binding,body,material_ids,extra_attachments FROM channel_jobs WHERE session=? AND state='queued' ORDER BY now DESC,seq",
      )
      .all(session);
  }

  pendingKey(session: string) {
    return this.db
      .query<Pick<ChannelJob, "seq" | "now" | "binding">, [string]>(
        "SELECT seq,now,binding FROM channel_jobs WHERE session=? AND state='queued' ORDER BY now DESC,seq LIMIT 1",
      )
      .get(session);
  }

  pendingHead(session: string): ChannelJob | null {
    return this.db
      .query<ChannelJob, [string]>(
        "SELECT * FROM channel_jobs WHERE session=? AND state='queued' ORDER BY now DESC,seq LIMIT 1",
      )
      .get(session);
  }

  hasPending(session: string): boolean {
    return !!this.db
      .query("SELECT 1 FROM channel_jobs WHERE session=? AND state='queued' LIMIT 1")
      .get(session);
  }

  /** Включая приостановленные очереди вне кэша сессий, без чтения текста и вложений. */
  pendingWorkdirs(): string[] {
    return this.db
      .query<{ workdir: string }, []>(
        `SELECT DISTINCT s.workdir FROM channel_jobs j JOIN sessions s ON s.id=j.session
         WHERE j.state IN ('queued','starting','running')`,
      )
      .all()
      .map((row) => row.workdir);
  }

  pendingSessions(): string[] {
    return this.db
      .query<{ session: string }, []>(
        `SELECT session FROM channel_jobs WHERE state='queued' AND session!=''
         GROUP BY session ORDER BY min(seq)`,
      )
      .all()
      .map((row) => row.session);
  }

  setPending(
    session: string,
    seq: number,
    action: "remove" | "now" | "follow" | "edit",
    content?: string,
  ): boolean {
    const target = "WHERE session=? AND seq=? AND state='queued'";
    if (action === "edit") {
      if (content === undefined) return false;
      return !!this.db.query(`UPDATE channel_jobs SET body=? ${target}`).run(content, session, seq)
        .changes;
    }
    if (action === "now" || action === "follow") {
      // Устаревшая кнопка не должна снимать приоритет с другого сообщения.
      return this.db
        .transaction(() => {
          const updated = this.db
            .query(`UPDATE channel_jobs SET now=1 ${target}`)
            .run(session, seq);
          if (!updated.changes) return false;
          // Быстрые сообщения одного канала сохраняют приоритет и порядок seq.
          // Явное «Сейчас» по-прежнему выбирает одну конкретную запись.
          if (action === "follow") {
            this.db
              .query(`UPDATE channel_jobs SET now=0 WHERE session=?
              AND state IN ('queued','starting') AND now=1 AND binding!=
              (SELECT binding FROM channel_jobs WHERE seq=?)`)
              .run(session, seq);
          } else {
            this.db
              .query(`UPDATE channel_jobs SET now=0 WHERE session=?
              AND state IN ('queued','starting') AND now=1 AND seq!=?`)
              .run(session, seq);
          }
          return true;
        })
        .immediate();
    }
    // Telegram освобождает вложения отменённого задания через discarded().
    return !!this.db
      .query(`UPDATE channel_jobs SET state='cancelled', body='',
        control=CASE WHEN ${localJob} THEN NULL ELSE control END,
        material_ids=CASE WHEN ${localJob} THEN NULL ELSE material_ids END ${target}`)
      .run(session, seq).changes;
  }

  resetPriority(session: string): void {
    this.db
      .query(
        "UPDATE channel_jobs SET now=0 WHERE session=? AND state IN ('queued','starting') AND now=1",
      )
      .run(session);
  }

  stampChannel(session: string, key: string, seq?: number): void {
    this.db
      .query(`UPDATE channel_jobs SET context_key=?1
      WHERE session=?2 AND state='queued' AND NOT (${localJob}) AND (?3 IS NULL OR seq=?3)`)
      .run(key, session, seq ?? null);
  }

  restampLocal(session: string, stamp: string): void {
    this.db
      .query(`UPDATE channel_jobs SET control=json_set(control,'$.stamp',?)
        WHERE session=? AND state='queued' AND ${localJob}`)
      .run(stamp, session);
  }

  queueMode(): QueueMode {
    return (
      this.db
        .query<{ mode: QueueMode }, []>("SELECT mode FROM channel_queue_settings WHERE id=1")
        .get()?.mode ?? "queue"
    );
  }

  setQueueMode(mode: QueueMode): void {
    this.db.query("INSERT OR REPLACE INTO channel_queue_settings(id,mode) VALUES(1,?)").run(mode);
  }

  pauseReason(session: string): string | null {
    return (
      this.db
        .query<{ reason: string }, [string]>(
          "SELECT reason FROM channel_queue_pauses WHERE session=?",
        )
        .get(session)?.reason ?? null
    );
  }

  pauseQueue(session: string, reason: string | null): void {
    if (reason === null) {
      this.db.query("DELETE FROM channel_queue_pauses WHERE session=?").run(session);
      return;
    }
    this.db
      .query(`INSERT OR REPLACE INTO channel_queue_pauses(session,reason)
        SELECT id,? FROM sessions WHERE id=?`)
      .run(reason, session);
  }

  claimLocal(seq: number): boolean {
    return !!this.db
      .query(`UPDATE channel_jobs SET state='starting'
        WHERE seq=? AND ${localJob} AND state='queued'
        AND seq=(SELECT head.seq FROM channel_jobs AS head
          WHERE head.session=channel_jobs.session AND head.state='queued'
          ORDER BY head.now DESC,head.seq LIMIT 1)
        AND (now=1 OR NOT EXISTS (SELECT 1 FROM channel_queue_pauses WHERE session=channel_jobs.session))`)
      .run(seq).changes;
  }

  settleLocal(seq: number, state: "queued" | "sent" | "interrupted"): void {
    const target = `WHERE seq=? AND ${localJob} AND state='starting'`;
    if (state === "queued") {
      this.db.query(`UPDATE channel_jobs SET state='queued' ${target}`).run(seq);
      return;
    }
    this.db.query(`UPDATE channel_jobs SET state=?, ${clearLocal} ${target}`).run(state, seq);
  }

  /** Только при запуске сервера, до первой выдачи и до подключения Telegram. */
  recoverLocal(): void {
    const uncertain = "state IN ('starting','running','sending')";
    this.db
      .transaction(() => {
        // На пустой очереди не готовим пять запросов восстановления.
        if (!this.db.query("SELECT 1 FROM channel_jobs LIMIT 1").get()) return;
        // Telegram до running не начинает ход. Возвращаем его в общую FIFO до
        // поиска зависимых сообщений. У локального starting исход уже неизвестен.
        this.db.run(
          `UPDATE channel_jobs SET state='queued' WHERE state='starting' AND NOT (${localJob})`,
        );
        // now разрешён даже на паузе. После сбоя приоритет нужно подтвердить заново.
        this.db.run(`UPDATE channel_jobs SET now=0 WHERE state='queued' AND now=1
          AND session IN (SELECT session FROM channel_jobs WHERE ${uncertain})`);
        this.db
          .query(`INSERT OR IGNORE INTO channel_queue_pauses(session,reason)
          SELECT session,? FROM channel_jobs AS job WHERE ${uncertain}
            AND EXISTS (SELECT 1 FROM channel_jobs AS next
              WHERE next.session=job.session AND next.state='queued')`)
          .run("Предыдущая задача прервана. Проверьте результат перед продолжением.");
        this.db.run(`UPDATE channel_jobs SET state='interrupted', ${clearLocal}
          WHERE ${localJob} AND ${uncertain}`);
        this.db.run(`UPDATE channel_jobs SET state='interrupted', body=''
          WHERE NOT (${localJob}) AND state IN ('running','sending')`);
      })
      .immediate();
  }

  /** Jobs that lost their grant before the agent could claim their drafts. */
  discarded(binding: string) {
    return this.db
      .query<ChannelJob, [string]>(
        "SELECT * FROM channel_jobs WHERE binding=? AND material_ids IS NOT NULL AND state IN ('cancelled','revoked','interrupted')",
      )
      .all(binding);
  }
  releaseDrafts(binding: string, event: string) {
    this.db
      .query("UPDATE channel_jobs SET material_ids=NULL WHERE binding=? AND event=?")
      .run(binding, event);
  }
  /** True only for native Telegram turns independent of any desktop grant. */
  standalone(binding: string, session: string, turnId: string | null | undefined) {
    if (!turnId) return false;
    return !!this.db
      .query(`SELECT 1 FROM sessions AS s
        WHERE s.id=?2 AND json_valid(s.meta) AND json_extract(s.meta,'$.telegram.binding')=?1
          AND json_type(s.meta,'$.telegram.version')='text'
          AND (EXISTS (SELECT 1 FROM channel_jobs AS j
            WHERE j.binding=?1 AND j.session=s.id AND j.event=?3
              AND j.history_version IS NULL
              AND j.state IN ('sent','unknown','failed','sending')
              AND (j.grant_version IS NULL OR j.grant_version=json_extract(s.meta,'$.telegram.version')))
          OR EXISTS (SELECT 1 FROM channel_standalone AS t
            WHERE t.session=s.id AND t.event=?3 AND t.binding=?1
              AND t.version=json_extract(s.meta,'$.telegram.version')))`)
      .get(binding, session, turnId);
  }
  /** Revoking project history must also revoke results that used it in a phone chat. */
  bindHistory(binding: string, event: string, version: string) {
    if (!version) return false;
    return (
      this.db
        .query(`UPDATE channel_jobs SET history_version=?3
         WHERE binding=?1 AND event=?2 AND state IN ('starting','running')
           AND (history_version IS NULL OR history_version=?3)`)
        .run(binding, event, version).changes > 0
    );
  }
  /** Только из транзакции принятия отдельного телефонного хода без истории Desktop. */
  releaseHistory(binding: string, event: string, version: string) {
    this.db
      .query(`UPDATE channel_jobs SET history_version=NULL WHERE binding=? AND event=?
      AND history_version=? AND state='starting' AND control='limited'`)
      .run(binding, event, version);
  }

  pendingMaterialIds() {
    const rows = this.db
      .query<{ material_ids: string }, []>(
        "SELECT material_ids FROM channel_jobs WHERE material_ids IS NOT NULL AND state IN ('queued','starting')",
      )
      .all();
    return new Set(rows.flatMap((row) => JSON.parse(row.material_ids) as string[]));
  }

  /** undefined — весь чат, null — основной диалог бота, число — отдельная тема. */
  latest(binding: string, session: string, threadId?: number | null) {
    return this.db
      .query<ChannelJob, [string, string, number, number | null]>(
        "SELECT * FROM channel_jobs WHERE binding=? AND session=? AND state!='command' AND (?=1 OR thread_id IS ?) ORDER BY seq DESC LIMIT 1",
      )
      .get(binding, session, Number(threadId === undefined), threadId ?? null);
  }
  mark(binding: string, event: string, state: string, result = "") {
    this.db
      .query(
        "UPDATE channel_jobs SET state=?1, result=?2, material_ids=CASE WHEN ?1='running' THEN NULL ELSE material_ids END WHERE binding=?3 AND event=?4 AND state!='revoked'",
      )
      .run(state, result, binding, event);
  }
}
