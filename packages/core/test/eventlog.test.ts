import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildContext, EventLog, patchDangling, toAbsPath } from "@luna/core";
import { assistantMessage, toolResultsMessage, userMessage } from "@luna/protocol";

const workdir = toAbsPath(tmpdir());
const call = (id: string) => ({ type: "tool_call" as const, id, name: "ls", args: {}, extra: {} });
const result = (id: string) => ({
  type: "tool_result" as const,
  call_id: id,
  content: [{ type: "text" as const, text: "ok" }],
  is_error: false,
  name: "ls",
});

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

describe("EventLog", () => {
  test("append assigns increasing seq and records keep order", () => {
    const log = new EventLog(":memory:");
    const id = log.create(workdir, { title: "t" });
    expect(log.append(id, "turn_started", { turn_id: "a" })).toBe(1);
    expect(log.append(id, "user", { message: userMessage("hi") })).toBe(2);
    expect(log.records(id).map((r) => r.type)).toEqual(["turn_started", "user"]);
    expect(log.records(id, 1).map((r) => r.seq)).toEqual([2]);
    expect(log.info(id)?.title).toBe("t");
  });

  test("append to an unknown session throws", () => {
    const log = new EventLog(":memory:");
    expect(() => log.append("nope", "cancelled", {})).toThrow(/no session/);
  });

  test("two connections on one file never reuse a seq", () => {
    const dir = mkdtempSync(join(tmpdir(), "log-"));
    dirs.push(dir);
    const a = new EventLog(join(dir, "luna.db"));
    const b = new EventLog(join(dir, "luna.db"));
    const id = a.create(workdir);
    const seqs = [
      a.append(id, "cancelled", {}),
      b.append(id, "cancelled", {}),
      a.append(id, "cancelled", {}),
    ];
    expect(seqs).toEqual([1, 2, 3]);
    a.close();
    b.close();
  });

  test("list returns sessions of a workdir, newest first", async () => {
    const log = new EventLog(":memory:");
    const first = log.create(workdir);
    await Bun.sleep(5);
    const second = log.create(workdir);
    expect(log.list(workdir).map((s) => s.id)).toEqual([second, first]);
  });
});

describe("context", () => {
  test("buildContext keeps only message records, in order", () => {
    const log = new EventLog(":memory:");
    const id = log.create(workdir);
    log.append(id, "turn_started", { turn_id: "a" });
    log.append(id, "user", { message: userMessage("hi") });
    log.append(id, "assistant", { message: assistantMessage([{ type: "text", text: "yo" }]) });
    log.append(id, "turn_done", { turn_id: "a" });
    expect(buildContext(log.records(id)).map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  test("patchDangling inserts cancelled results after unanswered calls", () => {
    const out = patchDangling([
      userMessage("hi"),
      assistantMessage([call("c1")]),
      userMessage("next"),
    ]);
    expect(out.map((m) => m.role)).toEqual(["user", "assistant", "tool", "user"]);
    // текст — как Python `patch_dangling`
    expect(out[2]?.content[0]).toMatchObject({
      call_id: "c1",
      is_error: true,
      content: [{ type: "text", text: "cancelled: the call did not finish" }],
    });
  });

  test("patchDangling completes a partial tool message", () => {
    const out = patchDangling([
      assistantMessage([call("c1"), call("c2")]),
      toolResultsMessage([result("c1")]),
    ]);
    expect(out).toHaveLength(2);
    expect(out[1]?.content.map((b) => (b as { call_id: string }).call_id)).toEqual(["c1", "c2"]);
  });

  test("patchDangling leaves answered calls alone", () => {
    const msgs = [assistantMessage([call("c1")]), toolResultsMessage([result("c1")])];
    expect(patchDangling(msgs)).toEqual(msgs);
  });
});
