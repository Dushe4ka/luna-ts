/**
 * Настройки одной сессии в `luna.db` (порт `PY/luna/core/session_state.py`).
 *
 * Модель, провайдер, режим плана, уровень доступа, закреплённые файлы и перенесённая диагностика принадлежат
 * разговору, а не проекту: две открытые сессии одной папки не видят план и модель друг друга.
 * Токены и стоимость здесь не хранятся — они берутся из журнала сессии. Best effort:
 * недоступная база даёт значения по умолчанию в памяти, а не ошибку.
 */
import type { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { type AccessLevel, type EventLog, openSqlite, PinnedFiles, parseAccess } from "@luna/core";
import type { SessionStatusRow } from "@luna/protocol";
import { dbPath } from "./store.ts";
import type { PipelineState } from "./turn/engine.ts";

type Env = Record<string, string | undefined>;

/**
 * Всё, что относится к одному разговору. `dirtyBefore`, `mutated`, `fixupTurn` — учёт
 * pipeline хода в памяти (см. `turn/engine.ts`), они не сохраняются.
 */
export interface SessionState extends PipelineState {
  provider: string | null;
  model: string | null;
  plan: boolean;
  /** Уровень доступа сессии (`/access`, `POST /sessions`); `null` — уровень из конфига. */
  access: AccessLevel | null;
}

/** Состояние по умолчанию (Python `SessionState(thread_id, workdir)`). */
export function newSessionState(sessionId: string, workdir: string): SessionState {
  return {
    sessionId,
    workdir,
    provider: null,
    model: null,
    plan: false,
    access: null,
    pinned: new PinnedFiles(),
    pendingDiagnostics: "",
    dirtyBefore: [],
    mutated: false,
    fixupTurn: null,
  };
}

interface Row {
  workdir: string;
  provider: string | null;
  model: string | null;
  plan: number;
  access: string | null;
  pinned: string | null;
  pending_diagnostics: string | null;
}

/** Чем кончился последний запуск сессии. */
export type RunOutcome = "done" | "error";

/** Только параметры системного уведомления последнего хода, без текста ответа. */
export type RunNotice = Pick<
  SessionStatusRow,
  "noticeRunId" | "noticeFinishedAt" | "silent" | "scheduledTitle" | "reminder"
>;

/** Статусные поля сессии для списка задач (`unread`, `outcome`, `running_since`, `error`). */
export interface StatusFields {
  workdir: string;
  /** Конец последнего запуска ещё не просмотрен (`POST /sessions/{id}/seen`). */
  unread: boolean;
  outcome: RunOutcome | null;
  /** Секунды эпохи начала идущего запуска; `null` — запуск не идёт. */
  runningSince: number | null;
  /** Текст ошибки последнего запуска (`outcome = "error"`). */
  error: string | null;
  notice: RunNotice;
  access: string | null;
}

interface StatusRow {
  thread_id: string;
  workdir: string;
  unread: number | null;
  outcome: string | null;
  running_since: number | null;
  error: string | null;
  notice_run_id: string | null;
  notice_finished_at: number | null;
  silent: number;
  scheduled_title: string | null;
  reminder: number;
  access: string | null;
}

/** Колонки статуса задач, добавленные к таблице старой версии. */
const STATUS_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["unread", "INTEGER NOT NULL DEFAULT 0"],
  ["outcome", "TEXT"],
  ["running_since", "REAL"],
  ["error", "TEXT"],
  ["notice_run_id", "TEXT"],
  ["notice_finished_at", "REAL"],
  ["silent", "INTEGER NOT NULL DEFAULT 0"],
  ["scheduled_title", "TEXT"],
  ["reminder", "INTEGER NOT NULL DEFAULT 0"],
];

