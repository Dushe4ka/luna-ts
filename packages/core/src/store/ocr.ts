import type { Database } from "bun:sqlite";
import { type OcrResult, OcrSettings, type OcrSource, type SourceOrigin } from "@luna/protocol";

interface Page extends OcrSource {
  key: string;
  result: OcrResult;
}
interface Row {
  origin: string;
  revision: string;
  cacheKey: string;
  result: string;
}

const maxPages = 512;
const maxBytes = 8 * 1024 * 1024;

/** Локальные страницы живут отдельно от истории. Временные результаты не попадают в WAL. */
export class OcrStore {
  private readonly temporary = new Map<string, { sessionId: string; page: Page; size: number }>();
  constructor(private readonly db: Database) {
    db.run(
      "CREATE TABLE IF NOT EXISTS ocr_settings(id INTEGER PRIMARY KEY, settings TEXT NOT NULL)",
    );
    db.run(
      "CREATE TABLE IF NOT EXISTS ocr_install(id INTEGER PRIMARY KEY, stamp TEXT, version TEXT)",
    );
    db.run(`CREATE TABLE IF NOT EXISTS ocr_pages(
   sessionId TEXT NOT NULL, origin TEXT NOT NULL, revision TEXT NOT NULL, cacheKey TEXT NOT NULL,
   id TEXT UNIQUE NOT NULL, result TEXT NOT NULL, materialId TEXT,
   PRIMARY KEY(sessionId,origin,cacheKey))`);
    db.run(`CREATE TRIGGER IF NOT EXISTS delete_session_ocr AFTER DELETE ON sessions BEGIN
    DELETE FROM ocr_pages WHERE sessionId = OLD.id;
  END`);
    db.run(`CREATE TRIGGER IF NOT EXISTS delete_material_ocr AFTER DELETE ON materials BEGIN
    DELETE FROM ocr_pages WHERE sessionId = OLD.sessionId AND materialId = OLD.id;
  END`);
  }
  settings(): OcrSettings {
    const row = this.db
      .query<{ settings: string }, []>("SELECT settings FROM ocr_settings WHERE id=1")
      .get();
    return row
      ? OcrSettings.parse(JSON.parse(row.settings))
      : { enabled: false, save: true, languages: ["rus", "eng"] };
  }
  configure(settings: OcrSettings) {
    this.db.run("INSERT OR REPLACE INTO ocr_settings VALUES (1,?)", [JSON.stringify(settings)]);
    this.temporary.clear();
  }
  // Метаданные только для быстрого статуса. Здесь нет разрешённых хешей.
  installed() {
    return this.db
      .query<{ stamp: string; version: string }, []>(
        "SELECT stamp,version FROM ocr_install WHERE id=1",
      )
      .get();
  }
  installation(pack: { stamp: string; version: string } | null) {
    if (!pack) this.db.run("DELETE FROM ocr_install");
    else
      this.db.run("INSERT OR REPLACE INTO ocr_install VALUES(1,?,?)", [pack.stamp, pack.version]);
  }
  forgetSessions(ids: readonly string[]) {
    for (const [id, item] of this.temporary)
      if (ids.includes(item.sessionId)) this.temporary.delete(id);
  }
  clear(sessionId: string, origin: SourceOrigin) {
    const address = JSON.stringify(origin);
    this.db.run("DELETE FROM ocr_pages WHERE sessionId=? AND origin=?", [sessionId, address]);
    for (const [id, item] of this.temporary)
      if (item.sessionId === sessionId && JSON.stringify(item.page.origin) === address)
        this.temporary.delete(id);
  }
  private decode(row: Row): Page {
    return {
      origin: JSON.parse(row.origin),
      revision: row.revision,
      key: row.cacheKey,
      result: JSON.parse(row.result),
    };
  }
  find(sessionId: string, id: string, save: boolean): Page | undefined {
    if (!save) {
      const item = this.temporary.get(id);
      return item?.sessionId === sessionId ? item.page : undefined;
    }
    const row = this.db
      .query<Row, [string, string]>("SELECT * FROM ocr_pages WHERE sessionId=? AND id=?")
      .get(sessionId, id);
    return row ? this.decode(row) : undefined;
  }
  cached(sessionId: string, source: OcrSource, key: string, save: boolean) {
    if (!save) return this.pages(sessionId, source, false).find((item) => item.key === key)?.result;
    const row = this.db
      .query<Row, [string, string, string]>(
        "SELECT * FROM ocr_pages WHERE sessionId=? AND origin=? AND cacheKey=?",
      )
      .get(sessionId, JSON.stringify(source.origin), key);
    return row ? this.decode(row).result : undefined;
  }
  pages(sessionId: string, { origin, revision }: OcrSource, save: boolean): Page[] {
    const address = JSON.stringify(origin);
    if (!save)
      return [...this.temporary.values()]
        .filter(
          (item) =>
            item.sessionId === sessionId &&
            JSON.stringify(item.page.origin) === address &&
            item.page.revision === revision,
        )
        .map((item) => item.page);
    return this.db
      .query<Row, [string, string, string]>(
        "SELECT * FROM ocr_pages WHERE sessionId=? AND origin=? AND revision=?",
      )
      .all(sessionId, address, revision)
      .map((row) => this.decode(row));
  }
  put(sessionId: string, page: Page, save: boolean): boolean {
    const { origin, revision, key, result } = page;
    const address = JSON.stringify(origin);
    const data = JSON.stringify(result);
    const size = Buffer.byteLength(data);
    if (!save) {
      let total = size;
      for (const item of this.temporary.values()) total += item.size;
      if (total > maxBytes || this.temporary.size >= maxPages) return false;
      this.temporary.set(result.id, { sessionId, page, size });
      return true;
    }
    return this.db
      .transaction(() => {
        this.db.run("DELETE FROM ocr_pages WHERE sessionId=? AND origin=? AND revision<>?", [
          sessionId,
          address,
          revision,
        ]);
        const used = this.db
          .query<{ n: number; bytes: number }, [string]>(
            "SELECT count(*) n,coalesce(sum(length(CAST(result AS BLOB))),0) bytes FROM ocr_pages WHERE sessionId=?",
          )
          .get(sessionId);
        if (!used || used.n >= maxPages || used.bytes + size > maxBytes) return false;
        this.db.run(
          "INSERT INTO ocr_pages(sessionId,origin,revision,cacheKey,id,result,materialId) VALUES (?,?,?,?,?,?,?)",
          [
            sessionId,
            address,
            revision,
            key,
            result.id,
            data,
            origin.kind === "material" ? origin.id : null,
          ],
        );
        return true;
      })
      .immediate();
  }
}
