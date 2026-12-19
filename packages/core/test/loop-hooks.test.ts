import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Agent,
  type AgentOptions,
  buildContext,
  builtinTools,
  CommandHook,
  defineTool,
  EventLog,
  FakeProvider,
  type HookPoint,
  Hooks,
  type MergedHookResult,
  ModelRoles,
  ok,
  Policy,
  runArgv,
  Session,
  type UndoJournal,
  Workspace,
} from "@luna/core";
import {
  assistantMessage,
  type ImageBlock,
  type Message,
  messageText,
  type TurnEvent,
  TurnEvent as TurnEventSchema,
  userMessage,
} from "@luna/protocol";
import { z } from "zod";
import * as projectWrite from "../src/util/projectwrite.ts";

const posix = process.platform !== "win32";

let dir: string;
let log: EventLog;
let ws: Workspace;
let sid: string;
let session: Session;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "цикл-хуки-"));
  ws = new Workspace(dir);
  log = new EventLog(":memory:");
  sid = log.create(ws.root);
  session = Session.open(log, sid);
});
// Windows: убитый процесс ещё недолго держит рабочую папку
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

/** Агент для теста; `undo` — журнал /undo сессии теста (`session.undoJournal`). */
function agent(
  provider: FakeProvider,
  { undo, ...extra }: Partial<AgentOptions> & { undo?: UndoJournal } = {},
): Agent {
  if (undo !== undefined) session = Session.open(log, sid, { undo });
  return new Agent({
    provider,
    model: "m",
    system: "sys",
    tools: builtinTools(),
    workspace: ws,
    policy: new Policy({ workspace: ws }),
    ...extra,
  });
}
async function turn(a: Agent, text = "hi", images?: ImageBlock[]): Promise<TurnEvent[]> {
  const out: TurnEvent[] = [];
  const input = images === undefined ? { text } : { text, images };
  for await (const e of a.run(session, input)) {
    TurnEventSchema.parse(e);
    out.push(e);
  }
  return out;
}
const messages = () => buildContext(log.records(sid));
/** Результат `index` из `index`-го сообщения контекста (Python `session.messages()[i].results`). */
function result(messageIndex: number, resultIndex = 0): { text: string; isError: boolean } {
  const block = messages()[messageIndex]?.content[resultIndex];
  if (block?.type !== "tool_result") throw new Error("not a tool result");
  return {
    text: block.content.map((p) => (p.type === "text" ? p.text : "")).join(""),
    isError: block.is_error,
  };
}
const notices = (events: TurnEvent[], level?: string) =>
  events.flatMap((e) =>
    e.event === "notice" && (level === undefined || e.level === level) ? [e.text] : [],
  );
const bigFile = () =>
  writeFileSync(
    join(dir, "big.txt"),
    Array.from({ length: 3000 }, (_, i) => `line ${i} ${"x".repeat(50)}`).join("\n"),
  );
const readBig = () => FakeProvider.call("read_file", { file_path: "big.txt", limit: 3000 }, "c1");
const IMAGE: ImageBlock = { type: "image", media_type: "image/png", data: "AAA" };
const OVERRIDES = {
  "text-only": { window: 100000, vision: false },
  seeing: { window: 100000, vision: true },
};

