import type { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  AgentChat,
  AgentRun,
  Material,
  Message,
  messageText,
  SourceRef,
  type TurnAuthor,
  type Usage,
} from "@luna/protocol";
import { LunaError } from "../errors.ts";
import type { AbsPath } from "../platform/paths.ts";
import { AutomationStore } from "./automation.ts";
import { guardLegacyPublication } from "./automation-cutover.ts";
import { AutomationHistory } from "./automation-history.ts";
import { initAutomationSchema } from "./automation-schema.ts";
import { CanvasStore, initCanvasSchema } from "./canvas.ts";
import { ChannelStore } from "./channel.ts";
import { initMaterialSchema, MaterialStore } from "./materials.ts";
import { OcrStore } from "./ocr.ts";
import { initPlannerSchema, PlannerStore } from "./planner.ts";
import { makeTitle } from "./sessions.ts";
import { openSqlite } from "./sqlite.ts";

export { initAutomationReviewSchema } from "./automation-schema.ts";

export const EVENT_SCHEMA_VERSION = 1;

export type RecordType =
  | "turn_started"
  | "scheduled_input"
  | "user"
  | "assistant"
  | "tool_results"
  | "turn_done"
  | "turn_error"
  | "cancelled"
  | "approval"
  | "todos"
  | "compacted"
  | "rewound"
  | "restored"
  | "background_done"
  /** Сервер: запуск закончился, когда за ним никто не следил (уведомление для истории). */
  | "run_done"
  /** Сервер: уведомление Luna (автопрофили), выданное ходу этой сессии. */
  | "luna_notice";

export interface ReminderTurn {
  label: string;
  started: { turn_id: string; author: TurnAuthor };
  message: Message;
  done: { usage: Usage; cost: number; stop_reason: string };
}

export interface SessionInfo {
  id: string;
  workdir: AbsPath;
  title: string;
  created: number;
  updated: number;
  parentId: string | null;
  forkSeq: number | null;
  meta: Record<string, unknown>;
}

export interface EventRecord {
  seq: number;
  ts: number;
  type: RecordType;
  payload: Record<string, unknown>;
}

const DDL = [
  `CREATE TABLE IF NOT EXISTS plugin_operations(
    session_id TEXT NOT NULL, fingerprint TEXT NOT NULL, revision TEXT NOT NULL,
    outcome TEXT NOT NULL, job TEXT, PRIMARY KEY(session_id,fingerprint))`,
  `CREATE TABLE IF NOT EXISTS agent_chats(
    session_id TEXT NOT NULL, run_id TEXT NOT NULL, messages TEXT NOT NULL,
    PRIMARY KEY (session_id,run_id))`,
  `CREATE TABLE IF NOT EXISTS agent_activity(
    session_id TEXT NOT NULL, run_id TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY (session_id,run_id))`,
  `CREATE TABLE IF NOT EXISTS sessions(
     id TEXT PRIMARY KEY, workdir TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
     created REAL NOT NULL, updated REAL NOT NULL, parent_id TEXT, fork_seq INTEGER,
     meta TEXT NOT NULL DEFAULT '{}')`,
  `CREATE TABLE IF NOT EXISTS events(
     session_id TEXT NOT NULL, seq INTEGER NOT NULL, ts REAL NOT NULL, type TEXT NOT NULL,
     payload TEXT NOT NULL, v INTEGER NOT NULL, PRIMARY KEY (session_id, seq))`,
  "CREATE INDEX IF NOT EXISTS sessions_by_workdir ON sessions(workdir, updated)",
];

interface SessionRow {
  id: string;
  workdir: string;
  title: string;
  created: number;
  updated: number;
  parent_id: string | null;
  fork_seq: number | null;
  meta: string | null;
}

interface EventRow {
  seq: number;
  ts: number;
  type: string;
  payload: string;
}

const now = () => Date.now() / 1000;
const newId = () => crypto.randomUUID().replaceAll("-", "").slice(0, 16);