const statusFields = (row: StatusRow): StatusFields => ({
  workdir: row.workdir,
  unread: Boolean(row.unread),
  outcome: row.outcome === "done" || row.outcome === "error" ? row.outcome : null,
  runningSince: row.running_since,
  error: row.error,
  notice: {
    ...(row.notice_run_id && { noticeRunId: row.notice_run_id }),
    ...(row.notice_finished_at !== null && { noticeFinishedAt: row.notice_finished_at }),
    ...(row.silent && { silent: true }),
    ...(row.scheduled_title && { scheduledTitle: row.scheduled_title }),
    ...(row.reminder && { reminder: true }),
  },
  access: row.access,
});

const STATUS_SELECT =
  "SELECT thread_id, workdir, unread, outcome, running_since, error, access, " +
  "notice_run_id, notice_finished_at, silent, scheduled_title, reminder " +
  "FROM luna_session_state";

// Имена колонок как в Python (`thread_id`): каждая инструкция называет свои колонки, поэтому
// лишняя колонка `usage` старой таблицы не мешает.
const EXTRA_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["access", "TEXT"],
  ["materials", "TEXT"],
  ...STATUS_COLUMNS,
];
const CREATE_STATE = `CREATE TABLE IF NOT EXISTS luna_session_state (
  thread_id TEXT PRIMARY KEY, workdir TEXT NOT NULL, provider TEXT,
  model TEXT, plan INTEGER NOT NULL DEFAULT 0, pinned TEXT NOT NULL DEFAULT '[]',
  pending_diagnostics TEXT NOT NULL DEFAULT '',
  ${EXTRA_COLUMNS.map(([key, type]) => `${key} ${type}`).join(", ")})`;

function stateColumns(db: Database) {
  const fields = db.query<{ name: string }, []>("PRAGMA table_info(luna_session_state)").all();
  return new Set(fields.map((c) => c.name));
}

function stateReady(db: Database) {
  const columns = stateColumns(db);
  return EXTRA_COLUMNS.every(([key]) => columns.has(key));
}

function initState(db: Database) {
  const names = stateColumns(db);
  if (!names.size) {
    db.run(CREATE_STATE);
    return;
  }
  for (const [key, type] of EXTRA_COLUMNS) {
    if (!names.has(key)) db.run(`ALTER TABLE luna_session_state ADD COLUMN ${key} ${type}`);
  }
}

/** Таблица `luna_session_state` в `luna.db` (best effort). */
export class SessionStateStore {
  private connection: Database | null | undefined;
  private readonly path: string;
  constructor(
    env: Env,
    private readonly log?: EventLog,
  ) {
    const path = dbPath(env);
    this.path = path === ":memory:" ? path : resolve(path);
    try {
      // Первый load может выполняться внутри пишущей транзакции журнала.
      // Подготовим схему заранее, чтобы при чтении не ждать вторую блокировку.
      // Только для уже готовой базы откладываем второе соединение.
      // Создание и миграция остаются на штатном соединении статусов, чтобы
      // не переносить первую синхронизацию WAL на доставку напоминания.
      if (log?.withSessionState(this.path, stateReady)) return;
      mkdirSync(dirname(this.path), { recursive: true });
      this.connection = openSqlite(this.path, { schema: initState });
    } catch {
      this.connection = null;
    }
  }

  private get db(): Database | null {
    if (this.connection === undefined) {
      try {
        this.connection = openSqlite(this.path);
      } catch {
        this.connection = null;
      }
    }
    return this.connection;
  }

  /** Таблица доступна. */
  get ok(): boolean {
    return this.db !== null;
  }

  /** Сохранённое состояние сессии или значения по умолчанию. */
  load(sessionId: string, workdir: string): SessionState {
    const state = newSessionState(sessionId, workdir);
    if (this.db === null) return state;
    let row: Row | null;
    try {
      row = this.db
        .query<Row, [string]>(
          "SELECT workdir, provider, model, plan, access, pinned, pending_diagnostics " +
            "FROM luna_session_state WHERE thread_id = ?",
        )
        .get(sessionId);
    } catch {
      return state;
    }
    if (row === null) return state;
    // папка из базы главнее: id сессии принадлежит ровно одному проекту
    state.workdir = row.workdir;
    state.provider = row.provider;
    state.model = row.model;
    state.plan = Boolean(row.plan);
    // неизвестное значение (база новее приложения) — уровень из конфига
    state.access = parseAccess(row.access);
    try {
      const pinned: unknown = JSON.parse(row.pinned || "[]");
      if (Array.isArray(pinned)) state.pinned.add(...pinned.map(String));
    } catch {
      // битый JSON — без закреплённых файлов
    }
    state.pendingDiagnostics = row.pending_diagnostics || "";
    return state;
  }

