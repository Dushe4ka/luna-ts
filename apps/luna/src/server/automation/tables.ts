import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { type AutomationLease, AutomationStoreError } from "@luna/core";
import type { AutomationItem, AutomationNode, AutomationPermission } from "@luna/protocol";
import {
  AutomationRecordKey,
  AutomationRecordOperation,
  AutomationRecordValue,
  AutomationTableCommand,
  AutomationTableName,
  AutomationTableQuery,
} from "@luna/protocol";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { isMain } from "../../profiles/capabilities.ts";
import type { ServerState } from "../app.ts";
import { automationInPlan, automationScopeInfo } from "./scope.ts";
import { type TableScope, tableStore } from "./tables-store.ts";

type Fields = AutomationItem["fields"];

export type { TableScope } from "./tables-store.ts";

function invalid(field: string): never {
  throw new AutomationStoreError(422, "invalid_records", field);
}

function config(node: AutomationNode) {
  if (node.type !== "records" || node.version !== 1) invalid("type");
  const {
    table,
    operation,
    onError: _onError,
    timeoutMs: _timeout,
    strict: _strict,
    ...query
  } = node.config;
  const name = AutomationTableName.safeParse(table);
  if (!name.success) invalid("table");
  const op = AutomationRecordOperation.safeParse(operation);
  if (!op.success) invalid("operation");
  const page = AutomationTableQuery.safeParse(query);
  if (!page.success || (op.data !== "list" && Object.keys(query).length)) invalid("query");
  return { table: name.data, operation: op.data, query: page.data };
}

function recordKey(raw: unknown) {
  const key = AutomationRecordKey.safeParse(Number.isSafeInteger(raw) ? String(raw) : raw);
  return key.success ? key.data : invalid("key");
}

function recordValue(raw: unknown) {
  const value = AutomationRecordValue.safeParse(raw);
  return value.success ? value.data : invalid("value");
}

/** Валидатор публикации. Динамические значения повторно проверяются после resolveInputs. */
export function validateRecords(node: AutomationNode) {
  const parsed = config(node);
  const { operation } = parsed;
  const required = operation === "list" ? [] : operation === "upsert" ? ["key", "value"] : ["key"];
  for (const name of Object.keys(node.inputs)) if (!required.includes(name)) invalid(name);
  for (const name of required) {
    const input = node.inputs[name];
    if (!input) invalid(name);
    if (input.kind === "literal") {
      if (name === "key") recordKey(input.value);
      else recordValue(input.value);
    }
  }
  return parsed;
}

export function recordsPermissions(node: AutomationNode): AutomationPermission[] {
  if (node.type !== "records") return [];
  const { table, operation } = validateRecords(node);
  const write = operation === "upsert" || operation === "delete";
  return [{ kind: write ? "write" : "read", resource: `records://${encodeURIComponent(table)}` }];
}

function denied(): never {
  throw new AutomationStoreError(404, "not_found");
}

/** Вызывается непосредственно перед запросом, включая старые чаты. */
export function tableScope(state: ServerState, sessionId: string, write: boolean): TableScope {
  const info = automationScopeInfo(state, sessionId);
  if (!info || Object.hasOwn(info.meta, "telegram") || state.reviewing.has(info.workdir)) denied();
  if (write && automationInPlan(state, sessionId, info)) denied();
  if (Object.hasOwn(info.meta, "leadProfile")) {
    const profile = state.runtimes.peek(sessionId)?.resolvedProfile();
    if (
      !profile ||
      (!isMain(profile) &&
        !profile.card.record.spec.capabilities.includes(write ? "write" : "read"))
    )
      denied();
  }
  return { ownerId: "local", projectId: createHash("sha256").update(info.workdir).digest("hex") };
}

/** Использовать внутри транзакции commitStep, после проверки аренды исполнителем. */
export function recordsScope(
  state: ServerState,
  { run }: Pick<AutomationLease, "run">,
  node: AutomationNode,
): TableScope {
  const [permission] = recordsPermissions(node);
  if (!permission || permission.kind === "notify") denied();
  const scope = tableScope(state, run.sessionId, permission.kind === "write");
  const grant = state.log.automations().grant(run.sessionId, run.automationId, run.version);
  if (
    !grant ||
    grant.id !== run.grantId ||
    grant.revision !== run.grantRevision ||
    grant.ownerId !== scope.ownerId ||
    grant.projectId !== scope.projectId ||
    !grant.permissions.some((p) => p.kind === permission.kind && p.resource === permission.resource)
  )
    denied();
  return scope;
}

/** Синхронная операция в доверенной области сервера. Проба не открывает рабочие данные. */
export function executeRecords(
  db: Database,
  scope: TableScope,
  node: AutomationNode,
  inputs: Fields,
  preview: boolean,
): Fields {
  const { operation, table, query } = config(node);
  if (operation === "list") {
    if (preview) return { rows: [], next: null, count: 0 };
    const { rows, next } = tableStore(db, scope, { operation, table, ...query });
    return { rows, next, count: rows.length };
  }
  const key = recordKey(inputs.key);
  if (operation === "upsert") {
    const value = recordValue(inputs.value);
    if (!preview) tableStore(db, scope, { operation, table, key, value });
    return { key, value, saved: !preview };
  }
  if (operation === "delete") {
    const deleted = !preview && tableStore(db, scope, { operation, table, key }).deleted === true;
    return { key, deleted };
  }
  const row = preview ? undefined : tableStore(db, scope, { operation, table, key }).rows[0];
  return { key, found: !!row, value: row?.value ?? null };
}

/** Регистрируется внутри automationRoutes до wildcard. Ключи и значения не попадают в URL. */
export function automationTableRoutes(app: Hono, state: ServerState) {
  app.post(
    "/sessions/:sessionId/automations/tables",
    bodyLimit({ maxSize: 128 * 1024 }),
    async (c) => {
      c.header("Cache-Control", "no-store");
      const body = await c.req.json().catch(() => null);
      const parsed = AutomationTableCommand.safeParse(body);
      if (!parsed.success) return c.json({ error: "invalid_records" }, 422);
      const cmd = parsed.data;
      const write = !["tables", "list", "get"].includes(cmd.operation);
      try {
        const scope = tableScope(state, c.req.param("sessionId"), write);
        return c.json(state.log.automationStore((db) => tableStore(db, scope, cmd)));
      } catch (error) {
        if (error instanceof AutomationStoreError)
          return c.json({ error: error.code }, error.status);
        throw error;
      }
    },
  );
}