// Условие taskTree в сервере. CASE защищает и построение индекса на старых данных.
const HAS_TASK_TREE = `CASE WHEN json_valid(meta) THEN
  json_extract(meta, '$.taskTree.workdir') = workdir
  AND json_type(meta, '$.taskTree.projectRoot') = 'text' END`;

/** Версия схемы БД (`PRAGMA user_version`); база фаз 1-3 имела 0. */
export const DB_SCHEMA_VERSION = 1;

/** Вызывается под общей блокировкой BEGIN IMMEDIATE при создании схемы журнала. */
function migrate(db: Database): void {
  const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get();
  if ((version?.user_version ?? 0) >= DB_SCHEMA_VERSION) return;
  const columns = db.query<{ name: string }, []>("PRAGMA table_info(sessions)").all();
  if (!columns.some((c) => c.name === "meta")) {
    db.run("ALTER TABLE sessions ADD COLUMN meta TEXT NOT NULL DEFAULT '{}'");
  }
  db.run(`PRAGMA user_version = ${DB_SCHEMA_VERSION}`);
}

function parseMeta(raw: string | null): Record<string, unknown> {
  return JSON.parse(raw || "{}") as Record<string, unknown>;
}

/** Append-only журнал сессий в SQLite (WAL, одна транзакция IMMEDIATE на запись). */
export class EventLog {
  private channelStore?: ChannelStore;
  channels(): ChannelStore {
    if (this.channelStore) return this.channelStore;
    const store = new ChannelStore(this.db);
    // Внешняя транзакция ещё может откатить создание таблиц и триггеров.
    if (!this.db.inTransaction) this.channelStore = store;
    return store;
  }

  private readonly db: Database;
  private readonly path: string;
  private readonly canvases: CanvasStore;
  private readonly schedules: PlannerStore;
  private automationDefinitions?: AutomationStore;
  private materials: MaterialStore | null = null;
  private ocr?: OcrStore;
  private readonly forkListeners = new Set<(id: string) => void>();

  constructor(path: string) {
    this.path = path === ":memory:" ? path : resolve(path);
    if (this.path !== ":memory:") mkdirSync(dirname(this.path), { recursive: true });
    let existingAutomations = false;
    // открытие повторяется на SQLITE_BUSY: см. `openSqlite`
    this.db = openSqlite(this.path, {
      wal: true,
      schema: (db) => {
        for (const statement of DDL) db.run(statement);
        initMaterialSchema(db);
        initCanvasSchema(db);
        initPlannerSchema(db);
        // Migrate existing profiles before serving. A fresh profile pays for the
        // graph schema only when it first uses the workflow API.
        existingAutomations = !!db
          .query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='automation_definitions'")
          .get();
        if (existingAutomations) {
          initAutomationSchema(db);
          guardLegacyPublication(db);
        }
        migrate(db);
        // В старых базах столбец meta появляется только при миграции.
        db.run(`CREATE INDEX IF NOT EXISTS sessions_task_tree
          ON sessions(workdir, updated, created) WHERE ${HAS_TASK_TREE}`);
      },
    });
    this.canvases = new CanvasStore(this.db);
    this.schedules = new PlannerStore(this.db);
    if (existingAutomations) this.automationDefinitions = new AutomationStore(this.db);
  }

  pluginOperation(sessionId: string, fingerprint: string) {
    return this.db
      .query<{ revision: string; outcome: string; job: string | null }, [string, string]>(
        "SELECT revision,outcome,job FROM plugin_operations WHERE session_id=? AND fingerprint=?",
      )
      .get(sessionId, fingerprint);
  }

  /** Записываем только отпечаток и состояние. Конкурирующее согласие устаревает. */
  recordOutcome(
    sessionId: string,
    fingerprint: string,
    expected: string,
    outcome: "submitted" | "finished" | "unknown" | "cancelled",
    job?: string,
  ): string | null {
    const revision = crypto.randomUUID();
    const result =
      expected === "new"
        ? this.db
            .query(
              "INSERT OR IGNORE INTO plugin_operations(session_id,fingerprint,revision,outcome) SELECT id,?,?,? FROM sessions WHERE id=?",
            )
            .run(fingerprint, revision, outcome, sessionId)
        : this.db
            .query(
              "UPDATE plugin_operations SET revision=?,outcome=?,job=? WHERE session_id=? AND fingerprint=? AND revision=?",
            )
            .run(revision, outcome, job ?? null, sessionId, fingerprint, expected);
    return result.changes === 1 ? revision : null;
  }

