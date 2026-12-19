import type { Database } from "bun:sqlite";
import {
  CANVAS_DOC_LIMIT,
  CANVAS_HISTORY_LIMIT,
  CanvasAction,
  type CanvasChange,
  CanvasDoc,
  type CanvasFormat,
  CanvasInput,
  CanvasSuggestions,
  type CanvasVersion,
} from "@luna/protocol";
import type { z } from "zod";

export class CanvasStoreError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 413,
    readonly code: string,
  ) {
    super(code);
    this.name = "CanvasStoreError";
  }
}

export function initCanvasSchema(db: Database): void {
  db.run(`CREATE TABLE IF NOT EXISTS canvases(
    sessionId TEXT NOT NULL, id TEXT NOT NULL, doc TEXT NOT NULL,
    PRIMARY KEY(sessionId, id))`);
  db.run(`CREATE TABLE IF NOT EXISTS canvas_versions(
    sessionId TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL,
    content TEXT NOT NULL, createdAt INTEGER NOT NULL,
    PRIMARY KEY(sessionId, id, version))`);
  // Покрывающий индекс: SQLite читает даты без перехода к страницам с текстами.
  db.run(`CREATE INDEX IF NOT EXISTS canvas_version_dates
    ON canvas_versions(sessionId, id, version, createdAt)`);
  db.run(`CREATE TRIGGER IF NOT EXISTS delete_session_canvases AFTER DELETE ON sessions BEGIN
    DELETE FROM canvas_versions WHERE sessionId = OLD.id;
    DELETE FROM canvases WHERE sessionId = OLD.id;
  END`);
}

function checked<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  if (result.error.issues.some((issue) => issue.code === "too_big")) {
    throw new CanvasStoreError(413, "canvas_limit");
  }
  throw new CanvasStoreError(400, "bad_request");
}

/** Позиции всех предложений относятся к одному исходному тексту. */
function review(doc: CanvasDoc, action: Extract<CanvasAction, { kind: "review" }>): void {
  const selected = new Set(action.ids);
  const pending: CanvasChange[] = [];
  let offset = 0;
  let cursor = 0;
  let content = "";
  for (const change of doc.changes) {
    const { start, end } = change;
    if (!selected.delete(change.id)) {
      pending.push({ ...change, start: start + offset, end: end + offset });
    } else if (action.accept) {
      const text = action.text ?? change.text;
      content += doc.content.slice(cursor, start) + text;
      cursor = end;
      offset += text.length - (end - start);
    }
  }
  if (selected.size) throw new CanvasStoreError(409, "canvas_changed");
  doc.content = content + doc.content.slice(cursor);
  doc.changes = pending;
}

export class CanvasStore {
  constructor(private readonly db: Database) {}

  has(sessionId: string): boolean {
    return !!this.db.query("SELECT 1 FROM canvases WHERE sessionId = ? LIMIT 1").get(sessionId);
  }

  list(sessionId: string): CanvasDoc[] {
    return this.db
      .query<{ doc: string }, [string]>(
        "SELECT doc FROM canvases WHERE sessionId = ? ORDER BY rowid DESC",
      )
      .all(sessionId)
      .map((row) => CanvasDoc.parse(JSON.parse(row.doc)));
  }

  private read(sessionId: string, id: string): CanvasDoc {
    const row = this.db
      .query<{ doc: string }, [string, string]>(
        "SELECT doc FROM canvases WHERE sessionId = ? AND id = ?",
      )
      .get(sessionId, id);
    if (!row) throw new CanvasStoreError(404, "not_found");
    return CanvasDoc.parse(JSON.parse(row.doc));
  }

  /** Тот же порядок, что у list. Номера и изменённые тексты читаем из одного снимка. */
  listChanges(
    sessionId: string,
    known: ReadonlyMap<string, number>,
  ): (CanvasDoc | Pick<CanvasDoc, "id" | "version">)[] {
    // persist атомарно добавляет версию даже при изменении только предложений.
    // Последний номер остаётся в истории и доступен через индекс без разбора doc.
    return this.db
      .transaction(() => {
        const rows = this.db
          .query<{ id: string; version: number | null }, [string]>(
            `SELECT c.id, (SELECT v.version FROM canvas_versions v
            WHERE v.sessionId = c.sessionId AND v.id = c.id
            ORDER BY v.version DESC LIMIT 1) AS version
           FROM canvases c WHERE c.sessionId = ? ORDER BY c.rowid DESC`,
          )
          .all(sessionId);
        return rows.map(({ id, version }) =>
          version !== null && known.get(id) === version
            ? { id, version }
            : this.read(sessionId, id),
        );
      })
      .deferred();
  }

  versions(sessionId: string, id: string): Omit<CanvasVersion, "content">[] {
    const rows = this.db
      .query<Omit<CanvasVersion, "content">, [string, string, number]>(
        `SELECT version, createdAt FROM canvas_versions
         WHERE sessionId = ? AND id = ? ORDER BY version DESC LIMIT ?`,
      )
      .all(sessionId, id, CANVAS_HISTORY_LIMIT);
    if (!rows.length) throw new CanvasStoreError(404, "not_found");
    return rows;
  }

