import type { Database } from "bun:sqlite";
import { AutomationStoreError } from "@luna/core";
import type {
  AutomationRecordRow,
  AutomationTableCommand,
  AutomationTableInfo,
  AutomationTablePage,
  AutomationTableQuery,
} from "@luna/protocol";
import { AutomationId, type AutomationValue } from "@luna/protocol";

export type TableScope = { ownerId: string; projectId: string };
type Table = AutomationTableInfo & { id: number };
type Row = { key: string; body: string; revision: string };
type Action =
  | AutomationTableCommand
  | {
      operation: "upsert";
      table: string;
      key: string;
      value: AutomationValue;
      expectedRevision?: never;
    }
  | { operation: "delete"; table: string; key: string; expectedRevision?: never };

const schema = `
  CREATE TABLE IF NOT EXISTS automation_record_tables (
    id INTEGER PRIMARY KEY,
    owner TEXT NOT NULL, project TEXT NOT NULL, name TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0, revision TEXT NOT NULL,
    UNIQUE(owner, project, name)
  );
  CREATE TABLE IF NOT EXISTS automation_records (
    tableId INTEGER NOT NULL REFERENCES automation_record_tables(id) ON DELETE CASCADE,
    key TEXT NOT NULL, body TEXT NOT NULL, revision TEXT NOT NULL,
    PRIMARY KEY(tableId, key)
  ) WITHOUT ROWID;
`;

function conflict(): never {
  throw new AutomationStoreError(409, "table_changed");
}

function decode({ key, body, revision }: Row): AutomationRecordRow {
  return { key, value: JSON.parse(body), revision };
}

// Порядок полей объекта не меняет запись и её ревизию.
function encode(data: AutomationValue) {
  return JSON.stringify(data, (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, value[key]]),
        )
      : value,
  );
}

function browse(
  db: Database,
  tableId: number,
  query: AutomationTableQuery,
  page: AutomationTablePage,
) {
  const { limit = 25, after = "", search = "" } = query;
  // Досрочный выход из iterate оставляет курсор активным. Не переиспользуем его из кэша.
  const cursor = db.prepare<Row, [number, string, string, number]>(
    `SELECT key, body, revision FROM automation_records
     WHERE tableId=? AND key>? AND instr(key,?)>0 ORDER BY key LIMIT ?`,
  );
  // Вторая граница на размер результата защищает журнал последующих шагов от больших страниц.
  let bytes = 0;
  try {
    for (const row of cursor.iterate(tableId, after, search, limit + 1)) {
      bytes += Buffer.byteLength(row.body);
      if (page.rows.length === limit || bytes > 512 * 1024) {
        page.next = page.rows.at(-1)?.key ?? null;
        break;
      }
      page.rows.push(decode(row));
    }
  } finally {
    cursor.finalize();
  }
}

/** Имя таблицы всегда параметр данных. Внутренний id получаем заново в той же транзакции. */
function apply(db: Database, { ownerId, projectId }: TableScope, cmd: Action): AutomationTablePage {
  const page: AutomationTablePage = { tables: [], rows: [], next: null };
  if (
    !db
      .query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='automation_record_tables'")
      .get()
  ) {
    if (cmd.operation === "create" || cmd.operation === "upsert") {
      if (cmd.operation === "upsert" && cmd.expectedRevision) conflict();
      db.exec(schema);
    } else if ("expectedRevision" in cmd) conflict();
    else return page;
  }
  if (cmd.operation === "tables") {
    const limit = cmd.limit ?? 25;
    page.tables = db
      .query<AutomationTableInfo, [string, string, string, number]>(
        `SELECT name, count, revision FROM automation_record_tables
       WHERE owner=? AND project=? AND name>? ORDER BY name LIMIT ?`,
      )
      .all(ownerId, projectId, cmd.after ?? "", limit + 1);
    if (page.tables.length > limit) {
      page.tables.pop();
      page.next = page.tables.at(-1)?.name ?? null;
    }
    return page;
  }

  const lookup = db.query<Table, [string, string, string]>(
    "SELECT id, name, count, revision FROM automation_record_tables WHERE owner=? AND project=? AND name=?",
  );
  let table = lookup.get(ownerId, projectId, cmd.table);
  if (cmd.operation === "create" && table) conflict();
  if (!table) {
    if ("expectedRevision" in cmd && cmd.expectedRevision) conflict();
    if (cmd.operation !== "create" && cmd.operation !== "upsert") return page;
    const revision = crypto.randomUUID();
    const result = db
      .query("INSERT INTO automation_record_tables(owner,project,name,revision) VALUES (?,?,?,?)")
      .run(ownerId, projectId, cmd.table, revision);
    table = { id: Number(result.lastInsertRowid), name: cmd.table, revision, count: 0 };
  }
  const { id, ...info } = table;
  page.tables.push(info);
  if (cmd.operation === "create") return page;
  if (cmd.operation === "rename" || cmd.operation === "drop") {
    if (cmd.expectedRevision !== info.revision) conflict();
    if (cmd.operation === "drop") {
      // В том числе для подключений с выключенным foreign_keys.
      db.query("DELETE FROM automation_records WHERE tableId=?").run(id);
      db.query("DELETE FROM automation_record_tables WHERE id=?").run(id);
      page.tables = [];
      return page;
    }
    if (cmd.name === info.name) return page;
    if (lookup.get(ownerId, projectId, cmd.name)) conflict();
    info.name = cmd.name;
    info.revision = crypto.randomUUID();
    db.query("UPDATE automation_record_tables SET name=?,revision=? WHERE id=?").run(
      info.name,
      info.revision,
      id,
    );
    return page;
  }
  if (cmd.operation === "list") {
    browse(db, id, cmd, page);
    return page;
  }
  const { key } = cmd;
  const row = db
    .query<Row, [number, string]>(
      "SELECT key,body,revision FROM automation_records WHERE tableId=? AND key=?",
    )
    .get(id, key);
  if (cmd.operation === "get") {
    if (row) page.rows.push(decode(row));
    return page;
  }
  if (cmd.expectedRevision !== undefined && cmd.expectedRevision !== (row?.revision ?? null))
    conflict();
  if (cmd.operation === "delete") {
    if (!row) return page;
    db.query("DELETE FROM automation_records WHERE tableId=? AND key=?").run(id, key);
    page.deleted = true;
    info.count--;
  } else {
    const body = encode(cmd.value);
    if (row?.body === body) {
      page.rows.push(decode(row));
      return page;
    }
    const revision = crypto.randomUUID();
    db.query(`INSERT INTO automation_records(tableId,key,body,revision) VALUES (?,?,?,?)
      ON CONFLICT(tableId,key) DO UPDATE SET body=excluded.body,revision=excluded.revision`).run(
      id,
      key,
      body,
      revision,
    );
    if (!row) info.count++;
    page.rows.push({ key, value: cmd.value, revision });
  }
  info.revision = crypto.randomUUID();
  db.query("UPDATE automation_record_tables SET count=?,revision=? WHERE id=?").run(
    info.count,
    info.revision,
    id,
  );
  return page;
}

/** Получает проверенные параметры от executeRecords либо от HTTP-обработчика. */
export function tableStore(db: Database, scope: TableScope, cmd: Action): AutomationTablePage {
  if (
    !AutomationId.safeParse(scope.ownerId).success ||
    !AutomationId.safeParse(scope.projectId).success
  )
    throw new AutomationStoreError(404, "not_found");
  const operation = db.transaction(() => apply(db, scope, cmd));
  return ["tables", "get", "list"].includes(cmd.operation) ? operation() : operation.immediate();
}
