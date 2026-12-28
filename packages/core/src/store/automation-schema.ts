import type { Database } from "bun:sqlite";

// У хранилища свой формат, независимо от user_version журнала и версии JSON-снимков.
// Частичные индексы позволяют обнаружить запись новой сборки без сканирования истории.
const UNKNOWN_FORMAT = "formatVersion <> 1";
const UNKNOWN = "json_extract(content, '$.schemaVersion') IS NOT 1";

/** Журнал и отдельное соединение проверок используют одну схему билетов. */
export function initAutomationReviewSchema(db: Database): void {
  db.run(`CREATE TABLE IF NOT EXISTS automation_reviews (
    review_id TEXT PRIMARY KEY,
    schema_version INTEGER NOT NULL DEFAULT 1,
    grant_id TEXT NOT NULL,
    session_id TEXT,
    call_key TEXT NOT NULL,
    operation TEXT NOT NULL,
    actor TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected','consumed','revoked')),
    UNIQUE(grant_id,call_key)
  )`);
  db.run("CREATE INDEX IF NOT EXISTS automation_reviews_expiry ON automation_reviews(expires_at)");
  db.run(`CREATE INDEX IF NOT EXISTS automation_reviews_unknown_v1
    ON automation_reviews(schema_version) WHERE schema_version <> 1`);
  const columns = db.query<{ name: string }, []>("PRAGMA table_info(automation_reviews)").all();
  if (!columns.some(({ name }) => name === "session_id")) {
    db.run("ALTER TABLE automation_reviews ADD COLUMN session_id TEXT");
  }
  db.run(`CREATE INDEX IF NOT EXISTS automation_reviews_session
    ON automation_reviews(session_id) WHERE session_id IS NOT NULL`);
}

/** Выполняется при открытии EventLog под общей блокировкой BEGIN IMMEDIATE. */
export function initAutomationSchema(db: Database): void {
  db.run(`CREATE TABLE IF NOT EXISTS automation_definitions(
    automationId TEXT PRIMARY KEY, sessionId TEXT NOT NULL, ownerId TEXT NOT NULL,
    projectId TEXT NOT NULL, title TEXT NOT NULL, state TEXT NOT NULL,
    currentVersion INTEGER NOT NULL, revision INTEGER NOT NULL, formatVersion INTEGER NOT NULL DEFAULT 1,
    createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL)`);
  db.run(`CREATE INDEX IF NOT EXISTS automation_by_session
    ON automation_definitions(sessionId, updatedAt DESC, automationId)`);
  db.run(`CREATE INDEX IF NOT EXISTS automation_definitions_unknown_v1
    ON automation_definitions(automationId) WHERE ${UNKNOWN_FORMAT}`);

  db.run(`CREATE TABLE IF NOT EXISTS automation_drafts(
    draftId TEXT PRIMARY KEY, automationId TEXT NOT NULL UNIQUE, sessionId TEXT NOT NULL,
    baseVersion INTEGER NOT NULL, revision INTEGER NOT NULL, title TEXT NOT NULL,
    content TEXT NOT NULL, updatedAt INTEGER NOT NULL)`);
  db.run("CREATE INDEX IF NOT EXISTS automation_drafts_session ON automation_drafts(sessionId)");
  db.run(`CREATE INDEX IF NOT EXISTS automation_drafts_unknown_v1
    ON automation_drafts(draftId) WHERE ${UNKNOWN}`);

  db.run(`CREATE TABLE IF NOT EXISTS automation_versions(
    automationId TEXT NOT NULL, version INTEGER NOT NULL, sessionId TEXT NOT NULL,
    revision INTEGER NOT NULL, title TEXT NOT NULL, grantId TEXT NOT NULL,
    createdAt INTEGER NOT NULL, content TEXT NOT NULL, PRIMARY KEY(automationId, version))`);
  db.run(`CREATE INDEX IF NOT EXISTS automation_versions_history
    ON automation_versions(sessionId, automationId, version DESC)`);
  db.run(`CREATE INDEX IF NOT EXISTS automation_versions_unknown_v1
    ON automation_versions(automationId) WHERE ${UNKNOWN}`);

  db.run(`CREATE TABLE IF NOT EXISTS automation_grants(
    automationId TEXT NOT NULL, version INTEGER NOT NULL, sessionId TEXT NOT NULL,
    grantId TEXT NOT NULL UNIQUE, ticketId TEXT NOT NULL UNIQUE, content TEXT NOT NULL,
    PRIMARY KEY(automationId, version))`);
  db.run("CREATE INDEX IF NOT EXISTS automation_grants_session ON automation_grants(sessionId)");

  db.run(`CREATE TABLE IF NOT EXISTS automation_requests(
    sessionId TEXT NOT NULL, ownerId TEXT NOT NULL, projectId TEXT NOT NULL,
    operation TEXT NOT NULL, requestId TEXT NOT NULL, digest TEXT NOT NULL,
    response TEXT NOT NULL, createdAt INTEGER NOT NULL,
    PRIMARY KEY(sessionId, ownerId, projectId, operation, requestId))`);
  db.run(
    "CREATE INDEX IF NOT EXISTS automation_requests_history ON automation_requests(createdAt)",
  );

  initAutomationReviewSchema(db);
  // До удаления грантов ещё можно определить сессию билетов прежнего формата.
  db.run(`CREATE TRIGGER IF NOT EXISTS delete_session_automation_reviews BEFORE DELETE ON sessions BEGIN
    DELETE FROM automation_reviews WHERE session_id = OLD.id;
    DELETE FROM automation_reviews WHERE session_id IS NULL AND grant_id IN (
      SELECT grantId FROM automation_grants WHERE sessionId = OLD.id
    );
  END`);
  db.run(`CREATE TRIGGER IF NOT EXISTS delete_session_automations AFTER DELETE ON sessions BEGIN
    DELETE FROM automation_requests WHERE sessionId = OLD.id;
    DELETE FROM automation_grants WHERE sessionId = OLD.id;
    DELETE FROM automation_versions WHERE sessionId = OLD.id;
    DELETE FROM automation_drafts WHERE sessionId = OLD.id;
    DELETE FROM automation_definitions WHERE sessionId = OLD.id;
  END`);
}

export function hasUnknownAutomationVersion(db: Database): boolean {
  return !!db
    .query(`SELECT 1 FROM automation_definitions WHERE ${UNKNOWN_FORMAT}
    UNION ALL SELECT 1 FROM automation_versions WHERE ${UNKNOWN}
    UNION ALL SELECT 1 FROM automation_drafts WHERE ${UNKNOWN} LIMIT 1`)
    .get();
}