  version(sessionId: string, id: string, version: number): CanvasVersion {
    const row = this.db
      .query<CanvasVersion, [string, string, number]>(
        `SELECT version, content, createdAt FROM canvas_versions
         WHERE sessionId = ? AND id = ? AND version = ?`,
      )
      .get(sessionId, id, version);
    if (!row) throw new CanvasStoreError(404, "not_found");
    return row;
  }

  /** Полная история для клиентов первого выпуска D6. */
  history(sessionId: string, id: string): CanvasVersion[] {
    const versions = this.db
      .query<CanvasVersion, [string, string]>(
        `SELECT version, content, createdAt FROM canvas_versions
        WHERE sessionId = ? AND id = ? ORDER BY version DESC`,
      )
      .all(sessionId, id);
    if (!versions.length) throw new CanvasStoreError(404, "not_found");
    return versions;
  }

  create(
    sessionId: string,
    input: { title: string; format: CanvasFormat; content: string },
    turnId?: string,
  ): CanvasDoc {
    const doc = {
      ...checked(CanvasInput, input),
      id: crypto.randomUUID(),
      ...(turnId === undefined ? {} : { turnId }),
      version: 1,
      changes: [],
    };
    return this.db
      .transaction(() => {
        if (!this.db.query("SELECT 1 FROM sessions WHERE id = ?").get(sessionId)) {
          throw new CanvasStoreError(404, "not_found");
        }
        const count = this.db
          .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM canvases WHERE sessionId = ?")
          .get(sessionId);
        if (count && count.n >= CANVAS_DOC_LIMIT) throw new CanvasStoreError(413, "canvas_limit");
        return this.persist(sessionId, doc);
      })
      .immediate();
  }

  suggest(
    sessionId: string,
    id: string,
    version: number,
    changes: Omit<CanvasChange, "id">[],
  ): CanvasDoc {
    const additions = checked(CanvasSuggestions, changes);
    return this.update(sessionId, id, version, (doc) => {
      for (const change of additions) {
        doc.changes.push({ ...change, id: crypto.randomUUID() });
      }
      doc.changes.sort((a, b) => a.start - b.start || a.end - b.end);
    });
  }

  action(sessionId: string, input: unknown): CanvasDoc {
    const action = checked(CanvasAction, input);
    if (action.kind === "create") {
      const { title, format, content } = action;
      return this.create(sessionId, { title, format, content });
    }
    return this.update(sessionId, action.id, action.version, (doc) => {
      if (action.kind === "save") {
        doc.content = action.content;
        doc.changes = [];
      } else {
        review(doc, action);
      }
    });
  }

  /** IMMEDIATE до SELECT: два соединения не могут подтвердить одну версию. */
  private update(
    sessionId: string,
    id: string,
    version: number,
    edit: (doc: CanvasDoc) => void,
  ): CanvasDoc {
    return this.db
      .transaction(() => {
        const doc = this.read(sessionId, id);
        if (doc.version !== version) throw new CanvasStoreError(409, "canvas_changed");
        edit(doc);
        doc.version++;
        return this.persist(sessionId, doc);
      })
      .immediate();
  }

  private persist(sessionId: string, input: CanvasDoc): CanvasDoc {
    const doc = checked(CanvasDoc, input);
    // У холста, созданного вручную, может не быть ни одного сообщения в ленте.
    this.db.run(
      "UPDATE sessions SET updated = ?, title = CASE WHEN title = '' THEN ? ELSE title END WHERE id = ?",
      [Date.now() / 1000, Array.from(doc.title).slice(0, 120).join(""), sessionId],
    );
    this.db.run(
      `INSERT INTO canvases(sessionId, id, doc) VALUES (?, ?, ?)
      ON CONFLICT(sessionId, id) DO UPDATE SET doc = excluded.doc`,
      [sessionId, doc.id, JSON.stringify(doc)],
    );
    this.db.run(
      `INSERT INTO canvas_versions(sessionId, id, version, content, createdAt)
      VALUES (?, ?, ?, ?, ?)`,
      [sessionId, doc.id, doc.version, doc.content, Date.now()],
    );
    if (doc.version > CANVAS_HISTORY_LIMIT) {
      // После вытеснения номера могут идти с пропусками. Сравниваем соседние
      // сохранённые снимки и оставляем более свежий из двух одинаковых.
      this.db.run(
        `DELETE FROM canvas_versions WHERE sessionId = ? AND id = ? AND version = (
          SELECT COALESCE(MIN(CASE WHEN duplicate THEN version END), MIN(version))
          FROM (
            SELECT version, content = LEAD(content) OVER (ORDER BY version) AS duplicate
            FROM canvas_versions WHERE sessionId = ? AND id = ?
          )
          HAVING COUNT(*) > ?
        )`,
        [sessionId, doc.id, sessionId, doc.id, CANVAS_HISTORY_LIMIT],
      );
    }
    return doc;
  }
}
