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

  close(): void {
    this.db?.close();
  }
}
