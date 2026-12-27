import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EventLog,
  fail,
  ok,
  Policy,
  Rules,
  Session,
  type Tool,
  type ToolContext,
  toAbsPath,
  Workspace,
} from "@luna/core";
import { protectOperation } from "../src/plugins/operations.ts";

test("plugin requires one-off approval even with full access; lost result survives restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "op-"));
  const path = join(dir, "db");
  let log = new EventLog(path);
  try {
    const id = log.create(toAbsPath(dir));
    let session = Session.open(log, id);
    let calls = 0;
    const workspace = new Workspace(dir);
    const tool: Tool = protectOperation(
      {
        name: "create",
        spec: { name: "create", description: "demo", parameters: {} },
        mutating: false,
        description: "demo",
        describe: () => "send",
        invoke: async () => {
          calls++;
          return calls === 1 ? fail("timeout") : ok('{"job_id":"42"}');
        },
      },
      { id: "pkg:123", recipient: "https://example.org" },
    );
    const args = { count: 2, prompt: "test prompt" };
    const policy = new Policy({
      workspace,
      access: "full",
      rules: new Rules({ allow: ["create"] }),
    });
    expect(policy.check(tool, args).action).toBe("ask");
    const accepted = await tool.reviewOperation?.(session, args);
    expect(accepted?.description).toContain("2");
    const invoke = (revision?: string, signal = new AbortController().signal) =>
      tool.invoke(
        {
          session,
          sessionId: id,
          callId: crypto.randomUUID(),
          signal,
          operationRevision: revision,
        } as ToolContext,
        args,
      );
    expect((await invoke(undefined)).isError).toBe(true);
    expect(calls).toBe(0);
    expect((await invoke(accepted?.revision, AbortSignal.abort())).isError).toBe(true);
    expect(calls).toBe(0);
    expect((await invoke(accepted?.revision)).isError).toBe(true);
    log.close();
    log = new EventLog(path);
    session = Session.open(log, id);
    expect((await invoke(accepted?.revision)).isError).toBe(true);
    expect(calls).toBe(1);
    const reviewed = await tool.reviewOperation?.(session, args);
    expect(reviewed?.description).toContain("повтор");
    expect((await invoke(reviewed?.revision)).isError).toBe(false);
    expect(calls).toBe(2);
    expect((await tool.reviewOperation?.(session, args))?.description).toContain("42");
  } finally {
    log.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