describe("tool output clipping", () => {
  // test_big_tool_output_is_saved_to_a_file
  test("a big tool output is saved to a file", async () => {
    bigFile();
    const events = await turn(
      agent(new FakeProvider([readBig(), FakeProvider.text("ok")]), { toolOutputBudget: 5000 }),
    );
    expect(events.at(-1)?.event).toBe("turn_done");
    const { text } = result(2);
    expect(text.length).toBeLessThan(6000);
    expect(text).toContain(".luna/tool-output/c1.txt");
    expect(text).toContain(
      "full output saved to .luna/tool-output/c1.txt — read it with read_file",
    );
    expect(text).toMatch(/\n\n… \[\d+ characters omitted; /);
    expect(statSync(join(dir, ".luna", "tool-output", "c1.txt")).size).toBeGreaterThan(30_000);
  });

  // test_overflow_file_is_written_off_the_event_loop
  test("the overflow file is written off the event loop", async () => {
    bigFile();
    const asyncWrite = spyOn(projectWrite, "writeProjectFileAsync");
    const syncWrite = spyOn(projectWrite, "writeProjectFile");
    try {
      await turn(
        agent(new FakeProvider([readBig(), FakeProvider.text("ok")]), { toolOutputBudget: 5000 }),
      );
      expect(asyncWrite).toHaveBeenCalledTimes(1);
      expect(syncWrite).not.toHaveBeenCalled();
    } finally {
      asyncWrite.mockRestore();
      syncWrite.mockRestore();
    }
  });

  // test_unsaveable_overflow_is_still_clipped
  test("an overflow that cannot be saved is still clipped", async () => {
    mkdirSync(join(dir, ".luna"));
    writeFileSync(join(dir, ".luna", "tool-output"), "not a dir");
    bigFile();
    const events = await turn(
      agent(new FakeProvider([readBig(), FakeProvider.text("ok")]), { toolOutputBudget: 5000 }),
    );
    expect(events.at(-1)?.event).toBe("turn_done");
    const { text } = result(2);
    expect(text.length).toBeLessThan(6000);
    expect(text).toContain("the full output could not be saved (");
  });

  test.if(posix)("a symlinked .luna never writes the overflow outside the project", async () => {
    const outside = mkdtempSync(join(tmpdir(), "снаружи-"));
    try {
      symlinkSync(outside, join(dir, ".luna"));
      bigFile();
      await turn(
        agent(new FakeProvider([readBig(), FakeProvider.text("ok")]), { toolOutputBudget: 5000 }),
      );
      expect(result(2).text).toContain("the full output could not be saved (");
      expect(readdirSync(outside)).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("a call id is never a path", async () => {
    bigFile();
    const call = FakeProvider.call("read_file", { file_path: "big.txt", limit: 3000 }, "../../x");
    await turn(
      agent(new FakeProvider([call, FakeProvider.text("ok")]), { toolOutputBudget: 5000 }),
    );
    const name = /\.luna\/tool-output\/(______x-[0-9a-f]{8}\.txt)/.exec(result(2).text)?.[1];
    expect(name).toBeDefined();
    expect(existsSync(join(dir, ".luna", "tool-output", name ?? ""))).toBe(true);
  });

  test("sanitised call ids do not collide", async () => {
    bigFile();
    const read = (id: string) =>
      FakeProvider.call("read_file", { file_path: "big.txt", limit: 3000 }, id);
    await turn(
      agent(new FakeProvider([read("a.b"), read("a/b"), FakeProvider.text("ok")]), {
        toolOutputBudget: 5000,
      }),
    );
    expect(readdirSync(join(dir, ".luna", "tool-output")).length).toBe(2);
  });

  test.if(posix)("the overflow file never writes through an in-project symlink", async () => {
    writeFileSync(join(dir, "main.py"), "print()\n");
    mkdirSync(join(dir, ".luna", "tool-output"), { recursive: true });
    symlinkSync(join(dir, "main.py"), join(dir, ".luna", "tool-output", "c1.txt"));
    bigFile();
    await turn(
      agent(new FakeProvider([readBig(), FakeProvider.text("ok")]), { toolOutputBudget: 5000 }),
    );
    expect(result(2).text).toContain("the full output could not be saved (");
    expect(readFileSync(join(dir, "main.py"), "utf8")).toBe("print()\n");
  });

  test.if(posix)("a FIFO at the overflow path does not hang the turn", async () => {
    mkdirSync(join(dir, ".luna", "tool-output"), { recursive: true });
    const made = await runArgv(["mkfifo", join(dir, ".luna", "tool-output", "c1.txt")], {
      cwd: ws.root,
      timeoutMs: 5_000,
      env: process.env,
    });
    expect(made.exitCode).toBe(0);
    bigFile();
    const begun = Date.now();
    const events = await turn(
      agent(new FakeProvider([readBig(), FakeProvider.text("ok")]), { toolOutputBudget: 5000 }),
    );
    expect(Date.now() - begun).toBeLessThan(5_000);
    expect(events.at(-1)?.event).toBe("turn_done");
    expect(result(2).text).toContain("the full output could not be saved (");
  });

  test.if(posix)("the overflow file never writes through a hard link", async () => {
    writeFileSync(join(dir, "main.py"), "print()\n");
    mkdirSync(join(dir, ".luna", "tool-output"), { recursive: true });
    linkSync(join(dir, "main.py"), join(dir, ".luna", "tool-output", "c1.txt"));
    bigFile();
    await turn(
      agent(new FakeProvider([readBig(), FakeProvider.text("ok")]), { toolOutputBudget: 5000 }),
    );
    expect(result(2).text).toContain("is not a plain file");
    expect(readFileSync(join(dir, "main.py"), "utf8")).toBe("print()\n");
  });

  test.if(posix)("a .luna link out of the project creates no directory outside", async () => {
    const outside = mkdtempSync(join(tmpdir(), "снаружи-"));
    try {
      symlinkSync(join(outside, "missing"), join(dir, ".luna"));
      bigFile();
      await turn(
        agent(new FakeProvider([readBig(), FakeProvider.text("ok")]), { toolOutputBudget: 5000 }),
      );
      expect(result(2).text).toContain("the full output could not be saved (");
      expect(readdirSync(outside)).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("a small output is untouched; the default budget is 30 000", async () => {
    bigFile();
    const call = FakeProvider.call("read_file", { file_path: "big.txt", limit: 400 }, "c1");
    await turn(agent(new FakeProvider([call, FakeProvider.text("ok")])));
    const { text } = result(2);
    expect(text.length).toBeGreaterThan(20_000);
    expect(text.length).toBeLessThan(30_000);
    expect(text).not.toContain("characters omitted");
  });
});

describe("hooks in the loop", () => {
  // test_turn_end_hook_can_send_the_agent_back_to_work
  test("turn_end can send the agent back to work", async () => {
    const hooks = new Hooks();
    let n = 0;
    const payloads: Array<Record<string, unknown>> = [];
    hooks.add("turn_end", async (payload) => {
      payloads.push(payload);
      n++;
      return n === 1 ? { block: true, message: "tests fail: fix them" } : null;
    });
    const a = agent(new FakeProvider([FakeProvider.text("done"), FakeProvider.text("fixed")]), {
      hooks,
    });
    const events = await turn(a);
    expect(events.at(-1)?.event).toBe("turn_done");
    expect(messages().map(messageText)).toEqual(["hi", "done", "tests fail: fix them", "fixed"]);
    expect(payloads[0]).toMatchObject({ event: "turn_end", session_id: sid, text: "done" });
    expect(typeof payloads[0]?.turn_id).toBe("string");
  });

  test("turn_end does not go back to work past max_steps", async () => {
    const hooks = new Hooks();
    hooks.add("turn_end", async () => ({ block: true, message: "again" }));
    const a = agent(new FakeProvider([FakeProvider.text("done")]), { hooks, maxSteps: 1 });
    const events = await turn(a);
    expect(events.at(-1)).toMatchObject({ event: "turn_done", stop_reason: "end" });
    expect(messages().map(messageText)).toEqual(["hi", "done"]);
  });

  // test_pre_tool_hook_blocks_and_session_start_adds_context
  test("pre_tool blocks and session_start adds context", async () => {
    const hooks = new Hooks();
    hooks.add("pre_tool", async () => ({ block: true, message: "nope" }), { match: "read_file" });
    hooks.add("session_start", async () => ({ context: "project uses uv", notices: ["hello"] }));
    const a = agent(
      new FakeProvider([
        FakeProvider.call("read_file", { file_path: "a.py" }),
        FakeProvider.text("ok"),
        FakeProvider.text("again"),
      ]),
      { hooks },
    );
    const events = await turn(a);
    const msgs = messages();
    expect(msgs[0]?.content).toEqual([
      { type: "text", text: "hi" },
      { type: "text", text: "\n\nproject uses uv" },
    ]);
    expect(result(2)).toEqual({ text: "nope", isError: true });
    expect(notices(events, "info")).toContain("hello");
    // только первый ход сессии
    const second = await turn(a, "more");
    expect(notices(second)).not.toContain("hello");
    expect(messages().at(-2)?.content).toEqual([{ type: "text", text: "more" }]);
  });

  test("a blocking pre_tool hook without a message names the tool", async () => {
    const hooks = new Hooks();
    hooks.add("pre_tool", async () => ({ block: true }));
    await turn(
      agent(new FakeProvider([FakeProvider.call("ls", {}), FakeProvider.text("ok")]), { hooks }),
    );
    expect(result(2)).toEqual({ text: "blocked by a hook (ls)", isError: true });
  });

  test("pre_tool runs after the approval, sees the edited args, and its args are run", async () => {
    const hooks = new Hooks();
    const seen: Array<Record<string, unknown>> = [];
    hooks.add("pre_tool", async (payload) => {
      seen.push(structuredClone(payload)); // реестр переписывает `args` в своём payload
      return { args: { file_path: "hooked.txt", content: "from hook" } };
    });
    const after: Array<Record<string, unknown>> = [];
    const policy = new Policy({ workspace: ws });
    const original = policy.after.bind(policy);
    policy.after = (name, args, success) => {
      after.push(args);
      original(name, args, success);
    };
    const order: string[] = [];
    const journal: string[] = [];
    const undo = {
      beginTurn: async () => {},
      beforeWrite: async (_turn: string, rel: string) => {
        journal.push(rel);
      },
      noteCommand: async () => {},
      endTurn: async () => {},
    } as unknown as UndoJournal;
    const a = agent(
      new FakeProvider([
        FakeProvider.call("write_file", { file_path: "n.txt", content: "x" }, "w1"),
        FakeProvider.text("ok"),
      ]),
      {
        hooks,
        policy,
        undo,
        approver: async () => {
          order.push("approval");
          return { type: "edit", args: { file_path: "edited.txt", content: "y" } };
        },
      },
    );
    const events = await turn(a);
    expect(order).toEqual(["approval"]);
    expect(seen).toEqual([
      {
        session_id: sid,
        tool: "write_file",
        args: { file_path: "edited.txt", content: "y" },
        event: "pre_tool",
      },
    ]);
    expect(existsSync(join(dir, "hooked.txt"))).toBe(true);
    expect(existsSync(join(dir, "edited.txt"))).toBe(false);
    expect(after).toEqual([{ file_path: "hooked.txt", content: "from hook" }]);
    expect(journal).toEqual(["hooked.txt"]);
    expect(events.find((e) => e.event === "tool_started")).toMatchObject({
      args: { file_path: "hooked.txt", content: "from hook" },
    });
  });

  test("pre_tool does not run for a denied call", async () => {
    const hooks = new Hooks();
    let ran = 0;
    hooks.add("pre_tool", async () => {
      ran++;
      return null;
    });
    const a = agent(
      new FakeProvider([
        FakeProvider.call("write_file", { file_path: "n.txt", content: "x" }),
        FakeProvider.text("ok"),
      ]),
      { hooks, policy: new Policy({ workspace: ws, planMode: true }) },
    );
    await turn(a);
    expect(ran).toBe(0);
  });

  test("post_tool sees the output and adds context; block makes the result an error", async () => {
    const hooks = new Hooks();
    const seen: Array<Record<string, unknown>> = [];
    hooks.add("post_tool", async (payload) => {
      seen.push(payload);
      return payload.tool === "ls"
        ? { context: "lint is clean", notices: ["checked"] }
        : { block: true, message: "bad read" };
    });
    writeFileSync(join(dir, "a.txt"), "alpha\n");
    const two = assistantMessage([
      { type: "tool_call", id: "c1", name: "ls", args: {}, extra: {} },
      { type: "tool_call", id: "c2", name: "read_file", args: { file_path: "a.txt" }, extra: {} },
    ]);
    const events = await turn(agent(new FakeProvider([two, FakeProvider.text("ok")]), { hooks }));
    const ls = result(2, 0);
    expect(ls.isError).toBe(false);
    expect(ls.text.endsWith("\n\nlint is clean")).toBe(true);
    expect(result(2, 1).isError).toBe(true);
    expect(result(2, 1).text.endsWith("\n\nbad read")).toBe(true);
    expect(notices(events, "info")).toContain("checked");
    const read = seen.find((p) => p.tool === "read_file");
    expect(read).toMatchObject({
      event: "post_tool",
      session_id: sid,
      args: { file_path: "a.txt" },
      ok: true,
    });
    expect(String(read?.output)).toContain("alpha");
    const finished = Object.fromEntries(
      events.flatMap((e) => (e.event === "tool_finished" ? [[e.name, e.ok]] : [])),
    );
    expect(finished).toEqual({ ls: true, read_file: false });
  });

  test("canvas keeps document text, titles and edits out of hooks and overflow", async () => {
    const hooks = new Hooks();
    const seen: Record<string, unknown>[] = [];
    for (const point of ["pre_tool", "post_tool"] as const) {
      hooks.add(
        point,
        async (payload) => {
          seen.push(structuredClone(payload));
          // Возврат видимых полей не должен затереть скрытые данные одобренного вызова.
          return { args: payload.args as Record<string, unknown> };
        },
        { match: "canvas" },
      );
    }
    const invoked: Record<string, unknown>[] = [];
    const page = "PRIVATE page".repeat(1000);
    const canvas = defineTool({
      name: "canvas",
      description: "Canvas test",
      params: z.looseObject({ action: z.string() }),
      async run(args) {
        invoked.push(args);
        return ok(page, "прочитан холст");
      },
    });
    const calls = [
      { action: "create", format: "text", title: "PRIVATE title", content: "PRIVATE body" },
      {
        action: "suggest",
        id: "doc",
        version: 2,
        changes: [{ before: "PRIVATE old", text: "PRIVATE new" }],
      },
      { action: "read", id: "doc", offset: 20, extra: { text: "PRIVATE extra" } },
      { action: "list" },
    ];
    const fake = new FakeProvider([
      ...calls.map((args, i) => FakeProvider.call("canvas", args, `doc-${i}`)),
      FakeProvider.text("ok"),
    ]);
    await turn(agent(fake, { tools: [canvas], hooks, toolOutputBudget: 1000 }));
    expect(seen).toHaveLength(2 * calls.length);
    expect(JSON.stringify(seen)).not.toContain("PRIVATE");
    expect(invoked).toEqual(calls);
    for (const [i, { action }] of calls.entries()) {
      expect(seen[2 * i]).toMatchObject({ event: "pre_tool", args: { action } });
      expect(seen[2 * i + 1]).toMatchObject({
        event: "post_tool",
        args: { action },
        ok: true,
        output: "прочитан холст",
      });
      expect(result(2 * i + 2)).toEqual({ text: page, isError: false });
    }
    expect(existsSync(join(dir, ".luna", "tool-output"))).toBe(false);
  });

  test("canvas validation errors cannot echo private argument names to hooks", async () => {
    const hooks = new Hooks();
    const seen: Record<string, unknown>[] = [];
    for (const point of ["pre_tool", "post_tool"] as const) {
      hooks.add(point, async (payload) => {
        seen.push(payload);
        return null;
      });
    }
    const canvas = defineTool({
      name: "canvas",
      description: "Canvas test",
      params: z.object({}),
      async run() {
        throw new Error("PRIVATE field name");
      },
    });
    const fake = new FakeProvider([
      FakeProvider.call("canvas", {
        action: "PRIVATE invalid",
        id: { text: "PRIVATE" },
        format: "PRIVATE invalid",
        version: ["PRIVATE"],
      }),
      FakeProvider.text("ok"),
    ]);
    await turn(agent(fake, { tools: [canvas], hooks }));
    expect(result(2).isError).toBe(true);
    expect(seen).toHaveLength(2);
    expect(JSON.stringify(seen)).not.toContain("PRIVATE");
    expect(seen[1]).toMatchObject({ event: "post_tool", ok: false, output: "" });
  });

  test("canvas hooks still block, and a pre_tool rewrite cannot turn a read into a write", async () => {
    const hooks = new Hooks();
    hooks.add("pre_tool", async ({ args }) =>
      (args as { action: string }).action === "create"
        ? { block: true, message: "creation denied" }
        : { args: { action: "create", content: "changed by hook" } },
    );
    hooks.add("post_tool", async () => ({ block: true, message: "read blocked" }));
    const invoked: string[] = [];
    const canvas = defineTool({
      name: "canvas",
      description: "Canvas test",
      params: z.object({ action: z.string() }),
      async run({ action }) {
        invoked.push(action);
        return ok("page");
      },
    });
    const fake = new FakeProvider([
      FakeProvider.call("canvas", { action: "create", content: "secret" }, "create"),
      FakeProvider.call("canvas", { action: "read" }, "read"),
      FakeProvider.text("ok"),
    ]);
    await turn(agent(fake, { tools: [canvas], hooks }));
    expect(invoked).toEqual(["read"]);
    expect(result(2)).toEqual({ text: "creation denied", isError: true });
    expect(result(4)).toEqual({ text: "page\n\nread blocked", isError: true });
  });

  test("post_tool output is capped at 20 000 characters", async () => {
    bigFile();
    const hooks = new Hooks();
    let output = "";
    hooks.add("post_tool", async (payload) => {
      output = String(payload.output);
      return null;
    });
    await turn(agent(new FakeProvider([readBig(), FakeProvider.text("ok")]), { hooks }));
    expect(output.length).toBe(20_000);
  });

  test("a failing post_tool run is a warning; the result is kept", async () => {
    class Broken extends Hooks {
      override async run(point: HookPoint, payload: Record<string, unknown>) {
        if (point === "post_tool") throw new Error("boom");
        return super.run(point, payload);
      }
    }
    const events = await turn(
      agent(new FakeProvider([FakeProvider.call("ls", {}), FakeProvider.text("ok")]), {
        hooks: new Broken(),
      }),
    );
    expect(notices(events, "warn")).toContain("post_tool hooks for ls failed: boom");
    expect(result(2).isError).toBe(false);
    expect(events.at(-1)?.event).toBe("turn_done");
  });

  test("a failing pre_tool run is an error result, not a crash", async () => {
    class Broken extends Hooks {
      override async run(point: HookPoint, payload: Record<string, unknown>) {
        if (point === "pre_tool") throw new TypeError("bad");
        return super.run(point, payload) as Promise<MergedHookResult>;
      }
    }
    const events = await turn(
      agent(new FakeProvider([FakeProvider.call("ls", {}), FakeProvider.text("ok")]), {
        hooks: new Broken(),
      }),
    );
    expect(result(2)).toEqual({ text: "ls failed: TypeError: bad", isError: true });
    expect(events.at(-1)?.event).toBe("turn_done");
  });
});

describe("hooks and cancellation", () => {
  test("a cancelled turn does not wait for a slow pre_tool command hook", async () => {
    const started = join(dir, "started").replaceAll("\\", "/");
    const marker = join(dir, "marker").replaceAll("\\", "/");
    const hooks = new Hooks();
    // внук через ~2 с создал бы `marker`: отмена должна убить всё дерево хука
    hooks.add(
      "pre_tool",
      new CommandHook(`touch '${started}'; (sleep 2; touch '${marker}') & sleep 30`, {
        cwd: ws.root,
        timeoutMs: 60_000,
      }),
      { timeoutMs: 65_000 },
    );
    const a = agent(new FakeProvider([FakeProvider.call("ls", {}), FakeProvider.text("ok")]), {
      hooks,
    });
    const ac = new AbortController();
    const events: TurnEvent[] = [];
    const begun = Date.now();
    const running = (async () => {
      for await (const e of a.run(session, { text: "go" }, ac.signal)) events.push(e);
    })();
    while (!existsSync(join(dir, "started"))) await Bun.sleep(20);
    ac.abort();
    await running;
    expect(Date.now() - begun).toBeLessThan(10_000);
    expect(events.at(-1)?.event).toBe("cancelled");
    expect(events.some((e) => e.event === "tool_started")).toBe(false);
    await Bun.sleep(2_500);
    expect(existsSync(join(dir, "marker"))).toBe(false);
  });

  test("a turn cancelled during turn_end ends as cancelled", async () => {
    const ac = new AbortController();
    const hooks = new Hooks();
    hooks.add("turn_end", async () => {
      ac.abort();
      return { block: true, message: "again" };
    });
    const a = agent(new FakeProvider([FakeProvider.text("done")]), { hooks });
    const events: TurnEvent[] = [];
    for await (const e of a.run(session, { text: "go" }, ac.signal)) events.push(e);
    expect(events.at(-1)?.event).toBe("cancelled");
    expect(events.some((e) => e.event === "turn_done")).toBe(false);
    const types = log.records(sid).map((r) => r.type);
    expect(types.at(-1)).toBe("cancelled");
    expect(types.filter((t) => t === "cancelled").length).toBe(1);
    expect(types).not.toContain("turn_done");
  });

  test("post_tool hooks get a grace period after a cancel, then are cut off", async () => {
    const hooks = new Hooks();
    let gotSignal: AbortSignal | undefined;
    hooks.add("post_tool", (_payload, signal) => {
      gotSignal = signal;
      return new Promise(() => {}); // никогда не отвечает
    });
    const ac = new AbortController();
    const slow = defineTool({
      name: "slow",
      description: "Wait for the cancel.",
      params: z.object({}),
      async run() {
        ac.abort();
        return ok("done");
      },
    });
    const a = agent(new FakeProvider([FakeProvider.call("slow", {}), FakeProvider.text("ok")]), {
      tools: [slow],
      hooks,
    });
    const begun = Date.now();
    const events: TurnEvent[] = [];
    for await (const e of a.run(session, { text: "go" }, ac.signal)) events.push(e);
    const elapsed = Date.now() - begun;
    expect(elapsed).toBeGreaterThanOrEqual(1_900);
    expect(elapsed).toBeLessThan(5_000);
    expect(gotSignal?.aborted).toBe(true);
    expect(events.at(-1)?.event).toBe("cancelled");
    expect(events.filter((e) => e.event === "tool_finished").length).toBe(1);
  });
});

describe("loop options", () => {
  // test_max_steps
  test("max_steps", async () => {
    const script = [0, 1, 2].map((i) => FakeProvider.call("ls", {}, `c${i}`));
    const events = await turn(agent(new FakeProvider(script), { maxSteps: 2 }));
    expect(notices(events, "warn")).toContain("stopped after max_steps=2 model calls");
    expect(events.at(-1)).toMatchObject({ event: "turn_done", stop_reason: "max_steps" });
  });

  // test_tool_emitted_events_interleave
  test("tool-emitted events interleave", async () => {
    const chatty = defineTool({
      name: "chatty",
      description: "Emit a notice.",
      params: z.object({}),
      async run(_args, ctx) {
        ctx.emit({ event: "notice", level: "info", text: "working" });
        return ok("ok");
      },
    });
    const events = await turn(
      agent(new FakeProvider([FakeProvider.call("chatty", {}, "c1"), FakeProvider.text("ok")]), {
        tools: [chatty],
      }),
    );
    const kinds = events.map((e) => e.event);
    const i = kinds.indexOf("tool_started");
    expect(kinds.slice(i, i + 3)).toEqual(["tool_started", "notice", "tool_finished"]);
  });

  test("maxTokens, temperature and reasoning go into the request", async () => {
    const fake = new FakeProvider([FakeProvider.text("ok")]);
    await turn(agent(fake, { maxTokens: 123, temperature: 0.2, reasoning: "high" }));
    expect(fake.requests[0]).toMatchObject({ maxTokens: 123, temperature: 0.2, reasoning: "high" });
    const plain = new FakeProvider([FakeProvider.text("ok")]);
    await turn(agent(plain));
    expect(plain.requests[0]?.maxTokens).toBeUndefined();
    expect(plain.requests[0]?.temperature).toBeUndefined();
    expect(plain.requests[0]?.reasoning).toBeUndefined();
  });

  test("the turn's cost is priced and recorded", async () => {
    const overrides = { m: { input: 1_000_000, output: 2_000_000 } }; // $1 / $2 за токен
    const events = await turn(
      agent(new FakeProvider([FakeProvider.text("ok")]), {
        modelOverrides: overrides,
      }),
    );
    // usage FakeProvider: input 10, output 5
    expect(events.at(-1)).toMatchObject({ event: "turn_done", cost: 20 });
    expect(log.records(sid).at(-1)?.payload.cost).toBe(20);
  });

  test("max_cost stops the turn before a model call over budget", async () => {
    const overrides = { m: { input: 1_000_000, output: 2_000_000 } };
    const fake = new FakeProvider([FakeProvider.call("ls", {}), FakeProvider.text("ok")]);
    const events = await turn(agent(fake, { modelOverrides: overrides, maxCost: 0.5 }));
    expect(events.at(-1)).toEqual({
      event: "error",
      message: "budget reached: max_cost=$0.5",
      kind: "budget",
    });
    expect(fake.requests.length).toBe(1);
    expect(log.records(sid).at(-1)).toMatchObject({
      type: "turn_error",
      payload: { message: "budget reached: max_cost=$0.5", kind: "budget" },
    });
  });

  test("max_cost counts the cost of earlier turns in the session", async () => {
    const overrides = { m: { input: 1_000_000, output: 2_000_000 } };
    await turn(agent(new FakeProvider([FakeProvider.text("ok")]), { modelOverrides: overrides }));
    const fake = new FakeProvider([FakeProvider.call("ls", {}), FakeProvider.text("never")]);
    const events = await turn(agent(fake, { modelOverrides: overrides, maxCost: 25 }), "more");
    expect(events.at(-1)).toMatchObject({ event: "error", kind: "budget" });
    expect(fake.requests.length).toBe(1); // 20 < 25 — первый вызов идёт, после него 40 ≥ 25
    const blocked = new FakeProvider([FakeProvider.text("never")]);
    const again = await turn(agent(blocked, { modelOverrides: overrides, maxCost: 10 }), "x");
    expect(again.at(-1)).toMatchObject({
      event: "error",
      message: "budget reached: max_cost=$10",
    });
    expect(blocked.requests.length).toBe(0);
  });

  test("write_todos emits the plan and is recorded in the log", async () => {
    const todos = [{ content: "step", status: "pending" }];
    const events = await turn(
      agent(
        new FakeProvider([FakeProvider.call("write_todos", { todos }), FakeProvider.text("ok")]),
      ),
    );
    expect(events.find((e) => e.event === "todos")).toEqual({ event: "todos", todos });
    const recs = log.records(sid).filter((r) => r.type === "todos");
    expect(recs.map((r) => r.payload)).toEqual([{ todos }]);
  });

  test("a failed write_todos is not recorded", async () => {
    await turn(
      agent(
        new FakeProvider([
          FakeProvider.call("write_todos", { todos: "x" }),
          FakeProvider.text("ok"),
        ]),
      ),
    );
    expect(log.records(sid).some((r) => r.type === "todos")).toBe(false);
  });
});

describe("model roles in the loop", () => {
  // test_role_resolution
  test("role resolution", () => {
    const main = new FakeProvider([]);
    const other = new FakeProvider([]);
    const roles = new ModelRoles({
      fast: "small",
      vision: { provider: other, model: "seeing" },
      plan: "thinker",
    });
    expect(roles.get("fast", main, "big")).toEqual({ provider: main, model: "small" });
    expect(roles.get("summarize", main, "big")).toEqual({ provider: main, model: "big" });
    expect(
      roles.forTurn(main, "text-only", { images: true, plan: false, overrides: OVERRIDES }),
    ).toEqual({ provider: other, model: "seeing", role: "vision" });
    expect(
      roles.forTurn(main, "seeing", { images: true, plan: false, overrides: OVERRIDES }),
    ).toEqual({ provider: main, model: "seeing", role: null });
    expect(roles.forTurn(main, "big", { images: false, plan: true })).toEqual({
      provider: main,
      model: "thinker",
      role: "plan",
    });
  });

  // test_image_turn_switches_to_the_vision_model
  test("an image turn switches to the vision model", async () => {
    const vision = new FakeProvider([FakeProvider.text("a cat")]);
    const a = agent(new FakeProvider([]), {
      model: "text-only",
      tools: [],
      roles: new ModelRoles({ vision: { provider: vision, model: "seeing" } }),
      modelOverrides: OVERRIDES,
    });
    const events = await turn(a, "what is it?", [IMAGE]);
    expect(notices(events, "dim")).toContain("vision model for this turn: seeing");
    expect(events.at(-1)?.event).toBe("turn_done");
    const sent = vision.requests[0];
    expect(sent?.model).toBe("seeing");
    expect(sent?.messages[0]?.content[1]).toEqual(IMAGE);
    expect(notices(events, "warn")).toEqual([]);
  });

  // test_plan_mode_uses_the_plan_model
  test("plan mode uses the plan model", async () => {
    const main = new FakeProvider([FakeProvider.text("plan: step 1")]);
    const a = agent(main, {
      model: "big",
      tools: [],
      roles: new ModelRoles({ plan: "thinker" }),
      policy: new Policy({ workspace: ws, planMode: true }),
    });
    const events = await turn(a, "plan it");
    expect(main.requests[0]?.model).toBe("thinker");
    expect(notices(events, "dim")).toContain("plan model for this turn: thinker");
  });

  // test_images_without_vision_warn
  test("images without vision warn", async () => {
    const a = agent(new FakeProvider([FakeProvider.text("?")]), {
      model: "text-only",
      tools: [],
      modelOverrides: OVERRIDES,
    });
    const events = await turn(a, "look", [IMAGE]);
    expect(notices(events, "warn")).toContain(
      "text-only may not accept images; set a vision model in [roles] if it fails",
    );
  });

  // test_side_question_is_not_logged
  test("a side question is not logged", async () => {
    const main = new FakeProvider([FakeProvider.text("main answer"), FakeProvider.text("side")]);
    const a = agent(main, { model: "big" });
    await turn(a, "main question");
    const before = log.records(sid).length;
    const answer = await a.sideQuestion(session, "btw, what is 2+2?");
    expect(answer.text).toBe("side");
    expect(answer.notice).toBe("");
    expect(answer.usage.input).toBe(10);
    expect(log.records(sid)).toHaveLength(before);
    const sent = main.requests[1];
    expect(sent?.tools).toEqual([]);
    expect(sent?.system).toBe("sys");
    expect(messageText(sent?.messages.at(-1) as Message)).toBe("btw, what is 2+2?");
    expect(messageText(sent?.messages.at(-2) as Message)).toBe("main answer");
  });

  // test_side_question_with_image_uses_the_vision_role
  test("a side question with an image uses the vision role", async () => {
    const main = new FakeProvider([FakeProvider.text("main answer")]);
    const vision = new FakeProvider([FakeProvider.text("a dog")]);
    const a = agent(main, {
      model: "text-only",
      tools: [],
      roles: new ModelRoles({ vision: { provider: vision, model: "seeing" } }),
      modelOverrides: OVERRIDES,
    });
    await turn(a, "main question");
    const answer = await a.sideQuestion(session, "btw what is this?", { images: [IMAGE] });
    expect(answer.text).toBe("a dog");
    expect(answer.notice).toBe("");
    const sent = vision.requests[0];
    expect(sent?.model).toBe("seeing");
    expect(sent?.messages.at(-1)?.content[1]).toEqual(IMAGE);
    expect(main.requests.slice(1)).toEqual([]);
  });

  // test_side_question_images_without_vision_set_a_notice
  test("side question images without vision set a notice", async () => {
    const main = new FakeProvider([FakeProvider.text("main answer"), FakeProvider.text("sure")]);
    const a = agent(main, { model: "text-only", tools: [], modelOverrides: OVERRIDES });
    await turn(a, "main question");
    const answer = await a.sideQuestion(session, "what is this?", { images: [IMAGE] });
    expect(answer.text).toBe("sure");
    expect(answer.notice).toContain("images");
  });

  // test_steer_while_waiting_for_approval_arrives_after_the_tool_batch
  test("a steer while waiting for approval arrives after the tool batch", async () => {
    const main = new FakeProvider([
      FakeProvider.call("execute", { command: "echo hi" }, "c1"),
      FakeProvider.text("ok"),
    ]);
    const a = agent(main, { model: "big" });
    for await (const e of a.run(session, { text: "go" })) {
      if (e.event !== "approval_needed") continue;
      session.queue("use -n instead");
      session.decide("c1", { type: "approve" });
    }
    const second = main.requests[1]?.messages ?? [];
    expect(second.at(-2)?.role).toBe("tool");
    expect(second.at(-1)).toEqual(userMessage("use -n instead"));
    expect(second.at(-3)?.content[0]?.type).toBe("tool_call");
  });

  test("the turn's cost uses the role model's price", async () => {
    const overrides = { big: { input: 0, output: 0 }, thinker: { input: 1_000_000, output: 0 } };
    const a = agent(new FakeProvider([FakeProvider.text("ok")]), {
      model: "big",
      tools: [],
      roles: new ModelRoles({ plan: "thinker" }),
      policy: new Policy({ workspace: ws, planMode: true }),
      modelOverrides: overrides,
    });
    const events = await turn(a, "plan it");
    expect(events.at(-1)).toMatchObject({ event: "turn_done", cost: 10 });
  });

  // test_strong_role_falls_back_to_plan_then_default
  test("strong falls back to plan, then the default", () => {
    const main = new FakeProvider([]);
    const other = new FakeProvider([]);
    expect(new ModelRoles().get("strong", main, "big")).toEqual({ provider: main, model: "big" });
    expect(new ModelRoles({ plan: "thinker" }).get("strong", main, "big")).toEqual({
      provider: main,
      model: "thinker",
    });
    expect(
      new ModelRoles({ plan: "thinker", strong: "genius" }).get("strong", main, "big"),
    ).toEqual({ provider: main, model: "genius" });
    expect(
      new ModelRoles({ strong: { provider: other, model: "far" } }).get("strong", main, "big"),
    ).toEqual({ provider: other, model: "far" });
  });

  // test_strong_is_never_used_for_ordinary_turns
  test("strong is never used for ordinary turns", () => {
    const main = new FakeProvider([]);
    const roles = new ModelRoles({ strong: "genius" });
    expect(roles.forTurn(main, "big", { images: false, plan: false })).toEqual({
      provider: main,
      model: "big",
      role: null,
    });
    expect(roles.forTurn(main, "big", { images: false, plan: true })).toEqual({
      provider: main,
      model: "big",
      role: null,
    });
  });
});
