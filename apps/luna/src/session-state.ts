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
import { dirname } from "node:path";
import { type AccessLevel, openSqlite, PinnedFiles, parseAccess } from "@luna/core";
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

// Имена колонок как в Python (`thread_id`): каждая инструкция называет свои колонки, поэтому
// лишняя колонка `usage` старой таблицы не мешает.
const DDL =
  "CREATE TABLE IF NOT EXISTS luna_session_state (" +
  "thread_id TEXT PRIMARY KEY, workdir TEXT NOT NULL, provider TEXT, " +
  "model TEXT, plan INTEGER NOT NULL DEFAULT 0, " +
  "pinned TEXT NOT NULL DEFAULT '[]', " +
  "pending_diagnostics TEXT NOT NULL DEFAULT '')";

/** Чем кончился последний запуск сессии. */
export type RunOutcome = "done" | "error";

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
  access: string | null;
}

interface StatusRow {
  thread_id: string;
  workdir: string;
  unread: number | null;
  outcome: string | null;
  running_since: number | null;
  error: string | null;
  access: string | null;
}

/** Колонки статуса задач, добавленные к таблице старой версии. */
const STATUS_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["unread", "INTEGER NOT NULL DEFAULT 0"],
  ["outcome", "TEXT"],
  ["running_since", "REAL"],
  ["error", "TEXT"],
];

const statusFields = (row: StatusRow): StatusFields => ({
  workdir: row.workdir,
  unread: Boolean(row.unread),
  outcome: row.outcome === "done" || row.outcome === "error" ? row.outcome : null,
  runningSince: row.running_since,
  error: row.error,
  access: row.access,
});

const STATUS_SELECT =
  "SELECT thread_id, workdir, unread, outcome, running_since, error, access " +
  "FROM luna_session_state";

/** Таблица `luna_session_state` в `luna.db` (best effort). */
export class SessionStateStore {
  private readonly db: Database | null;

  /** Открыть базу и создать таблицу; при сбое — ничего не делающее хранилище. */
  constructor(env: Env) {
    let db: Database | null = null;
    try {
      const path = dbPath(env);
      mkdirSync(dirname(path), { recursive: true });
      // открытие повторяется на SQLITE_BUSY (общая `luna.db`): см. `openSqlite`
      db = openSqlite(path, {
        schema: (d) => {
          d.run(DDL);
          // таблица старой версии: колонки `access` нет (ошибку блокировки не глушим —
          // `openSqlite` повторит открытие)
          const columns = d
            .query<{ name: string }, []>("PRAGMA table_info(luna_session_state)")
            .all()
            .map((c) => c.name);
          if (!columns.includes("access")) {
            d.run("ALTER TABLE luna_session_state ADD COLUMN access TEXT");
          }
          // папка материалов личной беседы («Личное»)
          if (!columns.includes("materials")) {
            d.run("ALTER TABLE luna_session_state ADD COLUMN materials TEXT");
          }
          for (const [name, type] of STATUS_COLUMNS) {
            if (!columns.includes(name)) {
              d.run(`ALTER TABLE luna_session_state ADD COLUMN ${name} ${type}`);
            }
          }
        },
      });
    } catch {
      db?.close();
      db = null;
    }
    this.db = db;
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
  save(state: SessionState): void {
    if (this.db === null) return;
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
    } catch {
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

  /** Запуск начался: `running_since = at` (строки нет — создаётся). */
  markStarted(sessionId: string, workdir: string, at: number): void {
    this.write(
      "INSERT INTO luna_session_state(thread_id, workdir, running_since) VALUES (?, ?, ?) " +
        "ON CONFLICT(thread_id) DO UPDATE SET running_since = excluded.running_since",
      sessionId,
      workdir,
      at,
    );
  }

  /** Запуск кончился: непросмотренный итог `outcome`, `running_since = NULL`. */
  markFinished(
    sessionId: string,
    workdir: string,
    outcome: RunOutcome,
    error: string | null,
  ): void {
    this.write(
      "INSERT INTO luna_session_state(thread_id, workdir, unread, outcome, error) " +
        "VALUES (?, ?, 1, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET unread = 1, " +
        "outcome = excluded.outcome, error = excluded.error, running_since = NULL",
      sessionId,
      workdir,
      outcome,
      error,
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
    if (this.db === null) return [];
    try {
      const ids = this.db
        .query<{ thread_id: string }, []>(
          "SELECT thread_id FROM luna_session_state WHERE running_since IS NOT NULL",
        )
        .all()
        .map((r) => r.thread_id);
      if (ids.length > 0) {
        this.db
          .query(
            "UPDATE luna_session_state SET outcome = 'error', unread = 1, error = ?, " +
              "running_since = NULL WHERE running_since IS NOT NULL",
          )
          .run(error);
      }
      return ids;
    } catch {
      return [];
    }
  }

  close(): void {
    this.db?.close();
  }
}
