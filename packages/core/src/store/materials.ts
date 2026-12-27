import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { open, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_MESSAGE_FILES,
  type Material,
  type MaterialList,
  type MaterialReading,
  type Submission,
} from "@luna/protocol";
import { decodeTable, TABLE_BYTES_LIMIT } from "./material-reading.ts";

const MiB = 1024 * 1024;
export const DOCUMENT_LIMIT = 25 * MiB;
export const IMAGE_LIMIT = 5 * MiB;
const RESULT_LIMIT = 100 * MiB;
const SESSION_QUOTA = 512 * MiB;
const DRAFT_TTL = 7 * 86400;
const now = () => Date.now() / 1000;

export interface MaterialSegment {
  locator: string;
  text: string;
}

export class MaterialStoreError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 413 | 415 | 500,
    readonly code: string,
  ) {
    super(code);
    this.name = "MaterialStoreError";
  }
}

interface MaterialRow {
  id: string;
  forkId?: string | null;
  sessionId: string;
  kind: "input" | "result";
  displayName: string;
  mediaType: string;
  byteSize: number;
  createdAt: number;
  updatedAt: number;
  status: "writing" | "processing" | "ready" | "failed";
  errorCode: Material["errorCode"] | null;
  locatorCount: number | null;
  requestId: string | null;
  digest: string | null;
  turnId: string | null;
  indexSize: number;
  readEncoding: MaterialReading["encoding"] | null;
}

interface SubmissionRow {
  key: string;
  status: "reserved" | "accepted" | "interrupted";
  turnId: string | null;
  fingerprint: string;
}

interface FileMetadata {
  displayName: string;
  mediaType: string;
}

export function initMaterialSchema(db: Database): void {
  db.run(`CREATE TABLE IF NOT EXISTS materials(
    id TEXT PRIMARY KEY, sessionId TEXT NOT NULL, kind TEXT NOT NULL,
    displayName TEXT NOT NULL, mediaType TEXT NOT NULL, byteSize INTEGER NOT NULL,
    createdAt REAL NOT NULL, updatedAt REAL NOT NULL, status TEXT NOT NULL,
    requestId TEXT, digest TEXT, turnId TEXT, errorCode TEXT, locatorCount INTEGER,
    indexSize INTEGER NOT NULL DEFAULT 0, readEncoding TEXT, UNIQUE(sessionId, requestId))`);
  const columns = db.query<{ name: string }, []>("PRAGMA table_info(materials)").all();
  if (!columns.some((column) => column.name === "readEncoding")) {
    db.run("ALTER TABLE materials ADD COLUMN readEncoding TEXT");
  }
  db.run("CREATE INDEX IF NOT EXISTS materials_by_session ON materials(sessionId, createdAt)");
  db.run(`CREATE TABLE IF NOT EXISTS cancelled_material_uploads(
    sessionId TEXT NOT NULL, requestId TEXT NOT NULL, PRIMARY KEY(sessionId, requestId))`);
  db.run(`CREATE TRIGGER IF NOT EXISTS delete_session_cancelled_uploads AFTER DELETE ON sessions BEGIN
    DELETE FROM cancelled_material_uploads WHERE sessionId = OLD.id;
  END`);
  db.run(`CREATE TABLE IF NOT EXISTS submissions(
    sessionId TEXT NOT NULL, key TEXT NOT NULL, fingerprint TEXT NOT NULL,
    status TEXT NOT NULL, turnId TEXT, PRIMARY KEY(sessionId, key))`);
  db.run(`CREATE TABLE IF NOT EXISTS submission_materials(
    sessionId TEXT NOT NULL, key TEXT NOT NULL, materialId TEXT NOT NULL, position INTEGER NOT NULL,
    PRIMARY KEY(sessionId, key, position), UNIQUE(sessionId, key, materialId))`);
  db.run("CREATE INDEX IF NOT EXISTS material_links ON submission_materials(materialId)");
  db.run(`CREATE TABLE IF NOT EXISTS fork_materials(
    sessionId TEXT NOT NULL, id TEXT NOT NULL, materialId TEXT NOT NULL UNIQUE,
    PRIMARY KEY(sessionId, id))`);
  db.run(`CREATE TRIGGER IF NOT EXISTS delete_fork_material AFTER DELETE ON materials BEGIN
    DELETE FROM fork_materials WHERE materialId = OLD.id;
  END`);
  db.run(`CREATE TRIGGER IF NOT EXISTS delete_session_materials AFTER DELETE ON sessions BEGIN
    DELETE FROM submission_materials WHERE sessionId = OLD.id;
    DELETE FROM submissions WHERE sessionId = OLD.id;
    DELETE FROM materials WHERE sessionId = OLD.id;
  END`);
}

