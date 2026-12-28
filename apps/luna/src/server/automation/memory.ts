import type { Database } from "bun:sqlite";
import { AutomationValue } from "@luna/protocol";
import { sensitiveEventText } from "../events/sensitive.ts";
import { allowedEffect, identity, type RunContext } from "./model.ts";
import { fingerprint } from "./model-cache.ts";

export type MemoryMode = "isolated" | "automation" | "project";
export function memoryResource(mode: MemoryMode, key: string) {
  return `memory:${mode}:${key}`;
}
export interface MemoryView {
  read(key: string): { revision: number; value: AutomationValue } | null;
  /** Check write access without disclosing the stored value to a write-only step. */
  writeRevision(key: string): number;
  write(key: string, value: AutomationValue, expected: number): number;
}
export function openMemory(db: Database, mode: MemoryMode, ctx: RunContext): MemoryView {
  db.run(
    "CREATE TABLE IF NOT EXISTS automation_memory(scope TEXT,name TEXT,revision INTEGER,data TEXT,PRIMARY KEY(scope,name))",
  );
  const { ownerId, projectId, automationId, version } = ctx.access.grant;
  if (!["isolated", "automation", "project"].includes(mode)) throw Error("invalid_memory");
  const snapshot = identity(ctx);
  const scope = fingerprint(
    ownerId,
    projectId,
    mode,
    ctx.access.scope.channel ?? null,
    mode === "project" ? null : [automationId, version],
    mode === "isolated" ? [ctx.runId, ctx.itemId] : null,
  );
  function verify(kind: "read" | "write", key: string) {
    if (
      !key ||
      snapshot !== identity(ctx) ||
      allowedEffect(ctx, {
        operationId: fingerprint(ctx.runId, ctx.stepId, key),
        nodeId: ctx.nodeId,
        digest: fingerprint(scope, key, kind),
        permission: { kind, resource: memoryResource(mode, key) },
      }) !== "allow"
    )
      throw Error("memory_denied");
  }
  return {
    read(key) {
      verify("read", key);
      const row = db
        .query<{ revision: number; data: string }, [string, string]>(
          "SELECT revision,data FROM automation_memory WHERE scope=? AND name=?",
        )
        .get(scope, key);
      return row
        ? { revision: row.revision, value: AutomationValue.parse(JSON.parse(row.data)) }
        : null;
    },
    writeRevision(key) {
      verify("write", key);
      if (ctx.preview) throw Error("memory_denied");
      return (
        db
          .query<{ revision: number }, [string, string]>(
            "SELECT revision FROM automation_memory WHERE scope=? AND name=?",
          )
          .get(scope, key)?.revision ?? 0
      );
    },
    write(key, value, expected) {
      verify("write", key);
      const data = JSON.stringify(AutomationValue.parse(value));
      if (
        ctx.preview ||
        data.length > 65536 ||
        sensitiveEventText(data) ||
        !Number.isSafeInteger(expected) ||
        expected < 0
      )
        throw Error("memory_denied");
      const changed =
        expected === 0
          ? db
              .query("INSERT OR IGNORE INTO automation_memory VALUES(?,?,1,?)")
              .run(scope, key, data)
          : db
              .query(
                "UPDATE automation_memory SET data=?,revision=revision+1 WHERE scope=? AND name=? AND revision=?",
              )
              .run(data, scope, key, expected);
      if (changed.changes !== 1) throw Error("memory_conflict");
      return expected + 1;
    },
  };
}