  ocrStore(): OcrStore {
    this.ocr ??= new OcrStore(this.db);
    return this.ocr;
  }

  canvasStore(): CanvasStore {
    return this.canvases;
  }

  planner(): PlannerStore {
    return this.schedules;
  }

  private readonly lifetime = new AbortController();
  get closed(): AbortSignal {
    return this.lifetime.signal;
  }
  private history?: AutomationHistory;

  automationHistory(): AutomationHistory {
    if (this.history) return this.history;
    this.automations();
    const history = new AutomationHistory(this.db);
    if (!this.db.inTransaction) this.history = history;
    return history;
  }

  hasPublishedAutomations() {
    return this.automationDefinitions?.hasPublished() ?? false;
  }

  automations(): AutomationStore {
    if (this.automationDefinitions) return this.automationDefinitions;
    this.transaction(() => {
      initAutomationSchema(this.db);
      guardLegacyPublication(this.db);
    });
    const store = new AutomationStore(this.db);
    if (!this.db.inTransaction) this.automationDefinitions = store;
    return store;
  }

  /** Схемы исполнителя и истории создаются в одной транзакции при первом обращении. */
  initializeAutomation<T>(factory: (db: Database) => T) {
    this.automations();
    const { runtime, history } = this.transaction(() => {
      const runtime = factory(this.db);
      return { runtime, history: this.history ?? new AutomationHistory(this.db) };
    });
    const committed = !this.db.inTransaction;
    if (committed) this.history = history;
    return { runtime, committed };
  }

  /** Хранилища автоматизаций участвуют в общей транзакции и не закрывают соединение. */
  automationStore<T>(factory: (db: Database) => T): T {
    this.automationHistory();
    return factory(this.db);
  }

  /** Материалы и журнал используют одно соединение для атомарной записи хода. */
  materialStore(options: { quota?: number } = {}): MaterialStore {
    this.materials ??= new MaterialStore(
      this.db,
      this.path === ":memory:" ? null : `${this.path}.materials`,
      options.quota,
    );
    return this.materials;
  }

  /** Отдельно от событий модели. Запоздалое завершение не воскрешает удалённую сессию. */
  recordActivity(run: AgentRun): void {
    this.db
      .query(`INSERT OR REPLACE INTO agent_activity(session_id,run_id,payload)
      SELECT id, ?, ? FROM sessions WHERE id = ?`)
      .run(run.id, JSON.stringify(AgentRun.parse(run)), run.sessionId);
  }

  /** Лента не попадает в общий список запусков. При resume у того же ребёнка новый run_id. */
  recordAgentChat(sessionId: string, runId: string, messages: AgentChat["messages"]): void {
    this.db
      .query(`INSERT OR REPLACE INTO agent_chats(session_id, run_id, messages)
        SELECT session_id, run_id, ? FROM agent_activity WHERE session_id = ? AND run_id = ?`)
      .run(JSON.stringify(messages), sessionId, runId);
  }

  agentMessages(sessionId: string, runId: string): AgentChat["messages"] {
    const row = this.db
      .query<{ messages: string }, [string, string]>(
        "SELECT messages FROM agent_chats WHERE session_id = ? AND run_id = ?",
      )
      .get(sessionId, runId);
    return row ? AgentChat.shape.messages.parse(JSON.parse(row.messages)) : [];
  }