function material(row: MaterialRow & { status: Material["status"] }): Material {
  return {
    id: row.forkId ?? row.id,
    sessionId: row.sessionId,
    kind: row.kind,
    displayName: row.displayName,
    mediaType: row.mediaType,
    byteSize: row.byteSize,
    createdAt: row.createdAt,
    status: row.status,
    ...(row.errorCode ? { errorCode: row.errorCode } : {}),
    ...(row.locatorCount !== null ? { locatorCount: row.locatorCount } : {}),
  };
}

function visible(row: MaterialRow | null): Material | null {
  if (!row || row.status === "writing") return null;
  return material({ ...row, status: row.status });
}

const missing = () => new MaterialStoreError(404, "not_found");
const limit = () => new MaterialStoreError(413, "material_limit");

function sourceInput(row: MaterialRow | null): row is MaterialRow {
  return (
    row?.kind === "input" &&
    (row.status === "ready" || (row.mediaType === "application/pdf" && row.errorCode === "no_text"))
  );
}

export class MaterialStore {
  private root: string | null;
  private readonly pending = new Map<string, Promise<Material>>();

  constructor(
    private readonly db: Database,
    root: string | null,
    private readonly quota = SESSION_QUOTA,
  ) {
    this.root = root;
  }

  private directory(): string {
    this.root ??= mkdtempSync(join(tmpdir(), "luna-materials-"));
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    return this.root;
  }

  private path(id: string, extension: "part" | "bin" | "json" | "index-part"): string {
    return join(this.directory(), `${id}.${extension}`);
  }

  /** Имена путей строятся только из внутренних идентификаторов SQLite. */
  extractionPath(sessionId: string, id: string): string | null {
    return this.row(sessionId, id)?.status === "processing" ? this.path(id, "bin") : null;
  }

  private row(sessionId: string, id: string): MaterialRow | null {
    return this.db
      .query<MaterialRow, [string, string, string]>(
        `SELECT m.*, f.id AS forkId FROM materials m
        LEFT JOIN fork_materials f ON f.materialId = m.id
        WHERE m.sessionId = ? AND m.id = COALESCE(
          (SELECT materialId FROM fork_materials WHERE sessionId = m.sessionId AND id = ?), ?
        )`,
      )
      .get(sessionId, id, id);
  }

  get(sessionId: string, id: string): Material | null {
    return visible(this.row(sessionId, id));
  }

  /** SHA-256 принятой копии, в том числе по публичному ID вложения в форке. */
  materialDigest(sessionId: string, id: string): string {
    const row = this.row(sessionId, id);
    if (!sourceInput(row) || !row.digest) throw missing();
    return row.digest;
  }

  private requireSession(sessionId: string): void {
    if (!this.db.query("SELECT 1 FROM sessions WHERE id = ?").get(sessionId)) throw missing();
  }