  /** Фоновый запуск не должен доверять кешу прав при изменении настроек из другого процесса. */
  matchesSchedule(state: SessionState): boolean {
    if (!this.db) return false;
    const row = this.db
      .query<Pick<Row, "access" | "provider" | "model" | "plan" | "workdir">, [string]>(
        "SELECT access, provider, model, plan, workdir FROM luna_session_state WHERE thread_id = ?",
      )
      .get(state.sessionId);
    if (!row)
      return (
        state.access === null && state.provider === null && state.model === null && !state.plan
      );
    return (
      row.workdir === state.workdir &&
      row.access === state.access &&
      row.provider === state.provider &&
      row.model === state.model &&
      Boolean(row.plan) === state.plan
    );
  }

  /** Записать `state` (без базы — ничего). */
  save(state: SessionState, strict = false): void {
    if (this.db === null) {
      if (strict) throw Error("Не удалось сохранить настройки чата.");
      return;
    }
    try {
      this.db
        .query(
          "INSERT INTO luna_session_state(thread_id, workdir, provider, model, plan, " +
            "access, pinned, pending_diagnostics) VALUES (?, ?, ?, ?, ?, ?, ?, ?) " +
            "ON CONFLICT(thread_id) DO UPDATE SET workdir = excluded.workdir, " +
            "provider = excluded.provider, model = excluded.model, " +
            "plan = excluded.plan, access = excluded.access, pinned = excluded.pinned, " +
            "pending_diagnostics = excluded.pending_diagnostics",
        )
        .run(
          state.sessionId,
          state.workdir,
          state.provider,
          state.model,
          state.plan ? 1 : 0,
          state.access,
          JSON.stringify(state.pinned.paths),
          state.pendingDiagnostics,
        );
    } catch (error) {
      if (strict) throw error;
      // best effort, как в Python
    }
  }

  // -- статус задач (поток `/stream`) ------------------------------------------------

  /** Статусные поля всех сессий с сохранённым состоянием. */
  statuses(): Map<string, StatusFields> {
    const out = new Map<string, StatusFields>();
    if (this.db === null) return out;
    try {
      for (const row of this.db.query<StatusRow, []>(STATUS_SELECT).all()) {
        out.set(row.thread_id, statusFields(row));
      }
    } catch {
      // best effort: без базы статусы пустые
    }
    return out;
  }

  /** Статусные поля одной сессии; нет строки — `null`. */
  status(sessionId: string): StatusFields | null {
    if (this.db === null) return null;
    try {
      const row = this.db
        .query<StatusRow, [string]>(`${STATUS_SELECT} WHERE thread_id = ?`)
        .get(sessionId);
      return row === null ? null : statusFields(row);
    } catch {
      return null;
    }
  }

  // -- папка материалов «Личного» ----------------------------------------------------

  /** Папка материалов сессии; не задана — `null`. */
  materials(sessionId: string): string | null {
    if (this.db === null) return null;
    try {
      const row = this.db
        .query<{ materials: string | null }, [string]>(
          "SELECT materials FROM luna_session_state WHERE thread_id = ?",
        )
        .get(sessionId);
      return row?.materials ?? null;
    } catch {
      return null;
    }
  }

  /** Папки материалов всех сессий, у которых они заданы. */
  allMaterials(): Map<string, string> {
    const out = new Map<string, string>();
    if (this.db === null) return out;
    try {
      for (const row of this.db
        .query<{ thread_id: string; materials: string }, []>(
          "SELECT thread_id, materials FROM luna_session_state WHERE materials IS NOT NULL",
        )
        .all()) {
        out.set(row.thread_id, row.materials);
      }
    } catch {
      // best effort
    }
    return out;
  }

