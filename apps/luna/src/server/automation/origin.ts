import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { EventLog } from "@luna/core";
import type { EventItem } from "../events/types.ts";
import type { LocalChange } from "./local.ts";

const maxDepth = 8;
function key(dir: string, path: string, version: string, removed: boolean) {
  return createHash("sha256")
    .update(JSON.stringify([dir, path.replaceAll("\\", "/").normalize("NFC"), version, removed]))
    .digest("hex");
}
function setup(db: Database) {
  db.run(
    "CREATE TABLE IF NOT EXISTS automation_origin(k TEXT PRIMARY KEY, chain TEXT NOT NULL, created INTEGER NOT NULL)",
  );
}
function chain(db: Database, k: string): string[] {
  const row = db
    .query<{ chain: string }, [string]>("SELECT chain FROM automation_origin WHERE k=?")
    .get(k);
  return row ? JSON.parse(row.chain) : [];
}
function put(db: Database, k: string, ids: string[]) {
  db.run("INSERT OR REPLACE INTO automation_origin VALUES(?,?,?)", [
    k,
    JSON.stringify(ids.slice(0, maxDepth)),
    Date.now(),
  ]);
  // Ограничиваем журнал, не опрашиваем систему и не храним имена файлов.
  const last =
    db.query<{ n: number }, []>("SELECT max(rowid) n FROM automation_origin").get()?.n ?? 0;
  if (last % 128 === 0) db.run("DELETE FROM automation_origin WHERE rowid<=?", [last - 20000]);
}
export function recordChanges(
  log: EventLog,
  sessionId: string,
  runId: string,
  id: string,
  changes: LocalChange[],
) {
  if (!changes.length) return;
  const dir = log.info(sessionId)?.workdir;
  if (!dir) return;
  log.automationStore((db) => {
    setup(db);
    const ids = [...chain(db, runId), id];
    for (const change of changes)
      put(db, key(dir, change.path, change.version, change.removed), ids);
  });
}
export function externalChanges(
  log: EventLog,
  sid: string,
  id: string,
  batch: string,
  events: EventItem[],
) {
  if (!events.some((e) => e.path)) return events;
  const dir = log.info(sid)?.workdir;
  if (!dir) return events;
  return log.automationStore((db) => {
    setup(db);
    const sources = new Set<string>();
    const result = events.filter((event) => {
      if (!event.path) return true;
      const ids = chain(
        db,
        key(dir, event.path, event.id.replace(/^deleted:/, ""), event.removed === true),
      );
      if (ids.includes(id) || ids.length >= maxDepth) return false;
      for (const item of ids) sources.add(item);
      return true;
    });
    if (sources.size) put(db, batch, [...sources]);
    return result;
  });
}