  list(sessionId: string, drafts: "all" | "composer" = "all"): MaterialList {
    const list: MaterialList = { draft: [], inputs: [], results: [] };
    const rows = this.db
      .query<MaterialRow, [string]>(
        `SELECT m.*, f.id AS forkId FROM materials m
        LEFT JOIN fork_materials f ON f.materialId = m.id
        WHERE m.sessionId = ? AND m.status <> 'writing' ORDER BY m.createdAt, m.rowid`,
      )
      .all(sessionId);
    for (const row of rows) {
      const item = visible(row);
      if (!item) continue;
      if (item.kind === "result") list.results.push(item);
      else if (this.isAcceptedInput(sessionId, item.id)) list.inputs.push(item);
      // Вложения из очереди каналов не принадлежат неотправленному сообщению Desktop.
      else if (drafts === "all" || !row.requestId?.startsWith("channel:")) list.draft.push(item);
    }
    return list;
  }

  private checkQuota(sessionId: string, extra: number): void {
    const total =
      this.db
        .query<{ n: number }, [string]>(
          "SELECT COALESCE(SUM(byteSize + indexSize), 0) AS n FROM materials WHERE sessionId = ?",
        )
        .get(sessionId)?.n ?? 0;
    if (total + extra > this.quota) throw limit();
  }

  private uploadRow(sessionId: string, requestId: string): MaterialRow | null {
    return this.db
      .query<MaterialRow, [string, string]>(
        "SELECT * FROM materials WHERE sessionId = ? AND requestId = ?",
      )
      .get(sessionId, requestId);
  }

  private requireActiveUpload(sessionId: string, requestId: string): void {
    if (
      this.db
        .query("SELECT 1 FROM cancelled_material_uploads WHERE sessionId = ? AND requestId = ?")
        .get(sessionId, requestId)
    ) {
      throw new MaterialStoreError(409, "upload_cancelled");
    }
  }

  private markUploadCancelled(sessionId: string, requestId: string): void {
    this.db.run("INSERT OR IGNORE INTO cancelled_material_uploads VALUES (?, ?)", [
      sessionId,
      requestId,
    ]);
  }

  async upload(
    sessionId: string,
    metadata: FileMetadata & { requestId: string },
    body: AsyncIterable<Uint8Array>,
    signal?: AbortSignal,
    expectedSize?: number,
  ): Promise<Material> {
    const max = metadata.mediaType.startsWith("image/") ? IMAGE_LIMIT : DOCUMENT_LIMIT;
    const key = JSON.stringify([sessionId, metadata.requestId]);
    for (;;) {
      this.requireActiveUpload(sessionId, metadata.requestId);
      signal?.throwIfAborted();
      const pending = this.pending.get(key);
      if (!pending) break;
      await pending.catch(() => undefined);
    }
    this.requireSession(sessionId);
    const previous = this.uploadRow(sessionId, metadata.requestId);
    if (previous) {
      const hash = createHash("sha256");
      let size = 0;
      for await (const chunk of body) {
        signal?.throwIfAborted();
        size += chunk.byteLength;
        if (size > max) throw limit();
        hash.update(chunk);
      }
      signal?.throwIfAborted();
      this.requireActiveUpload(sessionId, metadata.requestId);
      if (expectedSize !== undefined && size !== expectedSize) {
        throw new MaterialStoreError(400, "bad_request");
      }
      if (
        previous.displayName !== metadata.displayName ||
        previous.mediaType !== metadata.mediaType ||
        previous.digest !== hash.digest("hex")
      ) {
        throw new MaterialStoreError(409, "request_conflict");
      }
      const item = this.get(sessionId, previous.id);
      if (!item) throw missing();
      return item;
    }
    const write = this.writeOriginal(sessionId, metadata, body, max, signal, expectedSize);
    this.pending.set(key, write);
    try {
      return await write;
    } finally {
      this.pending.delete(key);
    }
  }

  publishResult(
    sessionId: string,
    metadata: FileMetadata & { turnId: string },
    body: AsyncIterable<Uint8Array>,
    signal?: AbortSignal,
  ): Promise<Material> {
    return this.writeOriginal(sessionId, metadata, body, RESULT_LIMIT, signal);
  }