  /** Закрепить папку материалов за сессией (строки нет — создаётся). */
  setMaterials(sessionId: string, workdir: string, path: string): void {
    this.write(
      "INSERT INTO luna_session_state(thread_id, workdir, materials) VALUES (?, ?, ?) " +
        "ON CONFLICT(thread_id) DO UPDATE SET materials = excluded.materials",
      sessionId,
      workdir,
      path,
    );
  }

  /** Выполнить запись; ошибка базы глушится (best effort). */
  private write(sql: string, ...params: Array<string | number | null>): void {
    if (this.db === null) return;
    try {
      this.db.query(sql).run(...params);
    } catch {
      // best effort
    }
  }

  /** При падении сервера восстановление использует настройки именно прерванного хода. */
  markStarted(sessionId: string, workdir: string, at: number, notice: RunNotice = {}): void {
    this.write(
      "INSERT INTO luna_session_state(thread_id, workdir, running_since, notice_run_id, silent) " +
        "VALUES (?, ?, ?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET running_since = excluded.running_since, " +
        "notice_run_id = excluded.notice_run_id, notice_finished_at = NULL, " +
        "silent = excluded.silent, scheduled_title = NULL, reminder = 0",
      sessionId,
      workdir,
      at,
      notice.noticeRunId ?? null,
      notice.silent ? 1 : 0,
    );
  }

  /** Запуск кончился: непросмотренный итог `outcome`, `running_since = NULL`. */
  markFinished(
    sessionId: string,
    workdir: string,
    outcome: RunOutcome,
    error: string | null,
    notice: RunNotice = {},
  ): void {
    this.write(
      "INSERT INTO luna_session_state(thread_id, workdir, unread, outcome, error, " +
        "notice_run_id, notice_finished_at, silent, scheduled_title, reminder) " +
        "VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(thread_id) DO UPDATE SET unread = 1, outcome = excluded.outcome, " +
        "error = excluded.error, running_since = NULL, notice_run_id = excluded.notice_run_id, " +
        "notice_finished_at = excluded.notice_finished_at, silent = excluded.silent, " +
        "scheduled_title = excluded.scheduled_title, reminder = excluded.reminder",
      sessionId,
      workdir,
      outcome,
      error,
      notice.noticeRunId ?? null,
      notice.noticeFinishedAt ?? null,
      notice.silent ? 1 : 0,
      notice.scheduledTitle ?? null,
      notice.reminder ? 1 : 0,
    );
  }

  /** Итог просмотрен (`unread = 0`); строки нет — ничего. */
  markSeen(sessionId: string): void {
    this.write("UPDATE luna_session_state SET unread = 0 WHERE thread_id = ?", sessionId);
  }

  /**
   * Запуски, которые шли, когда процесс упал: `outcome = 'error'` с текстом `error`,
   * непросмотренные, `running_since = NULL`. Возвращает их id.
   */
  recoverInterrupted(error: string): string[] {
    // Восстановление нужно даже без клиентов. Рабочее соединение для настроек
    // по-прежнему независимо от журнала и открывается при первом обращении.
    const recover = (db: Database) => {
      const ids = db
        .query<{ thread_id: string }, []>(
          "SELECT thread_id FROM luna_session_state WHERE running_since IS NOT NULL",
        )
        .all()
        .map((r) => r.thread_id);
      if (ids.length > 0) {
        db.query(
          "UPDATE luna_session_state SET outcome = 'error', unread = 1, error = ?, " +
            "running_since = NULL WHERE running_since IS NOT NULL",
        ).run(error);
      }
      return ids;
    };
    try {
      if (this.connection === undefined && this.log) {
        const interrupted = this.log.withSessionState(this.path, recover);
        if (interrupted) return interrupted;
      }
      return this.db ? recover(this.db) : [];
    } catch {
      return [];
    }
  }

  close(): void {
    this.connection?.close();
    this.connection = null;
  }
}