  activity(id: string): AgentRun[] {
    const rows = this.db
      .query<{ payload: string }, [string]>(
        "SELECT payload FROM agent_activity WHERE session_id = ?",
      )
      .all(id);
    return rows
      .flatMap(({ payload }) => {
        try {
          const run = AgentRun.parse(JSON.parse(payload));
          return run.sessionId === id ? [run] : [];
        } catch {
          return [];
        }
      })
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  /** При старте сервера можно проверить таблицу статусов без второго открытия файла. */
  withSessionState<T>(path: string, prepare: (db: Database) => T): T | null {
    if (this.path === ":memory:" || resolve(path) !== this.path || this.db.inTransaction)
      return null;
    return this.transaction(() => prepare(this.db));
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate();
  }

  create(
    workdir: AbsPath,
    opts: {
      title?: string;
      parentId?: string;
      forkSeq?: number;
      id?: string;
      meta?: Record<string, unknown>;
    } = {},
  ): string {
    const id = opts.id ?? newId();
    const ts = now();
    this.db
      .query(
        "INSERT INTO sessions(id, workdir, title, created, updated, parent_id, fork_seq, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        id,
        workdir,
        opts.title ?? "",
        ts,
        ts,
        opts.parentId ?? null,
        opts.forkSeq ?? null,
        JSON.stringify(opts.meta ?? {}),
      );
    return id;
  }

  /**
   * Копия событий сессии до `atSeq` (`null` — все) в новую сессию-ветку, одной транзакцией.
   * Рабочий каталог и заголовок по умолчанию — исходной сессии.
   */
  fork(
    sessionId: string,
    atSeq: number | null,
    opts: { workdir?: AbsPath; title?: string } = {},
  ): string {
    const copiedFiles: string[] = [];
    const write = this.db.transaction(() => {
      const src = this.db
        .query<SessionRow, [string]>("SELECT * FROM sessions WHERE id = ?")
        .get(sessionId);
      if (!src) throw missing(sessionId);
      const rows = this.db
        .query<{ type: string; payload: string }, [string, number | null, number | null]>(
          "SELECT type, payload FROM events WHERE session_id = ? AND (? IS NULL OR seq <= ?) ORDER BY seq",
        )
        .all(sessionId, atSeq, atSeq);
      const childId = newId();
      const ts = now();
      this.db
        .query(
          "INSERT INTO sessions(id, workdir, title, created, updated, parent_id, fork_seq, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          childId,
          opts.workdir ?? src.workdir,
          opts.title ?? src.title,
          ts,
          ts,
          sessionId,
          atSeq,
          JSON.stringify({ kind: "fork" }),
        );
      const insert = this.db.query(
        "INSERT INTO events(session_id, seq, ts, type, payload, v) VALUES (?, ?, ?, ?, ?, ?)",
      );
      let seq = 0;
      for (const row of rows) {
        seq += 1;
        let payload = row.payload;
        if (row.type === "user") {
          payload = this.forkUserPayload(payload, sessionId, childId, copiedFiles);
        } else if (row.type === "assistant" && (opts.workdir ?? src.workdir) === src.workdir) {
          payload = this.forkAssistantPayload(payload, sessionId, childId, copiedFiles);
        }
        insert.run(childId, seq, ts, row.type, payload, EVENT_SCHEMA_VERSION);
      }
      return childId;
    });
    try {
      return write.immediate();
    } catch (err) {
      if (copiedFiles.length > 0) this.materialStore().removeDeletedFiles(copiedFiles);
      throw err;
    }
  }

  private forkAssistantPayload(
    raw: string,
    parentId: string,
    childId: string,
    copiedFiles: string[],
  ): string {
    const payload = JSON.parse(raw) as Record<string, unknown>;
    if (!Array.isArray(payload.sources)) return raw;
    for (const entry of payload.sources) {
      const ref = SourceRef.safeParse(entry?.ref);
      if (!ref.success || ref.data.sessionId !== parentId) continue;
      const { origin } = ref.data;
      // Скан мог быть принят только для OCR, без карточки в событии user.
      if (
        origin.kind === "material" &&
        !this.materialStore().copyInputForFork(parentId, childId, origin.id, copiedFiles)
      )
        continue;
      entry.ref.sessionId = childId;
    }
    return JSON.stringify(payload);
  }

  private forkUserPayload(
    raw: string,
    parentId: string,
    childId: string,
    copiedFiles: string[],
  ): string {
    const payload = JSON.parse(raw) as Record<string, unknown>;
    if (!Array.isArray(payload.materials) || payload.materials.length === 0) return raw;
    const store = this.materialStore();
    const materials = payload.materials.map((card: unknown) => {
      const parsed = Material.safeParse(card);
      if (
        parsed.success &&
        parsed.data.kind === "input" &&
        store.copyInputForFork(parentId, childId, parsed.data.id, copiedFiles)
      ) {
        return { ...parsed.data, sessionId: childId };
      }
      return card;
    });
    return JSON.stringify({ ...payload, materials });
  }

  info(id: string): SessionInfo | null {
    const row = this.db.query<SessionRow, [string]>("SELECT * FROM sessions WHERE id = ?").get(id);
    return row ? toInfo(row) : null;
  }

  /** Последняя сессия с привязкой рабочей копии в том же порядке, что и list. */
  latestTaskTreeSession(workdir: AbsPath): SessionInfo | null {
    const row = this.db
      .query<SessionRow, [string]>(
        `SELECT * FROM sessions WHERE workdir = ? AND ${HAS_TASK_TREE}
         ORDER BY updated DESC, created DESC LIMIT 1`,
      )
      .get(workdir);
    return row ? toInfo(row) : null;
  }

  /** Служебные области автоматизаций не входят в выдачу сессий и обычный prune. */
  list(workdir?: AbsPath, limit = 100): SessionInfo[] {
    const where = workdir === undefined ? "" : "workdir = ? AND ";
    const args: (string | number)[] = workdir === undefined ? [limit] : [workdir, limit];
    return this.db
      .query<SessionRow, (string | number)[]>(
        `SELECT * FROM sessions WHERE ${where}
         CASE WHEN id GLOB 'auto_*' AND json_valid(meta)
              THEN json_extract(meta, '$.kind') IS NOT 'automation' ELSE 1 END
         ORDER BY updated DESC, created DESC LIMIT ?`,
      )
      .all(...args)
      .map(toInfo);
  }

  /** Сессии с `parent_id = id` (ветки, субагенты, фоновые задачи) в порядке создания. */
  children(id: string): SessionInfo[] {
    return this.db
      .query<SessionRow, [string]>("SELECT * FROM sessions WHERE parent_id = ? ORDER BY created")
      .all(id)
      .map(toInfo);
  }

  /** Слить `values` в метаданные сессии (атомарно); неизвестная сессия — не ошибка. */
  setMeta(id: string, values: Record<string, unknown>): void {
    const write = this.db.transaction(() => {
      const row = this.db
        .query<{ meta: string | null }, [string]>("SELECT meta FROM sessions WHERE id = ?")
        .get(id);
      if (!row) return;
      const meta = { ...parseMeta(row.meta), ...values };
      this.db.query("UPDATE sessions SET meta = ? WHERE id = ?").run(JSON.stringify(meta), id);
    });
    write.immediate();
  }

  /**
   * Удалить сессию, её события, запуски субагентов и строки журнала сборок — атомарно.
   * Потомки удаляются рекурсивно, кроме веток (`meta.kind == "fork"`): ветка — отдельный
   * разговор, она остаётся и лишь теряет связь с удалённым родителем (`parent_id = NULL`).
   * Возвращает, существовала ли сессия.
   */
  delete(id: string): boolean {
    const write = this.db.transaction(() => {
      if (!this.db.query("SELECT 1 FROM sessions WHERE id = ?").get(id)) return null;
      const doomed = [id];
      for (let i = 0; i < doomed.length; i++) {
        const kids = this.db
          .query<{ id: string; meta: string | null }, [string]>(
            "SELECT id, meta FROM sessions WHERE parent_id = ?",
          )
          .all(doomed[i] as string);
        for (const kid of kids) {
          if (parseMeta(kid.meta).kind === "fork") {
            this.db.query("UPDATE sessions SET parent_id = NULL WHERE id = ?").run(kid.id);
          } else if (!doomed.includes(kid.id)) {
            doomed.push(kid.id);
          }
        }
      }
      const journal = this.db
        .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'subagent_runs'")
        .get();
      const hasState = this.db
        .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'luna_session_state'")
        .get();
      const materialIds: string[] = [];
      const materialsBySession = this.db.query<{ id: string }, [string]>(
        "SELECT id FROM materials WHERE sessionId = ?",
      );
      for (const sid of doomed.reverse()) {
        for (const material of materialsBySession.all(sid)) materialIds.push(material.id);
        if (hasState) this.db.query("DELETE FROM luna_session_state WHERE thread_id = ?").run(sid);
        this.db.query("DELETE FROM plugin_operations WHERE session_id = ?").run(sid);
        this.db.query("DELETE FROM agent_chats WHERE session_id = ?").run(sid);
        this.db.query("DELETE FROM agent_activity WHERE session_id = ?").run(sid);
        this.db.query("DELETE FROM events WHERE session_id = ?").run(sid);
        this.db.query("DELETE FROM sessions WHERE id = ?").run(sid);
        if (journal) {
          this.db
            .query("DELETE FROM subagent_runs WHERE parent_session = ? OR child_session = ?")
            .run(sid, sid);
        }
      }
      return { materialIds, doomed };
    });
    const deleted = write.immediate();
    if (deleted === null) return false;
    this.ocr?.forgetSessions(deleted.doomed);
    const removed = deleted.materialIds;
    if (removed.length > 0 && !this.db.inTransaction) {
      this.materialStore().removeDeletedFiles(removed);
    }
    return true;
  }

  /** Удалить сессии, не обновлявшиеся `olderThanDays` дней; возвращает сколько. */
  prune(olderThanDays: number, workdir?: AbsPath): number {
    const cutoff = now() - olderThanDays * 86400;
    const old = this.list(workdir, 1_000_000_000).filter((i) => i.updated < cutoff);
    for (const info of old) this.delete(info.id);
    return old.length;
  }

  /** Первый принятый вопрос в ветке или исправленной версии меняет её строку статуса. */
  onForkAccepted(listener: (id: string) => void): () => void {
    this.forkListeners.add(listener);
    return () => this.forkListeners.delete(listener);
  }

  private acceptFork(id: string, payload: Record<string, unknown>): void {
    const info = this.info(id);
    if (info?.meta.kind !== "fork") return;
    const { thread, forkAutoTitle } = info.meta;
    if (
      thread &&
      typeof thread === "object" &&
      "editPending" in thread &&
      thread.editPending === true
    ) {
      this.setMeta(id, { thread: { ...thread, editPending: undefined } });
    } else if (typeof forkAutoTitle === "string") {
      // Не заменяем явно изменённое пользователем название.
      if (info.title === forkAutoTitle) {
        const message = Message.safeParse(payload.message).data;
        const attachment = Array.isArray(payload.materials) ? payload.materials[0] : undefined;
        const title =
          (message && messageText(message).trim()) ||
          Material.safeParse(attachment).data?.displayName;
        if (title) this.setTitle(id, makeTitle(title.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ")));
      }
      this.setMeta(id, { forkAutoTitle: undefined });
    } else return;
    // appendSubmission ещё может откатить запись. Слушатель перечитает
    // зафиксированную строку только после завершения внешней транзакции.
    queueMicrotask(() => {
      for (const listener of this.forkListeners) {
        try {
          listener(id);
        } catch {
          // Ошибка подписчика не должна прерывать уже принятый ход.
        }
      }
    });
  }

  append(sessionId: string, type: RecordType, payload: Record<string, unknown>): number {
    const write = this.db.transaction(() => {
      const exists = this.db.query("SELECT 1 FROM sessions WHERE id = ?").get(sessionId);
      if (!exists) throw missing(sessionId);
      const row = this.db
        .query<{ next: number }, [string]>(
          "SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM events WHERE session_id = ?",
        )
        .get(sessionId);
      const seq = row?.next ?? 1;
      const ts = now();
      this.db
        .query(
          "INSERT INTO events(session_id, seq, ts, type, payload, v) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(sessionId, seq, ts, type, JSON.stringify(payload), EVENT_SCHEMA_VERSION);
      this.db.query("UPDATE sessions SET updated = ? WHERE id = ?").run(ts, sessionId);
      // fork вставляет историю напрямую. Только новый user подтверждает правку.
      if (type === "user") this.acceptFork(sessionId, payload);
      return seq;
    });
    return write.immediate();
  }

  /** Приём сигнала, заголовок и весь готовый ход фиксируются одной транзакцией IMMEDIATE. */
  appendReminder(sessionId: string, turn: ReminderTurn, accept?: () => void): void {
    this.transaction(() => {
      accept?.();
      const session = this.info(sessionId);
      if (!session) throw missing(sessionId);
      if (!session.title) this.setTitle(sessionId, turn.label);

      // Блокировка записи удерживается до конца тройки. Достаточно одного поиска seq.
      const row = this.db
        .query<{ next: number }, [string]>(
          "SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM events WHERE session_id = ?",
        )
        .get(sessionId);
      let seq = row?.next ?? 1;
      const insert = this.db.query(
        "INSERT INTO events(session_id, seq, ts, type, payload, v) VALUES (?, ?, ?, ?, ?, ?)",
      );
      const write = (type: RecordType, payload: Record<string, unknown>) => {
        const ts = now();
        insert.run(sessionId, seq++, ts, type, JSON.stringify(payload), EVENT_SCHEMA_VERSION);
        return ts;
      };
      write("turn_started", { ...turn.started, scheduled: true });
      write("assistant", { message: turn.message, usage: turn.done.usage });
      const updated = write("turn_done", { turn_id: turn.started.turn_id, ...turn.done });
      this.db.query("UPDATE sessions SET updated = ? WHERE id = ?").run(updated, sessionId);
    });
  }

  /** Не десериализуем историю, когда нужно проверить только наличие записей. */
  hasEvents(sessionId: string): boolean {
    return (
      this.db.query("SELECT 1 FROM events WHERE session_id = ? LIMIT 1").get(sessionId) !== null
    );
  }

  /** Для списка чатов достаточно одного сообщения или планового хода. */
  hasConversation(sessionId: string): boolean {
    return (
      this.db
        .query(
          `SELECT 1 FROM events WHERE session_id = ?
       AND (type = 'user' OR (type = 'turn_started' AND json_type(payload, '$.scheduled') = 'true'))
       LIMIT 1`,
        )
        .get(sessionId) !== null
    );
  }

  records(sessionId: string, afterSeq = 0): EventRecord[] {
    return this.db
      .query<EventRow, [string, number]>(
        "SELECT seq, ts, type, payload FROM events WHERE session_id = ? AND seq > ? ORDER BY seq",
      )
      .all(sessionId, afterSeq)
      .map((row) => ({
        seq: row.seq,
        ts: row.ts,
        type: row.type as RecordType,
        payload: JSON.parse(row.payload) as Record<string, unknown>,
      }));
  }

  /** Завершённые пары от новых к старым. До отбора пары читаем только границы
   * ходов и номера записей. Вложения, model_message и результаты инструментов
   * не попадают в JS, даже если занимают мегабайты в той же строке.
   * При заданном фильтре проверяем id до чтения текста и пропускаем пары без id. */
  *dialoguePairs(
    sessionId: string,
    allowTurn?: (turnId: string) => boolean,
  ): Generator<{ turnId: string | null; body: string; result: string }> {
    // После раннего выхода из iterate курсор остаётся активным. Держим его вне
    // кэша query и освобождаем при закрытии генератора, включая break у читателя.
    using timeline = this.db.prepare<
      { seq: number; type: RecordType; id: string | null; skip: number | null; cut: number | null },
      [string]
    >(`SELECT seq, type,
        CASE WHEN type IN ('turn_started','turn_done','rewound','restored')
          THEN json_extract(payload,'$.turn_id') END AS id,
        CASE WHEN type='turn_started' THEN
          coalesce(json_extract(payload,'$.scheduled'),0) OR
          coalesce(json_extract(payload,'$.background'),0) OR
          coalesce(json_extract(payload,'$.hidden'),0) END AS skip,
        CASE WHEN type='compacted' THEN json_extract(payload,'$.upto_seq') END AS cut
      FROM events WHERE session_id=? AND type IN
        ('turn_started','turn_done','turn_error','cancelled','scheduled_input',
         'user','assistant','rewound','restored','compacted')
      ORDER BY seq DESC`);
    const pair = this.db.query<
      { body: string | null; result: string | null },
      [string, number, number]
    >(
      `SELECT json_extract(u.payload,'$.message.content[0].text') AS body,
          (SELECT group_concat(json_extract(value,'$.text'),'')
             FILTER (WHERE json_extract(value,'$.type')='text')
           FROM json_each(a.payload,'$.message.content')
           HAVING count(*) FILTER (WHERE json_extract(value,'$.type') NOT IN ('text','thinking'))=0) AS result
       FROM events u JOIN events a ON a.session_id=u.session_id
       WHERE u.session_id=? AND u.seq=? AND a.seq=?
         AND json_extract(u.payload,'$.message.role')='user'
         AND json_extract(u.payload,'$.message.content[0].type')='text'
         AND json_extract(a.payload,'$.message.role')='assistant'
         AND NOT coalesce(json_extract(u.payload,'$.hidden'),0)
         AND NOT coalesce(json_extract(a.payload,'$.hidden'),0)`,
    );
    // В старых журналах до первого turn_started встречаются простые пары без id.
    const first = this.db
      .query<{ seq: number; type: RecordType }, [string]>(
        `SELECT seq,type FROM events WHERE session_id=?
         AND type IN ('turn_started','turn_done','cancelled','scheduled_input','turn_error')
         ORDER BY seq LIMIT 1`,
      )
      .get(sessionId);
    const legacyEnd = !first ? Infinity : first.type === "turn_started" ? first.seq : 0;
    const hidden = new Map<string, boolean>();
    let cut = 0;
    let done: string | null = null;
    let question = 0;
    let answer = 0;
    for (const { seq, type, id, skip, cut: upto } of timeline.iterate(sessionId)) {
      if (seq <= cut) break;
      if (type === "compacted") {
        cut = upto ?? 0;
        continue;
      }
      if (type === "rewound" || type === "restored") {
        // При обратном обходе решает первое встреченное действие undo/redo.
        if (id && !hidden.has(id)) hidden.set(id, type === "rewound");
        continue;
      }
      const legacy = !allowTurn && seq < legacyEnd;
      if (type === "assistant") {
        if (!answer) answer = seq;
        continue;
      }
      if (type === "user") {
        // Второй user в ходе — очередь, результат фоновой задачи или сообщение хука.
        if (question) done = null;
        question = seq;
        if (!legacy) continue;
      }
      const visible =
        type === "turn_started" &&
        id &&
        id === done &&
        !skip &&
        !hidden.get(id) &&
        (!allowTurn || allowTurn(id));
      if ((visible || (legacy && type === "user")) && question && answer > question) {
        const row = pair.get(sessionId, question, answer);
        if (typeof row?.body === "string" && typeof row.result === "string")
          yield { turnId: id, body: row.body, result: row.result };
      }
      done = type === "turn_done" ? id : null;
      question = answer = 0;
    }
  }

  setTitle(id: string, title: string): void {
    this.db.query("UPDATE sessions SET title = ? WHERE id = ?").run(title, id);
  }

  close(): void {
    this.lifetime.abort();
    if (this.path === ":memory:") this.materials?.closeMemory();
    this.db.close();
  }
}

function missing(sessionId: string): LunaError {
  return new LunaError(`no session ${JSON.stringify(sessionId)} (it was deleted or never existed)`);
}

function toInfo(row: SessionRow): SessionInfo {
  return {
    id: row.id,
    workdir: row.workdir as AbsPath,
    title: row.title,
    created: row.created,
    updated: row.updated,
    parentId: row.parent_id,
    forkSeq: row.fork_seq,
    meta: parseMeta(row.meta),
  };
}