  private async writeOriginal(
    sessionId: string,
    metadata: (FileMetadata & { requestId: string }) | (FileMetadata & { turnId: string }),
    body: AsyncIterable<Uint8Array>,
    max: number,
    signal?: AbortSignal,
    expectedSize?: number,
  ): Promise<Material> {
    const id = randomUUID();
    const result = "turnId" in metadata;
    const ts = now();
    signal?.throwIfAborted();
    const temp = this.path(id, "part");
    this.db
      .transaction(() => {
        this.requireSession(sessionId);
        if (!result) this.requireActiveUpload(sessionId, metadata.requestId);
        this.db.run(
          `INSERT INTO materials(id, sessionId, kind, displayName, mediaType, byteSize, createdAt,
          updatedAt, status, requestId, turnId) VALUES (?, ?, ?, ?, ?, 0, ?, ?, 'writing', ?, ?)`,
          [
            id,
            sessionId,
            result ? "result" : "input",
            metadata.displayName,
            metadata.mediaType,
            ts,
            ts,
            result ? null : metadata.requestId,
            result ? metadata.turnId : null,
          ],
        );
      })
      .immediate();
    let finalized = false;
    try {
      const hash = createHash("sha256");
      let size = 0;
      const file = await open(temp, "wx", 0o600);
      try {
        for await (const chunk of body) {
          signal?.throwIfAborted();
          size += chunk.byteLength;
          if (size > max) throw limit();
          this.db
            .transaction(() => {
              this.requireSession(sessionId);
              this.checkQuota(sessionId, chunk.byteLength);
              this.db.run("UPDATE materials SET byteSize = ? WHERE id = ?", [size, id]);
            })
            .immediate();
          hash.update(chunk);
          let offset = 0;
          while (offset < chunk.byteLength) {
            const { bytesWritten } = await file.write(chunk, offset, chunk.byteLength - offset);
            if (bytesWritten === 0) throw new MaterialStoreError(500, "storage_error");
            offset += bytesWritten;
          }
        }
        signal?.throwIfAborted();
        if (expectedSize !== undefined && size !== expectedSize) {
          throw new MaterialStoreError(400, "bad_request");
        }
        if (!result && size === 0) throw new MaterialStoreError(400, "empty_material");
        await file.sync();
      } finally {
        await file.close();
      }
      signal?.throwIfAborted();
      const item = this.db
        .transaction(() => {
          this.requireSession(sessionId);
          if (!result) this.requireActiveUpload(sessionId, metadata.requestId);
          renameSync(temp, this.path(id, "bin"));
          this.db.run("UPDATE materials SET status = ?, digest = ?, updatedAt = ? WHERE id = ?", [
            result ? "ready" : "processing",
            hash.digest("hex"),
            now(),
            id,
          ]);
          const value = this.get(sessionId, id);
          if (!value) throw missing();
          return value;
        })
        .immediate();
      finalized = true;
      return item;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOSPC") {
        throw new MaterialStoreError(500, "storage_error");
      }
      throw error;
    } finally {
      if (!finalized) {
        this.db.run("DELETE FROM materials WHERE id = ? AND status = 'writing'", [id]);
        this.removeFiles(id);
      }
    }
  }

  finishExtraction(sessionId: string, id: string, segments: readonly MaterialSegment[]): void {
    const data = Buffer.from(JSON.stringify(segments));
    const temp = this.path(id, "index-part");
    try {
      this.db
        .transaction(() => {
          if (this.row(sessionId, id)?.status !== "processing") return;
          this.checkQuota(sessionId, data.byteLength);
          writeFileSync(temp, data, { flag: "wx", mode: 0o600 });
          renameSync(temp, this.path(id, "json"));
          this.db.run(
            `UPDATE materials SET status = 'ready', locatorCount = ?, indexSize = ?,
          updatedAt = ? WHERE id = ?`,
            [segments.length, data.byteLength, now(), id],
          );
        })
        .immediate();
    } finally {
      this.removePath(temp);
    }
  }

  failExtraction(
    sessionId: string,
    id: string,
    errorCode: NonNullable<Material["errorCode"]>,
  ): void {
    this.db.run(
      `UPDATE materials SET status = 'failed', errorCode = ?, updatedAt = ?
      WHERE sessionId = ? AND id = ? AND status = 'processing'`,
      [errorCode, now(), sessionId, id],
    );
  }

  async readIndex(
    sessionId: string,
    id: string,
    preview?: { encoding: MaterialReading["encoding"]; limit: number },
  ): Promise<MaterialSegment[]> {
    const item = this.row(sessionId, id);
    if (item?.kind !== "input" || item.status !== "ready") throw missing();
    // До принятия сообщения настройки принадлежат только запросу. После принятия
    // read_attachment использует ту же кодировку, даже после перезапуска и в форке.
    const encoding = item.readEncoding ?? preview?.encoding;
    if (encoding) {
      if (item.byteSize > TABLE_BYTES_LIMIT) throw limit();
      const file = Bun.file(this.path(item.id, "bin"));
      const text = await decodeTable(file, item.byteSize, encoding, preview?.limit);
      return [{ locator: "text", text }];
    }
    if (!item.locatorCount) return [];
    return JSON.parse(await readFile(this.path(item.id, "json"), "utf8")) as MaterialSegment[];
  }

  content(
    sessionId: string,
    id: string,
  ): { material: Material; file: ReturnType<typeof Bun.file>; digest: string | null } {
    const row = this.row(sessionId, id);
    const item = visible(row);
    if (!row || !item) throw missing();
    return { material: item, file: Bun.file(this.path(row.id, "bin")), digest: row.digest };
  }

  async readBytes(sessionId: string, id: string): Promise<Uint8Array> {
    return new Uint8Array(await this.content(sessionId, id).file.arrayBuffer());
  }

  private linked(sessionId: string, id: string, acceptedOnly = false): boolean {
    return (
      this.db
        .query(
          `SELECT 1 FROM submission_materials m JOIN submissions s
        ON s.sessionId = m.sessionId AND s.key = m.key
        WHERE m.sessionId = ? AND m.materialId = ?
        AND s.status IN ('accepted', ?)
        UNION ALL SELECT 1 FROM fork_materials f JOIN materials m ON m.id = f.materialId
        WHERE f.sessionId = ? AND (f.id = ? OR f.materialId = ?) AND m.kind = 'input'
        LIMIT 1`,
        )
        .get(sessionId, id, acceptedOnly ? "accepted" : "reserved", sessionId, id, id) !== null
    );
  }

  isAcceptedInput(sessionId: string, id: string): boolean {
    return this.linked(sessionId, id, true);
  }

  /** Вызывается в транзакции форка. Публичный ID нужен сохранённому контексту модели. */
  copyInputForFork(parentId: string, childId: string, id: string, copiedFiles: string[]): boolean {
    if (this.isAcceptedInput(childId, id)) return true;
    const source = this.row(parentId, id);
    if (!sourceInput(source)) return false;
    if (!this.isAcceptedInput(parentId, id)) return false;

    this.copyInput(source, childId, copiedFiles, id);
    return true;
  }

  /** Черновики редактирования получают новые ID без привязки к принятой отправке. */
  copyDraftsForEdit(parentId: string, childId: string, ids: readonly string[]): Material[] {
    const copied: string[] = [];
    try {
      return this.db
        .transaction(() => {
          this.requireSession(childId);
          for (const id of ids) {
            const source = this.row(parentId, id);
            if (
              source?.kind !== "input" ||
              source.status !== "ready" ||
              !this.isAcceptedInput(parentId, id)
            )
              throw missing();
            this.checkQuota(childId, source.byteSize + source.indexSize);
            this.copyInput(source, childId, copied);
          }
          return this.resolveAttachments(childId, copied);
        })
        .immediate();
    } catch (error) {
      this.removeDeletedFiles(copied);
      throw error;
    }
  }

  private copyInput(
    source: MaterialRow,
    childId: string,
    copiedFiles: string[],
    historyId?: string,
  ): void {
    const copyId = randomUUID();
    const draft = historyId === undefined;
    const timestamp = now();
    // В истории кодировка закреплена. Для нового сообщения оставляем исходный
    // индекс, если он есть, чтобы пользователь мог заново выбрать кодировку.
    const indexSize = !draft && source.readEncoding ? 0 : source.indexSize;
    this.db.run(
      `INSERT INTO materials(id, sessionId, kind, displayName, mediaType, byteSize, createdAt,
        updatedAt, status, digest, turnId, errorCode, locatorCount, indexSize, readEncoding)
      SELECT ?, ?, kind, displayName, mediaType, byteSize, ?, ?, status, digest, ?, errorCode,
        locatorCount, ?, ? FROM materials WHERE id = ?`,
      [
        copyId,
        childId,
        draft ? timestamp : source.createdAt,
        draft ? timestamp : source.updatedAt,
        draft ? null : source.turnId,
        indexSize,
        draft && indexSize ? null : source.readEncoding,
        source.id,
      ],
    );
    if (!draft) {
      this.db.run("INSERT INTO fork_materials(sessionId, id, materialId) VALUES (?, ?, ?)", [
        childId,
        historyId,
        copyId,
      ]);
    }
    copiedFiles.push(copyId);
    copyFileSync(this.path(source.id, "bin"), this.path(copyId, "bin"), constants.COPYFILE_EXCL);
    if (indexSize > 0) {
      copyFileSync(
        this.path(source.id, "json"),
        this.path(copyId, "json"),
        constants.COPYFILE_EXCL,
      );
    }
  }

  private removeDraftRow(item: MaterialRow): void {
    const { sessionId, id } = item;
    if (item.kind !== "input" || this.linked(sessionId, id)) {
      throw new MaterialStoreError(409, "material_bound");
    }
    if (item.requestId !== null) this.markUploadCancelled(sessionId, item.requestId);
    this.db.run("DELETE FROM submission_materials WHERE sessionId = ? AND materialId = ?", [
      sessionId,
      id,
    ]);
    this.db.run("DELETE FROM materials WHERE id = ?", [id]);
  }

  deleteDraft(sessionId: string, id: string): void {
    this.db
      .transaction(() => {
        const item = this.row(sessionId, id);
        if (!item || item.status === "writing") throw missing();
        this.removeDraftRow(item);
      })
      .immediate();
    this.removeFiles(id);
  }

  cancelUpload(sessionId: string, requestId: string): string | null {
    const id = this.db
      .transaction(() => {
        this.requireSession(sessionId);
        const item = this.uploadRow(sessionId, requestId);
        // Временный файл остаётся у загрузчика, пока тот не закончит очистку.
        if (!item || item.status === "writing") {
          this.markUploadCancelled(sessionId, requestId);
          return null;
        }
        this.removeDraftRow(item);
        return item.id;
      })
      .immediate();
    if (id !== null) this.removeFiles(id);
    return id;
  }

  resolveAttachments(sessionId: string, materialIds: readonly string[]): Material[] {
    if (
      materialIds.length > MAX_MESSAGE_FILES ||
      new Set(materialIds).size !== materialIds.length
    ) {
      throw new MaterialStoreError(400, "bad_request");
    }
    const items = materialIds.map((id) => {
      const item = this.get(sessionId, id);
      if (item?.kind !== "input") throw missing();
      if (item.status !== "ready" || this.linked(sessionId, id)) {
        throw new MaterialStoreError(409, "material_not_ready");
      }
      return item;
    });
    if (items.reduce((sum, item) => sum + item.byteSize, 0) > RESULT_LIMIT) throw limit();
    return items;
  }

  private submission(sessionId: string, key: string): SubmissionRow | null {
    return this.db
      .query<SubmissionRow, [string, string]>(
        "SELECT key, status, turnId, fingerprint FROM submissions WHERE sessionId = ? AND key = ?",
      )
      .get(sessionId, key);
  }

  getSubmission(sessionId: string, key: string): Submission | null {
    const row = this.submission(sessionId, key);
    return row ? submissionView(row) : null;
  }

  reserveSubmission(
    sessionId: string,
    key: string,
    fingerprint: string,
    materialIds: readonly string[],
    turnId?: string,
  ): { submission: Submission; created: boolean } {
    return this.db
      .transaction(() => {
        this.requireSession(sessionId);
        const current = this.submission(sessionId, key);
        if (current) {
          if (current.fingerprint !== fingerprint)
            throw new MaterialStoreError(409, "submission_conflict");
          if (current.status !== "interrupted") {
            return { submission: submissionView(current), created: false };
          }
        }
        this.resolveAttachments(sessionId, materialIds);
        this.db.run(
          `INSERT INTO submissions(sessionId, key, fingerprint, status, turnId)
        VALUES (?, ?, ?, 'reserved', ?) ON CONFLICT(sessionId, key) DO UPDATE SET
        status = excluded.status, turnId = excluded.turnId`,
          [sessionId, key, fingerprint, turnId ?? null],
        );
        this.db.run("DELETE FROM submission_materials WHERE sessionId = ? AND key = ?", [
          sessionId,
          key,
        ]);
        for (const [position, id] of materialIds.entries()) {
          this.db.run("INSERT INTO submission_materials VALUES (?, ?, ?, ?)", [
            sessionId,
            key,
            id,
            position,
          ]);
        }
        return {
          submission: submissionView({
            key,
            status: "reserved",
            turnId: turnId ?? null,
            fingerprint,
          }),
          created: true,
        };
      })
      .immediate();
  }

  acceptSubmission(
    sessionId: string,
    key: string,
    turnId: string,
    readings: Readonly<Record<string, MaterialReading>> = {},
    ocrInputs: readonly string[] = [],
  ): void {
    const change = this.db.run(
      `UPDATE submissions SET status = 'accepted', turnId = ?
      WHERE sessionId = ? AND key = ? AND status = 'reserved'
      AND (turnId IS NULL OR turnId = ?)`,
      [turnId, sessionId, key, turnId],
    );
    if (change.changes !== 1) throw new MaterialStoreError(409, "submission_conflict");
    // Сохраняем оригиналы сканов для ссылок, не включая их в блоки модели.
    for (const [index, id] of ocrInputs.entries()) {
      if (this.isAcceptedInput(sessionId, id)) continue;
      this.materialDigest(sessionId, id);
      this.db.run("INSERT INTO submission_materials VALUES (?, ?, ?, ?)", [
        sessionId,
        key,
        id,
        MAX_MESSAGE_FILES + index,
      ]);
    }
    // В транзакции Session.appendSubmission. Только собственные вложения этого сообщения.
    for (const [id, reading] of Object.entries(readings)) {
      const saved = this.db.run(
        `UPDATE materials SET readEncoding = ? WHERE sessionId = ? AND id = ?
          AND mediaType IN ('text/csv', 'text/tab-separated-values')
          AND id IN (SELECT materialId FROM submission_materials WHERE sessionId = ? AND key = ?)`,
        [reading.encoding, sessionId, id, sessionId, key],
      );
      if (saved.changes !== 1) throw new MaterialStoreError(400, "bad_request");
    }
  }

  interruptSubmission(sessionId: string, key: string, turnId?: string): void {
    this.db.run(
      `UPDATE submissions SET status = 'interrupted'
      WHERE sessionId = ? AND key = ? AND status = 'reserved' AND (? IS NULL OR turnId = ?)`,
      [sessionId, key, turnId ?? null, turnId ?? null],
    );
  }

  /** Восстановление выполняет только сервер, владеющий очередью разборов. */
  recover(queued?: () => ReadonlySet<string>): void {
    this.db
      .transaction(() => {
        this.db.run("DELETE FROM materials WHERE status = 'writing'");
        this.db.run(
          "UPDATE materials SET status = 'failed', errorCode = 'interrupted' WHERE status = 'processing'",
        );
        this.db.run("UPDATE submissions SET status = 'interrupted' WHERE status = 'reserved'");
      })
      .immediate();
    // У прерванной до постановки в очередь загрузки нет владельца для повторной отправки.
    if (queued) {
      let retained: ReadonlySet<string> | undefined;
      const rows = this.db
        .query<{ sessionId: string; id: string }, []>(
          `SELECT sessionId, id FROM materials m WHERE requestId GLOB 'channel:*' AND kind = 'input'
         AND NOT EXISTS (SELECT 1 FROM submission_materials sm JOIN submissions s
           ON s.sessionId=sm.sessionId AND s.key=sm.key
           WHERE sm.materialId=m.id AND s.status='accepted')`,
        )
        .all();
      for (const { sessionId, id } of rows) {
        if (this.linked(sessionId, id)) continue;
        retained ??= queued();
        if (!retained.has(id)) this.deleteDraft(sessionId, id);
      }
    }
    this.expireDrafts();
    this.sweepFiles();
  }

  expireDrafts(): void {
    const ids = this.db
      .transaction(() => {
        const drafts = this.db
          .query<{ id: string; sessionId: string }, [number]>(
            "SELECT id, sessionId FROM materials WHERE kind = 'input' AND status IN ('ready', 'failed') AND updatedAt < ?",
          )
          .all(now() - DRAFT_TTL)
          .filter(({ sessionId, id }) => !this.linked(sessionId, id));
        for (const { id } of drafts) {
          this.db.run("DELETE FROM submission_materials WHERE materialId = ?", [id]);
          this.db.run("DELETE FROM materials WHERE id = ?", [id]);
        }
        return drafts;
      })
      .immediate();
    for (const { id } of ids) this.removeFiles(id);
  }

  /** Удаляет только файлы приватного каталога со служебными именами без записей в БД. */
  sweepFiles(): void {
    const root = this.root;
    if (root === null || !existsSync(root)) return;
    this.db
      .transaction(() => {
        for (const name of readdirSync(root)) {
          const match = /^([a-f0-9-]{36})\.(bin|part|json|index-part)$/.exec(name);
          if (!match?.[1]) continue;
          const row = this.db
            .query<MaterialRow, [string]>("SELECT * FROM materials WHERE id = ?")
            .get(match[1]);
          const expected =
            row &&
            (match[2] === "part"
              ? row.status === "writing"
              : match[2] === "bin"
                ? row.status !== "writing"
                : match[2] === "json" && row.indexSize > 0);
          if (!expected) this.removePath(join(root, name));
        }
      })
      .immediate();
  }

  closeMemory(): void {
    if (this.root !== null) rmSync(this.root, { recursive: true, force: true });
  }

  /** Вызывается после фиксации каскадного удаления сессии. */
  removeDeletedFiles(ids: readonly string[]): void {
    for (const id of ids) this.removeFiles(id);
  }

  private removeFiles(id: string): void {
    if (this.root === null) return;
    for (const extension of ["part", "bin", "json", "index-part"]) {
      this.removePath(join(this.root, `${id}.${extension}`));
    }
  }

  private removePath(path: string): void {
    try {
      rmSync(path, { force: true });
    } catch {
      // Windows может удерживать файл во время чтения; следующий sweep повторит удаление.
    }
  }
}

function submissionView(row: SubmissionRow): Submission {
  return { status: row.status, ...(row.turnId ? { turnId: row.turnId } : {}) };
}
