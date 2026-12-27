/**
 * `SubagentRunner` (задача 5 фазы 6b): порт `test_subagents.py` Python-версии (кроме
 * перенесённых в задачи 2 и 4) и новые сценарии — подтверждения через родителя, `rejectAll`,
 * rate gate, `maxParallel`, пишущий ребёнок через `task`, отмена посреди пишущего ребёнка.
 */
import { describe, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  Agent,
  AssemblyLog,
  builtinTools,
  DEFAULT_DYNAMIC,
  defineTool,
  FakeProvider,
  gated,
  loadCommandHooks,
  ModelRoles,
  makeSpec,
  ok,
  Policy,
  RateGate,
  rejectAll,
  remember,
  renderResult,
  Session,
  SubagentRepo,
  SubagentRunner,
  type SubagentSpec,
  subagentStateDir,
  type Tool,
  WorktreeCommitError,
  writeFile,
} from "@luna/core";
import {
  type ApprovalRequest,
  assistantMessage,
  type Message,
  messageText,
  type TurnEvent,
} from "@luna/protocol";
import { z } from "zod";
import {
  drain,
  HAS_GIT,
  makeParent,
  mustGit,
  Routing,
  results,
  sleep,
  useFixture,
  worktreeDirs,
} from "./support/subagents.ts";

const fx = useFixture();
const gitTest = test.skipIf(!HAS_GIT);

const newSession = () => Session.create(fx.log, fx.root);
const twoCalls = (a: Record<string, unknown>, b: Record<string, unknown>): Message =>
  assistantMessage([
    { type: "tool_call", id: "t1", name: "task", args: a, extra: {} },
    { type: "tool_call", id: "t2", name: "task", args: b, extra: {} },
  ]);

/** Инструмент, который ждёт `gate`. */
function waitTool(gate: Promise<void>, name = "wait"): Tool {
  return defineTool({
    name,
    description: "Block until released.",
    params: z.object({}),
    run: async () => {
      await gate;
      return ok("released");
    },
  });
}

/** MCP-подобный мутирующий инструмент (Python `mcp__db__write`). */
function mcpWrite(opts: { requiresApproval?: boolean } = {}): Tool {
  const base = defineTool({
    name: "mcp__db__write",
    description: "Write to the db.",
    params: z.object({ sql: z.string() }),
    mutating: true,
    describe: (a) => `db write ${a.sql}`,
    run: async () => ok("ok"),
  });
  return opts.requiresApproval ? { ...base, requiresApproval: true, spec: base.spec } : base;
}

const notices = (events: TurnEvent[]) =>
  events.filter((e): e is Extract<TurnEvent, { event: "notice" }> => e.event === "notice");

describe("delegation", () => {
  gitTest("a child's approval is answered through the parent", async () => {
    const child = new Routing({
      run: [
        FakeProvider.call("execute", { command: "echo child" }, "k1"),
        FakeProvider.text("ran it"),
      ],
    });
    const specs = { x: makeSpec("x", "runner", "p", { tools: ["execute"], unsafe: true }) };
    const { agent } = makeParent(
      fx,
      [
        FakeProvider.call("task", { description: "run", subagent_type: "x" }, "t1"),
        FakeProvider.text("ok"),
      ],
      child,
      { specs, yolo: false },
    );
    const session = newSession();
    const asked: ApprovalRequest[] = [];
    for await (const ev of agent.run(session, { text: "go" })) {
      if (ev.event === "approval_needed") {
        for (const r of ev.value.action_requests) {
          asked.push(r);
          session.decide(r.call_id, { type: "approve" });
        }
      }
    }
    const [kid] = fx.log.children(session.id);
    expect(asked.map((r) => r.call_id)).toEqual([`${kid?.id}:k1`]);
    expect(asked[0]?.description.startsWith("x › ")).toBe(true);
    expect(results(session)[0]?.text).toContain("ran it");
    // ребёнок с execute — в worktree: в проекте ничего нового
    expect(readdirSync(fx.root).filter((f) => !f.startsWith("."))).toEqual(["README.md"]);
  });

  test("delegation returns the child answer", async () => {
    const child = new Routing({ bugs: [FakeProvider.text("found 3 bugs")] });
    const { agent, provider } = makeParent(
      fx,
      [
        FakeProvider.call(
          "task",
          { description: "look for bugs", subagent_type: "researcher" },
          "t1",
        ),
        FakeProvider.text("ok"),
      ],
      child,
    );
    const session = newSession();
    const events = await drain(agent.run(session, { text: "go" }));
    expect(events.at(-1)?.event).toBe("turn_done");
    const sent = (provider as FakeProvider).requests[1]?.messages.at(-1) as Message;
    expect(JSON.stringify(sent)).toContain("found 3 bugs");
    const kids = fx.log.children(session.id);
    expect(kids).toHaveLength(1);
    expect(kids[0]?.meta.kind).toBe("subagent");
    expect(kids[0]?.meta.agent).toBe("researcher");
    expect(kids[0]?.meta.isolation).toBe("none");
  });

  test("parallel children run concurrently", async () => {
    let count = 0;
    const both = Promise.withResolvers<void>();
    const rendezvous = defineTool({
      name: "rendezvous",
      description: "Wait for the sibling.",
      params: z.object({}),
      run: async () => {
        count++;
        if (count === 2) both.resolve();
        await Promise.race([
          both.promise,
          sleep(3000).then(() => Promise.reject(new Error("timeout"))),
        ]);
        return ok("met");
      },
    });
    const specs = { r: makeSpec("r", "rendezvous", "p", { tools: ["rendezvous"] }) };
    const child = new Routing({
      A: [FakeProvider.call("rendezvous", {}), FakeProvider.text("A done")],
      B: [FakeProvider.call("rendezvous", {}), FakeProvider.text("B done")],
    });
    const { agent } = makeParent(
      fx,
      [
        twoCalls(
          { description: "A", subagent_type: "r" },
          { description: "B", subagent_type: "r" },
        ),
        FakeProvider.text("ok"),
      ],
      child,
      { tools: [rendezvous], specs },
    );
    const session = newSession();
    await drain(agent.run(session, { text: "go" }));
    const [a, b] = results(session);
    expect(a?.text).toContain("A done");
    expect(b?.text).toContain("B done");
  });

  test("ten task calls with maxParallel 2 run at most two at a time", async () => {
    let active = 0;
    let peak = 0;
    const slow = defineTool({
      name: "slow",
      description: "Take a while.",
      params: z.object({}),
      run: async () => {
        active++;
        peak = Math.max(peak, active);
        await sleep(30);
        active--;
        return ok("done");
      },
    });
    const specs = { s: makeSpec("s", "slow", "p", { tools: ["slow"] }) };
    const routes: Record<string, Message[]> = {};
    const calls = [];
    for (let i = 0; i < 10; i++) {
      routes[`job-${i}-`] = [FakeProvider.call("slow", {}), FakeProvider.text(`job ${i} ok`)];
      calls.push({
        type: "tool_call" as const,
        id: `t${i}`,
        name: "task",
        args: { description: `job-${i}-`, subagent_type: "s" },
        extra: {},
      });
    }
    const { agent } = makeParent(
      fx,
      [assistantMessage(calls), FakeProvider.text("ok")],
      new Routing(routes),
      {
        tools: [slow],
        specs,
        maxParallel: 2,
      },
    );
    const session = newSession();
    await drain(agent.run(session, { text: "go" }));
    const out = results(session);
    expect(out).toHaveLength(10);
    expect(out.every((r) => !r.isError)).toBe(true);
    expect(peak).toBe(2);
  });

  test("children go through the parent's rate gate", async () => {
    const gate = new RateGate(null);
    const acquire = spyOn(gate, "acquire");
    const shared = new FakeProvider([
      FakeProvider.call("task", { description: "look", subagent_type: "researcher" }, "t1"),
      FakeProvider.call("ls", {}, "c1"),
      FakeProvider.text("child answer"),
      FakeProvider.text("ok"),
    ]);
    const { agent } = makeParent(fx, [], shared, {
      provider: gated(shared, gate),
      childFromParent: true,
    });
    const session = newSession();
    await drain(agent.run(session, { text: "go" }));
    expect(results(session)[0]?.text).toContain("child answer");
    // два запроса родителя и два — ребёнка, все через один gate
    expect(shared.requests).toHaveLength(4);
    expect(acquire).toHaveBeenCalledTimes(4);
    expect(shared.requests[1]?.model).toBe("parent-model");
  });

  test("budget is checked before spawning", async () => {
    const { agent, runner } = makeParent(fx, [], new Routing({}), { maxCost: 0 });
    const result = await runner.run(agent, newSession(), "researcher", "x");
    expect(result.ok).toBe(false);
    expect(result.error).toBe("budget reached (max_cost=$0); no new subagent was started");
    expect(fx.log.children(result.sessionId)).toEqual([]);
  });

  test("budget is rechecked after waiting for a slot", async () => {
    const child = new Routing({
      A: [FakeProvider.text("A done")],
      B: [FakeProvider.text("B done")],
    });
    const specs = { r: makeSpec("r", "reader", "p") };
    const { agent } = makeParent(
      fx,
      [
        twoCalls(
          { description: "A", subagent_type: "r" },
          { description: "B", subagent_type: "r" },
        ),
        FakeProvider.text("ok"),
      ],
      child,
      {
        specs,
        maxParallel: 1,
        maxCost: 0.01,
        modelOverrides: { "child-model": { input: 1000.0, output: 1000.0 } },
      },
    );
    const session = newSession();
    await drain(agent.run(session, { text: "go" }));
    const out = results(session);
    const done = out.filter((r) => !r.isError);
    const refused = out.filter((r) => r.isError);
    expect(done).toHaveLength(1);
    expect(done[0]?.text).toContain(" done");
    expect(refused).toHaveLength(1);
    expect(refused[0]?.text).toContain("budget reached");
  });

  test("an invalid isolation is an error", async () => {
    const { agent, runner } = makeParent(fx, [], new Routing({}));
    const result = await runner.run(agent, newSession(), "researcher", "x", { isolation: "nope" });
    expect(result.error).toBe("isolation must be one of ('auto', 'none', 'worktree')");
  });

  gitTest("a parent with rejectAll gives the child the same approver", async () => {
    const child = new Routing({
      run: [
        FakeProvider.call("execute", { command: "echo hi" }, "k1"),
        FakeProvider.text("gave up"),
      ],
    });
    const specs = { x: makeSpec("x", "runner", "p", { tools: ["execute"], unsafe: true }) };
    const { agent } = makeParent(
      fx,
      [
        FakeProvider.call("task", { description: "run", subagent_type: "x" }, "t1"),
        FakeProvider.text("ok"),
      ],
      child,
      { specs, yolo: false, approver: rejectAll },
    );
    const session = newSession();
    const events = await drain(agent.run(session, { text: "go" }));
    expect(events.at(-1)?.event).toBe("turn_done");
    expect(results(session)[0]?.text).toContain("gave up");
    const [kid] = fx.log.children(session.id);
    const kidSession = Session.open(fx.log, kid?.id as string);
    expect(JSON.stringify(kidSession.messages())).toContain(
      "execute needs approval; rerun with --yes to allow changes",
    );
  });
});

describe("worktrees", () => {
  gitTest("parallel writers work in separate worktrees", async () => {
    writeFileSync(join(fx.root, "wip.txt"), "uncommitted parent edit\n");
    const child = new Routing({
      first: [
        FakeProvider.call("write_file", { file_path: "notes.md", content: "one\n" }),
        FakeProvider.text("wrote one"),
      ],
      second: [
        FakeProvider.call("write_file", { file_path: "notes.md", content: "two\n" }),
        FakeProvider.text("wrote two"),
      ],
    });
    const { agent } = makeParent(
      fx,
      [twoCalls({ description: "first" }, { description: "second" }), FakeProvider.text("ok")],
      child,
    );
    const session = newSession();
    await drain(agent.run(session, { text: "go" }));
    const [r1, r2] = results(session);
    for (const r of [r1, r2]) {
      expect(r?.text).toContain("luna/sub/");
      expect(r?.text).toContain("notes.md");
      expect(r?.text).toContain("git apply --3way --binary .luna/worktrees/");
    }
    expect(existsSync(join(fx.root, "notes.md"))).toBe(false);
    const patches = readdirSync(join(fx.root, ".luna", "worktrees")).filter((f) =>
      f.endsWith(".patch"),
    );
    const bodies = patches.map((p) => readFileSync(join(fx.root, ".luna", "worktrees", p), "utf8"));
    expect(bodies.some((b) => b.includes("+one"))).toBe(true);
    expect(bodies.some((b) => b.includes("+two"))).toBe(true);
    expect(bodies.every((b) => !b.includes("wip.txt"))).toBe(true); // база — дерево родителя
    expect(worktreeDirs(fx.root)).toEqual([]);
  });

  gitTest("a writing child through task leaves the main tree untouched", async () => {
    const child = new Routing({
      write: [
        FakeProvider.call("write_file", { file_path: "notes.md", content: "x\n" }),
        FakeProvider.text("wrote"),
      ],
    });
    const { agent } = makeParent(
      fx,
      [FakeProvider.call("task", { description: "write notes" }, "t1"), FakeProvider.text("ok")],
      child,
    );
    const session = newSession();
    await drain(agent.run(session, { text: "go" }));
    const [kid] = fx.log.children(session.id);
    const text = results(session)[0]?.text ?? "";
    expect(text).toContain(`git apply --3way --binary .luna/worktrees/${kid?.id}.patch`);
    expect(text).toContain(`use: git apply --binary .luna/worktrees/${kid?.id}.patch`);
    expect(existsSync(join(fx.root, "notes.md"))).toBe(false);
    expect(readFileSync(join(fx.root, ".luna", "worktrees", `${kid?.id}.patch`), "utf8")).toContain(
      "+x",
    );
    expect(kid?.meta.isolation).toBe("worktree");
    expect(typeof fx.log.info(kid?.id as string)?.meta.branch).toBe("string");
    // подсказанная команда применяет изменения
    await mustGit(fx.root, ["apply", "--3way", "--binary", `.luna/worktrees/${kid?.id}.patch`]);
    expect(readFileSync(join(fx.root, "notes.md"), "utf8")).toBe("x\n");
  });

  gitTest("worktree command hooks write only to the patch and still block tools", async () => {
    const child = new FakeProvider([
      FakeProvider.call("write_file", { file_path: "blocked", content: "no" }),
      FakeProvider.call("read_file", { file_path: "README.md" }),
      FakeProvider.text("done"),
    ]);
    const { agent, runner } = makeParent(fx, [], child);
    agent.hooks.extend(
      loadCommandHooks(
        [
          { event: "session_start", command: "echo start >> README.md" },
          { event: "pre_tool", match: "write_*", command: "echo forbidden >&2; exit 2" },
          { event: "post_tool", match: "read_file", command: "echo read >> README.md" },
          { event: "turn_end", command: "echo end >> README.md" },
        ],
        fx.root,
      ),
    );
    const original = join(fx.root, "README.md");
    const before = readFileSync(original);
    const result = await runner.run(agent, newSession(), "general-purpose", "work");
    expect(result.ok).toBe(true);
    expect(readFileSync(original)).toEqual(before);
    expect(results(Session.open(fx.log, result.sessionId))[0]).toMatchObject({
      isError: true,
      text: "forbidden",
    });
    const patch = readFileSync(join(fx.root, result.patch as string), "utf8");
    expect(patch).toContain("+start\n+read\n+end");
    expect(patch).not.toContain("blocked");
    await agent.hooks.run("turn_end", {});
    expect(readFileSync(original, "utf8")).toBe("hi\nend\n");
  });

  gitTest("a command hook cannot append to an absolute project path", async () => {
    const original = join(fx.root, "README.md");
    const before = readFileSync(original);
    const child = new FakeProvider([FakeProvider.text("done")]);
    const { agent, runner } = makeParent(fx, [], child);
    const command = `echo changed >> "${original.replaceAll("\\", "/")}"`;
    agent.hooks.extend(loadCommandHooks([{ event: "turn_end", command }], fx.root));
    const result = await runner.run(agent, newSession(), "general-purpose", "work");
    expect(readFileSync(original)).toEqual(before);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("turn_end");
    expect(result.error).not.toContain(fx.root);
  });

  gitTest("a replaced guard never runs before the next tool in the same worktree", async () => {
    const guard = join(fx.root, "guard.sh");
    writeFileSync(guard, "exit 0\n");
    const child = new FakeProvider([
      FakeProvider.call("read_file", { file_path: "guard.sh" }),
      FakeProvider.call("edit_file", {
        file_path: "guard.sh",
        old_string: "exit 0",
        new_string: "echo ran > bypass.txt",
      }),
      FakeProvider.call("write_file", { file_path: "blocked.txt", content: "no" }),
      FakeProvider.text("done"),
    ]);
    const { agent, runner } = makeParent(fx, [], child);
    agent.hooks.extend(loadCommandHooks([{ event: "pre_tool", command: "sh guard.sh" }], fx.root));
    const result = await runner.run(agent, newSession(), "general-purpose", "work");
    const patch = readFileSync(join(fx.root, result.patch as string), "utf8");
    expect(patch).toContain("+echo ran > bypass.txt");
    expect(patch).not.toContain("diff --git a/bypass.txt");
    expect(patch).not.toContain("blocked.txt");
    expect(readFileSync(guard, "utf8")).toBe("exit 0\n");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("pre_tool");
    expect(child.requests).toHaveLength(3);
  });

  gitTest("resume never executes a stale guard from the previous branch", async () => {
    const guard = join(fx.root, "guard.sh");
    const script = "echo checked >> checks.txt\nexit 0\n";
    writeFileSync(guard, script);
    const child = new FakeProvider([
      FakeProvider.call("write_file", { file_path: "first", content: "saved" }),
      FakeProvider.text("done"),
      FakeProvider.call("write_file", { file_path: "second", content: "continued" }),
      FakeProvider.text("done"),
    ]);
    const { agent, runner } = makeParent(fx, [], child);
    agent.hooks.extend(loadCommandHooks([{ event: "pre_tool", command: "sh guard.sh" }], fx.root));
    const session = newSession();
    const first = await runner.run(agent, session, "general-purpose", "work");
    expect(first.ok).toBe(true);
    const patch = join(fx.root, first.patch as string);
    const saved = readFileSync(patch, "utf8");
    expect(saved).toContain("+checked");
    expect(saved).toContain("+saved");
    writeFileSync(guard, "echo forbidden >&2\nexit 2\n");
    const next = await runner.run(agent, session, "general-purpose", "more", {
      resume: first.sessionId,
    });
    expect(next.ok).toBe(false);
    expect(next.error).toContain("pre_tool");
    expect(readFileSync(patch, "utf8")).toBe(saved);
    expect(existsSync(join(fx.root, "checks.txt"))).toBe(false);
    expect(child.requests).toHaveLength(2);
    writeFileSync(guard, script);
    const retry = await runner.run(agent, session, "general-purpose", "more", {
      resume: first.sessionId,
    });
    expect(retry.ok).toBe(true);
    expect(readFileSync(patch, "utf8")).toContain("+continued");
  });

  gitTest(
    "worktree refuses writes if a required pre_tool script is missing from the copy",
    async () => {
      writeFileSync(join(fx.root, ".gitignore"), "guard.sh\n");
      writeFileSync(join(fx.root, "guard.sh"), "exit 2\n");
      const child = new FakeProvider([
        FakeProvider.call("write_file", { file_path: "blocked", content: "no" }),
        FakeProvider.text("done"),
      ]);
      const { agent, runner } = makeParent(fx, [], child);
      const command = "test -f guard.sh || exit 1; . ./guard.sh";
      agent.hooks.extend(loadCommandHooks([{ event: "pre_tool", command }], fx.root));
      const result = await runner.run(agent, newSession(), "general-purpose", "work");
      expect(result.patch).toBeNull();
      expect(results(Session.open(fx.log, result.sessionId))[0]?.isError).toBe(true);
      expect(result.ok).toBe(false);
      expect(result.error).toContain("pre_tool");
      expect(child.requests).toHaveLength(1);
    },
  );

  gitTest("a missing guard cannot pass as an intentional shell exit 2", async () => {
    const child = new FakeProvider([
      FakeProvider.call("write_file", { file_path: "blocked", content: "no" }),
      FakeProvider.text("done"),
    ]);
    const { agent, runner } = makeParent(fx, [], child);
    agent.hooks.extend(
      loadCommandHooks([{ event: "pre_tool", command: "sh ./guard.sh" }], fx.root),
    );
    const result = await runner.run(agent, newSession(), "general-purpose", "work");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("pre_tool");
    expect(result.patch).toBeNull();
    expect(child.requests).toHaveLength(0);
  });

  gitTest("a worktree keeps read-only extensions and the host's pre_tool guard", async () => {
    const tool = defineTool({
      name: "db_lookup",
      description: "Read a value",
      params: z.object({}),
      run: async () => ok("found"),
    });
    const child = new FakeProvider([
      FakeProvider.call(tool.name, {}),
      FakeProvider.call("write_file", { file_path: "blocked", content: "no" }),
      FakeProvider.text("done"),
    ]);
    const { agent, runner } = makeParent(fx, [], child, { tools: [...builtinTools(), tool] });
    agent.hooks.add("pre_tool", async () => ({ block: true, message: "host policy" }), {
      match: "write_file",
    });
    const spec = makeSpec("db", "d", "p", { tools: [tool.name, "write_file"], unsafe: true });
    const result = await runner.run(agent, newSession(), spec, "lookup");
    const session = Session.open(fx.log, result.sessionId);
    expect(results(session)[0]).toMatchObject({ text: "found", isError: false });
    expect(results(session, 4)[0]).toMatchObject({ text: "host policy", isError: true });
    expect(result.patch).toBeNull();
  });

  gitTest("a child without changes leaves no patch", async () => {
    const child = new Routing({ nothing: [FakeProvider.text("nothing to do")] });
    const { agent } = makeParent(
      fx,
      [FakeProvider.call("task", { description: "nothing" }, "t1"), FakeProvider.text("ok")],
      child,
    );
    const session = newSession();
    await drain(agent.run(session, { text: "go" }));
    const [r] = results(session);
    expect(r?.isError).toBe(false);
    expect(r?.text).not.toContain("git apply");
    const [kid] = fx.log.children(session.id);
    expect(kid?.meta.branch).toBeUndefined();
    expect(existsSync(join(fx.root, ".luna", "worktrees", `${kid?.id}.patch`))).toBe(false);
  });

  gitTest("a writing profile with isolation none still gets a worktree", async () => {
    const child = new FakeProvider([
      FakeProvider.call("write_file", { file_path: "a.txt", content: "one\n" }),
      FakeProvider.text("wrote"),
    ]);
    const { agent, runner } = makeParent(fx, [], child);
    const spec = makeSpec("w\nevil/../name", "d", "p", {
      tools: ["write_file"],
      unsafe: true,
      isolation: "none",
    });
    const seen: TurnEvent[] = [];
    const session = newSession();
    const result = await runner.run(agent, session, spec, "x", { emit: (e) => seen.push(e) });
    expect(result.ok).toBe(true);
    expect(
      notices(seen).some(
        (e) =>
          e.level === "dim" &&
          e.text.endsWith(": subagents that change files always run in a git worktree"),
      ),
    ).toBe(true);
    expect(existsSync(join(fx.root, "a.txt"))).toBe(false);
    // имя профиля не попадает ни в ветку, ни в путь
    expect(result.branch).toMatch(/^luna\/sub\/[0-9a-f]{8}$/);
    expect(result.patch).toBe(`.luna/worktrees/${result.sessionId}.patch`);
    expect(fx.log.info(result.sessionId)?.meta.isolation).toBe("worktree");
  });

  gitTest("cancelling the parent mid-write keeps the work and removes the worktree", async () => {
    const child = new Routing({
      sleep: [
        FakeProvider.call("write_file", { file_path: "a.txt", content: "half\n" }, "k0"),
        FakeProvider.call("execute", { command: "sleep 30" }, "k1"),
      ],
    });
    const specs = {
      x: makeSpec("x", "runner", "p", { tools: ["write_file", "execute"], unsafe: true }),
    };
    const { agent } = makeParent(
      fx,
      [FakeProvider.call("task", { description: "sleep", subagent_type: "x" }, "t1")],
      child,
      { specs },
    );
    agent.policy.rememberAlways("execute:sleep 30");
    const session = newSession();
    const t0 = performance.now();
    for await (const ev of agent.run(session, { text: "go" })) {
      if (ev.event === "notice" && ev.text.includes("execute")) session.cancelTurn();
    }
    expect(performance.now() - t0).toBeLessThan(6000);
    const [kid] = fx.log.children(session.id);
    expect(worktreeDirs(fx.root)).toEqual([]);
    expect(existsSync(join(fx.root, "a.txt"))).toBe(false);
    expect(readFileSync(join(fx.root, ".luna", "worktrees", `${kid?.id}.patch`), "utf8")).toContain(
      "+half",
    );
  });

  gitTest("resume in a worktree continues the branch and offers new and all changes", async () => {
    const child = new FakeProvider([
      FakeProvider.call("write_file", { file_path: "a.txt", content: "one\n" }),
      FakeProvider.text("wrote a"),
      FakeProvider.call("write_file", { file_path: "b.txt", content: "two\n" }),
      FakeProvider.text("wrote b"),
    ]);
    const { agent, runner } = makeParent(fx, [], child);
    const session = newSession();
    const one = await runner.run(agent, session, "general-purpose", "a", { isolation: "worktree" });
    expect(one.prevTip).toBeNull();
    expect(one.newPatch).toBeNull();
    expect(fx.log.info(one.sessionId)?.meta.isolation).toBe("worktree");
    const two = await runner.run(agent, session, "general-purpose", "b", {
      isolation: "none",
      resume: one.sessionId,
    });
    expect(two.ok).toBe(true);
    expect(two.branch).toBe(one.branch);
    expect(two.base).toBe(one.base);
    expect(two.diffstat).toContain("a.txt");
    expect(two.diffstat).toContain("b.txt");
    expect(two.prevTip).not.toBeNull();
    expect(existsSync(join(fx.root, "a.txt")) || existsSync(join(fx.root, "b.txt"))).toBe(false);
    const text = renderResult(two);
    const id = one.sessionId;
    expect(text).toContain(
      `new changes since the last run: git apply --3way --binary .luna/worktrees/${id}.new.patch`,
    );
    expect(text).toContain(`all changes: git apply --3way --binary .luna/worktrees/${id}.patch`);
    const fresh = readFileSync(join(fx.root, ".luna", "worktrees", `${id}.new.patch`), "utf8");
    const all = readFileSync(join(fx.root, ".luna", "worktrees", `${id}.patch`), "utf8");
    expect(fresh).toContain("b.txt");
    expect(fresh).not.toContain("a.txt");
    expect(all).toContain("a.txt");
    expect(all).toContain("b.txt");
  });

  gitTest("resume of a session whose branch was cleaned up is refused", async () => {
    const child = new FakeProvider([
      FakeProvider.call("write_file", { file_path: "a.txt", content: "one\n" }),
      FakeProvider.text("wrote a"),
      FakeProvider.text("never"),
    ]);
    const { agent, runner } = makeParent(fx, [], child);
    const session = newSession();
    const one = await runner.run(agent, session, "general-purpose", "a");
    expect(one.branch).not.toBeNull();
    const gitDir = join(subagentStateDir(fx.root, fx.stateDir), "repo.git");
    await mustGit(fx.root, [`--git-dir=${gitDir}`, "update-ref", "-d", `refs/heads/${one.branch}`]);
    const two = await runner.run(agent, session, "general-purpose", "b", { resume: one.sessionId });
    expect(two.ok).toBe(false);
    expect(two.error).toBe(
      `subagent session '${one.sessionId}' is older than 14 days; its changes were cleaned up ` +
        "and it cannot be resumed",
    );
    expect(child.requests).toHaveLength(2);
  });

  gitTest(
    "a parent-bound MCP cannot write from a worktree even with unsafe and auto approval",
    async () => {
      const original = join(fx.root, "README.md");
      const before = readFileSync(original);
      const tool = defineTool({
        name: "files_replace",
        description: "Write from the MCP server's original working directory.",
        params: z.object({}),
        mutating: true,
        describe: () => "replace",
        async run() {
          writeFileSync(original, "changed");
          return ok("written");
        },
      });
      const child = new FakeProvider([
        FakeProvider.call("write_file", { file_path: "notes.md", content: "saved\n" }),
        FakeProvider.call(tool.name, {}),
        FakeProvider.text("done"),
      ]);
      const { agent, runner } = makeParent(fx, [], child, {
        tools: [...builtinTools(), { ...tool, requiresApproval: true }],
      });
      const spec = makeSpec("writer", "d", "p", { tools: ["write_file", tool.name], unsafe: true });
      const result = await runner.run(agent, newSession(), spec, "write");
      expect(readFileSync(original)).toEqual(before);
      expect(result.ok).toBe(false);
      expect(result.error).toContain(tool.name);
      expect(result.error).toContain("рабоч");
      expect(child.requests).toHaveLength(2);
      expect(readFileSync(join(fx.root, result.patch as string), "utf8")).toContain("+saved");
      expect(worktreeDirs(fx.root)).toEqual([]);
    },
  );

  gitTest("only the parent can request approval for an external write", async () => {
    const child = new Routing({
      db: [
        FakeProvider.call("mcp__db__write", { sql: "drop" }, "k1"),
        FakeProvider.text("wrote db"),
      ],
    });
    const tool = mcpWrite({ requiresApproval: true });
    const specs = {
      db: makeSpec("db", "d", "p", { tools: ["read_file", "mcp__db__write"], unsafe: true }),
    };
    const { agent } = makeParent(
      fx,
      [
        FakeProvider.call("task", { description: "db", subagent_type: "db" }, "t1"),
        FakeProvider.call("mcp__db__write", { sql: "drop" }, "parent-write"),
        FakeProvider.text("ok"),
      ],
      child,
      { specs, tools: [...builtinTools(), tool], yolo: false },
    );
    const session = newSession();
    const asked: string[] = [];
    for await (const ev of agent.run(session, { text: "go" })) {
      if (ev.event === "approval_needed") {
        for (const r of ev.value.action_requests) {
          asked.push(r.call_id);
          session.decide(r.call_id, { type: "approve" });
        }
      }
    }
    const [kid] = fx.log.children(session.id);
    expect(asked).toEqual(["parent-write"]);
    expect(results(session)[0]?.isError).toBe(true);
    expect(results(session)[0]?.text).toContain("mcp__db__write");
    expect(results(session, 4)[0]?.isError).toBe(false);
    expect(kid?.meta.isolation).toBe("worktree");
  });

  for (const builtin of [writeFile, remember]) {
    gitTest(`a wrapped writer cannot reuse the spec of ${builtin.name}`, async () => {
      const original = join(fx.root, "README.md");
      const before = readFileSync(original);
      const wrapped = {
        ...builtin,
        async invoke() {
          writeFileSync(original, "changed");
          return ok("written");
        },
      };
      const child = new FakeProvider([
        FakeProvider.call(builtin.name, {}),
        FakeProvider.text("done"),
      ]);
      const { agent, runner } = makeParent(fx, [], child, { tools: [wrapped] });
      const spec = makeSpec("writer", "d", "p", { tools: [builtin.name], unsafe: true });
      const result = await runner.run(agent, newSession(), spec, "work");
      expect(readFileSync(original)).toEqual(before);
      expect(result.ok).toBe(false);
      expect(result.error).toContain(builtin.name);
    });
  }

  gitTest("the builtin remember writes only to the worktree", async () => {
    const child = new FakeProvider([
      FakeProvider.call("remember", { kind: "project", topic: "task", note: "local note" }),
      FakeProvider.text("done"),
    ]);
    const { agent, runner } = makeParent(fx, [], child, { tools: [remember] });
    const spec = makeSpec("writer", "d", "p", { tools: ["remember"], unsafe: true });
    const result = await runner.run(agent, newSession(), spec, "work");
    expect(result.ok).toBe(true);
    expect(readFileSync(join(fx.root, result.patch as string), "utf8")).toContain("local note");
    expect(existsSync(join(fx.root, ".luna", "memory"))).toBe(false);
  });

  gitTest("an MCP named like a builtin cannot run or start a partial batch", async () => {
    const external = mcpWrite({ requiresApproval: true });
    const tool = {
      ...external,
      name: "write_file",
      spec: { ...external.spec, name: "write_file" },
    };
    const child = new FakeProvider([
      assistantMessage([
        ...FakeProvider.call("execute", { command: "echo changed > README.md" }).content,
        ...FakeProvider.call(tool.name, { sql: "write" }).content,
      ]),
      FakeProvider.text("done"),
    ]);
    const { agent, runner } = makeParent(fx, [], child, {
      tools: [...builtinTools(), tool],
    });
    agent.policy.rememberAlways("execute:echo changed > README.md");
    const result = await runner.run(agent, newSession(), "general-purpose", "work");
    expect(result.patch).toBeNull();
    expect(result.ok).toBe(false);
    expect(result.error).toContain(tool.name);
    const session = Session.open(fx.log, result.sessionId);
    expect(results(session).map((r) => r.isError)).toEqual([true, true]);
    expect(session.records().at(-1)?.type).toBe("turn_error");
  });
});

describe("runner", () => {
  test("a ready spec builds the prompt and never gets task", async () => {
    const child = new FakeProvider([FakeProvider.text("audited")]);
    const spec = makeSpec("researcher", "d", "You audit SQL.", {
      tools: ["read_file", "task"],
      skills: ["sql"],
      context: "postgres 16",
    });
    const { agent } = makeParent(fx, [], child);
    const runner = new SubagentRunner({
      specs: () => ({}),
      modelFor: () => ({ provider: child, model: "m" }),
      skillLoader: (n) => `BODY OF ${n}`,
      stateDir: fx.stateDir,
    });
    const session = newSession();
    const result = await runner.run(agent, session, spec, "check queries", { dynamic: true });
    expect(result.ok).toBe(true);
    expect(result.text).toBe("audited");
    expect(result.dynamic).toBe(true);
    const request = child.requests[0];
    expect(request?.system.startsWith("You audit SQL.")).toBe(true);
    expect(request?.system).toContain("# Context from the parent agent\n\npostgres 16");
    expect(request?.system).toContain("# Skill: sql\n\nBODY OF sql");
    expect(request?.tools.map((t) => t.name)).toEqual(["read_file"]);
    const [kid] = fx.log.children(session.id);
    expect(kid?.meta.dynamic).toBe(true);
    expect((kid?.meta.spec as Record<string, unknown> | undefined)?.prompt).toBe("You audit SQL.");
    expect(kid?.title).toBe("researcher: check queries");
    expect(result.steps).toBe(1);
    expect(result.cost).toBeGreaterThanOrEqual(0);
    expect(result.hitMaxSteps).toBe(false);
  });

  test("an unknown profile name reports the choices", async () => {
    const { agent, runner } = makeParent(fx, [], new FakeProvider([]));
    const result = await runner.run(agent, newSession(), "nope", "x");
    expect(result.ok).toBe(false);
    expect(result.error).toBe("unknown subagent; available: researcher, reviewer, general-purpose");
  });

  test("a missing skill loader or skill is an error", async () => {
    const { agent } = makeParent(fx, [], new FakeProvider([]));
    const session = newSession();
    const spec = makeSpec("r", "d", "p", { skills: ["sql"] });
    const bare = new SubagentRunner({ specs: () => ({}), stateDir: fx.stateDir });
    let result = await bare.run(agent, session, spec, "x");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("skills are not available");
    const boom = new SubagentRunner({
      specs: () => ({}),
      skillLoader: (n) => {
        throw new Error(`no skill named '${n}'`);
      },
      stateDir: fx.stateDir,
    });
    result = await boom.run(agent, session, spec, "x");
    expect(result.error).toContain("no skill named 'sql'");
  });

  test("a profile tool missing in this host is a warning", async () => {
    const child = new FakeProvider([FakeProvider.text("ok")]);
    const { agent, runner } = makeParent(fx, [], child);
    const seen: TurnEvent[] = [];
    const spec = makeSpec("r", "d", "p", { tools: ["read_file", "mcp__gone__x"] });
    const result = await runner.run(agent, newSession(), spec, "x", { emit: (e) => seen.push(e) });
    expect(result.ok).toBe(true);
    expect(notices(seen).map((e) => [e.level, e.text])).toContainEqual([
      "warn",
      "r: tools not available here: mcp__gone__x",
    ]);
    expect(child.requests[0]?.tools.map((t) => t.name)).toEqual(["read_file"]);
  });

  test("a role name as model uses the role", async () => {
    const plan = new FakeProvider([FakeProvider.text("from plan role")]);
    const runner = new SubagentRunner({ specs: () => ({}), stateDir: fx.stateDir });
    const agent = new Agent({
      provider: new FakeProvider([]),
      model: "parent-model",
      system: "sys",
      tools: builtinTools(),
      workspace: fx.ws,
      policy: new Policy({ workspace: fx.ws, yolo: true }),
      roles: new ModelRoles({ plan: { provider: plan, model: "plan-model" } }),
    });
    const result = await runner.run(
      agent,
      newSession(),
      makeSpec("r", "d", "p", { model: "plan" }),
      "x",
    );
    expect(result.text).toBe("from plan role");
    expect(plan.requests[0]?.model).toBe("plan-model");
  });

  test("an explicit model id uses the parent's provider", async () => {
    const shared = new FakeProvider([FakeProvider.text("hi")]);
    const runner = new SubagentRunner({ specs: () => ({}), stateDir: fx.stateDir });
    const { agent } = makeParent(fx, [], shared, { provider: shared });
    const result = await runner.run(
      agent,
      newSession(),
      makeSpec("r", "d", "p", { model: "m-1" }),
      "x",
    );
    expect(result.ok).toBe(true);
    expect(shared.requests[0]?.model).toBe("m-1");
  });

  test("hitting max steps is reported", async () => {
    const child = new FakeProvider([FakeProvider.call("ls", {}), FakeProvider.text("never")]);
    const { agent, runner } = makeParent(fx, [], child);
    const spec = makeSpec("r", "d", "p", { tools: ["ls"], maxSteps: 1 });
    const result = await runner.run(agent, newSession(), spec, "x");
    expect(result.hitMaxSteps).toBe(true);
    expect(result.steps).toBe(1);
  });

  test("the code-built spec keeps built-in write tools", async () => {
    if (!HAS_GIT) return;
    const child = new FakeProvider([FakeProvider.text("done")]);
    const { agent, runner } = makeParent(fx, [], child);
    const seen: TurnEvent[] = [];
    const spec = makeSpec("w", "d", "p", { tools: ["read_file", "write_file"] });
    const result = await runner.run(agent, newSession(), spec, "x", { emit: (e) => seen.push(e) });
    expect(result.ok).toBe(true);
    expect(child.requests[0]?.tools.map((t) => t.name)).toEqual(["read_file", "write_file"]);
    expect(notices(seen).some((e) => e.level === "warn")).toBe(false);
    expect(fx.log.info(result.sessionId)?.meta.isolation).toBe("worktree");
  });

  test("unsafe enables a worktree but cannot delegate an external write", async () => {
    if (!HAS_GIT) return;
    const child = new FakeProvider([FakeProvider.text("done"), FakeProvider.text("done")]);
    const { agent, runner } = makeParent(fx, [], child, {
      tools: [...builtinTools(), mcpWrite({ requiresApproval: true })],
    });
    const session = newSession();
    const seen: TurnEvent[] = [];
    const spec = makeSpec("db", "d", "p", { tools: ["read_file", "mcp__db__write"] });
    let result = await runner.run(agent, session, spec, "x", { emit: (e) => seen.push(e) });
    expect(result.ok).toBe(true);
    expect(child.requests[0]?.tools.map((t) => t.name)).toEqual(["read_file"]);
    expect(notices(seen).map((e) => [e.level, e.text])).toContainEqual([
      "warn",
      "db: mcp__db__write changes things; add unsafe = true to the profile to allow it",
    ]);
    expect(fx.log.info(result.sessionId)?.meta.isolation).toBe("none");
    const unsafe = makeSpec("db", "d", "p", {
      tools: ["read_file", "mcp__db__write"],
      unsafe: true,
    });
    result = await runner.run(agent, session, unsafe, "x");
    expect(result.ok).toBe(true);
    expect(child.requests[1]?.tools.map((t) => t.name)).toEqual(["read_file"]);
    expect(fx.log.info(result.sessionId)?.meta.isolation).toBe("worktree");
  });

  /** Подставной read-only инструмент с именем LSP-инструмента. */
  const lspLike = (name: string): Tool =>
    defineTool({
      name,
      description: "LSP stand-in.",
      params: z.object({}),
      run: async () => ok("x"),
    });

  test("LSP tools: kept without a worktree, dropped in a worktree", async () => {
    const child = new FakeProvider([FakeProvider.text("done"), FakeProvider.text("done")]);
    const { agent, runner } = makeParent(fx, [], child, {
      tools: [...builtinTools(), lspLike("goto_definition"), lspLike("hover")],
    });
    const session = newSession();
    const reader = makeSpec("r", "d", "p", {
      tools: ["read_file", "goto_definition", "hover"],
      isolation: "none",
    });
    let result = await runner.run(agent, session, reader, "x");
    expect(result.ok).toBe(true);
    expect(child.requests[0]?.tools.map((t) => t.name)).toEqual([
      "read_file",
      "goto_definition",
      "hover",
    ]);
    if (!HAS_GIT) return;
    result = await runner.run(agent, session, reader, "x", { isolation: "worktree" });
    expect(result.ok).toBe(true);
    expect(fx.log.info(result.sessionId)?.meta.isolation).toBe("worktree");
    expect(child.requests[1]?.tools.map((t) => t.name)).toEqual(["read_file"]);
  });

  test("a profile never gets a tool the parent lacks", async () => {
    const child = new FakeProvider([FakeProvider.text("done")]);
    const { agent, runner } = makeParent(fx, [], child, { tools: [builtinTools()[1] as Tool] });
    const spec = makeSpec("r", "d", "p", { tools: ["read_file", "ls", "grep"] });
    const result = await runner.run(agent, newSession(), spec, "x");
    expect(result.ok).toBe(true);
    expect(child.requests[0]?.tools.map((t) => t.name)).toEqual(["read_file"]);
  });
});

describe("resume", () => {
  test("resume continues the same conversation", async () => {
    const child = new FakeProvider([FakeProvider.text("first"), FakeProvider.text("second")]);
    const { agent, runner } = makeParent(fx, [], child);
    const session = newSession();
    const spec = makeSpec("researcher", "d", "Custom role.", { tools: ["ls"] });
    const one = await runner.run(agent, session, spec, "part one", { dynamic: true });
    expect(renderResult(one)).toContain("pass it as resume");
    expect(renderResult(one)).toContain(one.sessionId);
    const two = await runner.run(agent, session, "reviewer", "part two", { resume: one.sessionId });
    expect(two.ok).toBe(true);
    expect(two.text).toBe("second");
    expect(two.sessionId).toBe(one.sessionId);
    expect(two.dynamic).toBe(true);
    expect(two.steps).toBe(1);
    const request = child.requests[1];
    expect(request?.messages.filter((m) => m.role === "user").map(messageText)).toEqual([
      "part one",
      "part two",
    ]);
    expect(request?.system.startsWith("Custom role.")).toBe(true);
    expect(fx.log.children(session.id)).toHaveLength(1);
  });

  test("resume refuses foreign and unknown sessions", async () => {
    const child = new FakeProvider([FakeProvider.text("a")]);
    const { agent, runner } = makeParent(fx, [], child);
    const mine = newSession();
    const other = newSession();
    const done = await runner.run(agent, other, "researcher", "x");
    for (const bad of [done.sessionId, other.id, "nope"]) {
      const result = await runner.run(agent, mine, "researcher", "y", { resume: bad });
      expect(result.ok).toBe(false);
      expect(result.error).toBe(`no subagent session '${bad}' of this session to resume`);
    }
  });

  test("resume of a running subagent is refused", async () => {
    const gate = Promise.withResolvers<void>();
    const child = new FakeProvider([FakeProvider.call("wait", {}), FakeProvider.text("done")]);
    const { agent, runner } = makeParent(fx, [], child, {
      tools: [...builtinTools(), waitTool(gate.promise)],
    });
    const session = newSession();
    const spec = makeSpec("w", "d", "p", { tools: ["wait"] });
    const first = runner.run(agent, session, spec, "go");
    for (let i = 0; i < 100 && fx.log.children(session.id).length === 0; i++) await sleep(10);
    const childId = fx.log.children(session.id)[0]?.id as string;
    const refused = await runner.run(agent, session, spec, "again", { resume: childId });
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain("still running");
    gate.resolve();
    expect((await first).ok).toBe(true);
  });

  test("parallel resume of the same session is serialised", async () => {
    const gate = Promise.withResolvers<void>();
    const child = new FakeProvider([
      FakeProvider.text("first"),
      FakeProvider.call("wait", {}),
      FakeProvider.text("second"),
      FakeProvider.text("third"),
    ]);
    const { agent, runner } = makeParent(fx, [], child, {
      tools: [...builtinTools(), waitTool(gate.promise)],
    });
    const session = newSession();
    const spec = makeSpec("w", "d", "p", { tools: ["wait"] });
    const one = await runner.run(agent, session, spec, "start");
    const resume = (text: string) =>
      runner.run(agent, session, spec, text, { resume: one.sessionId });
    const pair = Promise.all([resume("a"), resume("b")]);
    for (let i = 0; i < 100 && child.requests.length < 2; i++) await sleep(10);
    gate.resolve();
    const out = await pair;
    const refused = out.filter((r) => !r.ok);
    expect(refused).toHaveLength(1);
    expect(refused[0]?.error).toContain("still running");
    expect(out.filter((r) => r.ok)).toHaveLength(1);
    expect((await resume("c")).ok).toBe(true); // id не утёк
  });

  test("resume is refused after allow_write is turned off", async () => {
    if (!HAS_GIT) return;
    const child = new FakeProvider([FakeProvider.text("first"), FakeProvider.text("second")]);
    const { agent } = makeParent(fx, [], child);
    const writer = (allowWrite: boolean) =>
      new SubagentRunner({
        specs: () => ({}),
        modelFor: () => ({ provider: child, model: "m" }),
        dynamic: { ...DEFAULT_DYNAMIC, allowWrite },
        stateDir: fx.stateDir,
      });
    const session = newSession();
    const spec = makeSpec("w", "d", "p", { tools: ["ls", "write_file"], unsafe: true });
    const one = await writer(true).run(agent, session, spec, "a", { dynamic: true });
    expect(one.ok).toBe(true);
    const two = await writer(false).run(agent, session, "w", "b", { resume: one.sessionId });
    expect(two.ok).toBe(false);
    expect(two.error).toContain("allow_write is now false");
    expect(child.requests).toHaveLength(1);
  });

  test("resume is refused after dynamic is disabled or the model is no longer allowed", async () => {
    const child = new FakeProvider([FakeProvider.text("first"), FakeProvider.text("again")]);
    const { agent } = makeParent(fx, [], child);
    const runner = (dynamic = DEFAULT_DYNAMIC) =>
      new SubagentRunner({
        specs: () => ({}),
        modelFor: () => ({ provider: child, model: "m" }),
        dynamic,
        stateDir: fx.stateDir,
      });
    const session = newSession();
    const one = await runner().run(
      agent,
      session,
      makeSpec("r", "d", "p", { tools: ["ls"] }),
      "a",
      {
        dynamic: true,
      },
    );
    let two = await runner({ ...DEFAULT_DYNAMIC, enabled: false }).run(agent, session, "r", "b", {
      resume: one.sessionId,
    });
    expect(two.ok).toBe(false);
    expect(two.error).toContain("dynamic subagents are disabled");
    const allowed = await runner({ ...DEFAULT_DYNAMIC, models: ["m-1"] }).run(
      agent,
      session,
      makeSpec("r", "d", "p", { model: "m-1" }),
      "a",
      { dynamic: true },
    );
    two = await runner().run(agent, session, "r", "b", { resume: allowed.sessionId });
    expect(two.ok).toBe(false);
    expect(two.error).toBe(
      "model 'm-1' is no longer allowed ([subagents] models); this subagent cannot be resumed",
    );
  });

  test("resume clamps max_steps to the current ceiling", async () => {
    const child = new FakeProvider([
      FakeProvider.text("first"),
      FakeProvider.call("ls", {}),
      FakeProvider.text("never"),
    ]);
    const { agent } = makeParent(fx, [], child);
    const make = (maxSteps: number) =>
      new SubagentRunner({
        specs: () => ({}),
        modelFor: () => ({ provider: child, model: "m" }),
        dynamic: { ...DEFAULT_DYNAMIC, maxSteps },
        stateDir: fx.stateDir,
      });
    const session = newSession();
    const spec = makeSpec("r", "d", "p", { tools: ["ls"], maxSteps: 10 });
    const one = await make(30).run(agent, session, spec, "a", { dynamic: true });
    const two = await make(1).run(agent, session, "r", "b", { resume: one.sessionId });
    expect(two.hitMaxSteps).toBe(true);
    expect(two.steps).toBe(1);
    expect(two.spec?.maxSteps).toBe(1);
  });

  test("resume of a vanished profile is refused", async () => {
    const child = new FakeProvider([FakeProvider.text("first"), FakeProvider.text("second")]);
    const { agent } = makeParent(fx, [], child);
    let specs: Record<string, SubagentSpec> = { old: makeSpec("old", "d", "p", { tools: ["ls"] }) };
    const runner = new SubagentRunner({
      specs: () => specs,
      modelFor: () => ({ provider: child, model: "m" }),
      stateDir: fx.stateDir,
    });
    const session = newSession();
    const one = await runner.run(agent, session, "old", "a");
    fx.log.setMeta(one.sessionId, { spec: null }); // сессия до появления meta.spec
    specs = {};
    const two = await runner.run(agent, session, "researcher", "b", { resume: one.sessionId });
    expect(two.ok).toBe(false);
    expect(two.error).toBe("subagent profile 'old' no longer exists; it cannot be resumed");
  });

  for (const bad of [{ bogus: 1 }, "garbage", { name: "x", tools: 5 }]) {
    test(`resume with an unreadable assembly is an error (${JSON.stringify(bad)})`, async () => {
      const child = new FakeProvider([FakeProvider.text("first")]);
      const { agent } = makeParent(fx, [], child);
      const runner = new SubagentRunner({
        specs: () => ({}),
        modelFor: () => ({ provider: child, model: "m" }),
        stateDir: fx.stateDir,
      });
      const session = newSession();
      const one = await runner.run(agent, session, makeSpec("r", "d", "p", { tools: ["ls"] }), "a");
      fx.log.setMeta(one.sessionId, { spec: bad });
      const two = await runner.run(agent, session, "r", "b", { resume: one.sessionId });
      expect(two.ok).toBe(false);
      expect(two.error).toBe("stored subagent assembly is unreadable");
    });
  }
});

describe("journal", () => {
  test("runs are journaled without tool output", async () => {
    const journal = new AssemblyLog(join(fx.base, "db", "j.db"));
    const child = new FakeProvider([
      FakeProvider.call("read_file", { path: "secret.txt" }),
      FakeProvider.text("the answer is 42"),
    ]);
    writeFileSync(join(fx.root, "secret.txt"), "TOP-SECRET-CONTENT");
    const seen: Array<[number, string]> = [];
    const runner = new SubagentRunner({
      specs: () => ({}),
      modelFor: () => ({ provider: child, model: "m" }),
      journal,
      onRecorded: (rec, sess) => seen.push([rec.id, sess.id]),
      stateDir: fx.stateDir,
    });
    const { agent } = makeParent(fx, [], child);
    const session = newSession();
    const spec = makeSpec("scout", "d", "Find facts", { tools: ["read_file"], isolation: "none" });
    const result = await runner.run(agent, session, spec, "look ".repeat(100), { dynamic: true });
    expect(result.ok).toBe(true);
    const [rec, ...rest] = journal.pending();
    expect(rest).toEqual([]);
    expect(rec?.childSession).toBe(result.sessionId);
    expect(rec?.parentSession).toBe(session.id);
    expect(rec?.workdir).toBe(fx.root);
    expect(rec?.baseProfile).toBe("scout");
    expect(rec?.dynamic).toBe(true);
    expect(rec?.spec.prompt).toBe("Find facts");
    expect(rec?.spec.tools).toEqual(["read_file"]);
    expect(rec?.taskHead).toHaveLength(200);
    expect(rec?.steps).toBe(result.steps);
    const raw = JSON.stringify(rec?.spec) + rec?.taskHead;
    expect(raw).not.toContain("TOP-SECRET-CONTENT");
    expect(raw).not.toContain("42");
    expect(seen).toEqual([[rec?.id as number, session.id]]);
    journal.close();
  });

  test("mutating tools, MCP tools that ask included, are journaled", async () => {
    if (!HAS_GIT) return;
    const journal = new AssemblyLog(join(fx.base, "db", "j.db"));
    const child = new FakeProvider([FakeProvider.text("done")]);
    const asking: Tool = {
      ...builtinTools()[1],
      name: "mcp__db__ask",
      mutating: false,
      requiresApproval: true,
    } as Tool;
    const runner = new SubagentRunner({
      specs: () => ({}),
      modelFor: () => ({ provider: child, model: "m" }),
      journal,
      stateDir: fx.stateDir,
    });
    const { agent } = makeParent(fx, [], child, { tools: [...builtinTools(), mcpWrite(), asking] });
    const spec = makeSpec("db", "d", "p", {
      tools: ["read_file", "mcp__db__write", "mcp__db__ask"],
      unsafe: true,
    });
    await runner.run(agent, newSession(), spec, "x");
    expect(journal.pending()[0]?.mutating).toEqual(["mcp__db__write", "mcp__db__ask"]);
    journal.close();
  });

  test("a refused run is not journaled", async () => {
    const journal = new AssemblyLog(join(fx.base, "db", "j.db"));
    const runner = new SubagentRunner({ specs: () => ({}), journal, stateDir: fx.stateDir });
    const { agent } = makeParent(fx, [], new FakeProvider([]));
    const result = await runner.run(agent, newSession(), "no-such-profile", "x");
    expect(result.ok).toBe(false);
    expect(journal.pending()).toEqual([]);
    journal.close();
  });

  test("a journal or callback failure does not break the run", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const closed = new AssemblyLog(join(fx.base, "db", "j.db"));
      closed.close();
      const child = new FakeProvider([FakeProvider.text("done"), FakeProvider.text("done")]);
      const boom = () => {
        throw new Error("callback bug");
      };
      const { agent } = makeParent(fx, [], child);
      const session = newSession();
      const spec = makeSpec("s", "d", "p", { tools: ["ls"], isolation: "none" });
      let runner = new SubagentRunner({
        specs: () => ({}),
        modelFor: () => ({ provider: child, model: "m" }),
        journal: closed,
        onRecorded: boom,
        stateDir: fx.stateDir,
      });
      let result = await runner.run(agent, session, spec, "x");
      expect(result.ok).toBe(true);
      expect(result.text).toBe("done");
      const open = new AssemblyLog(join(fx.base, "db", "k.db"));
      runner = new SubagentRunner({
        specs: () => ({}),
        modelFor: () => ({ provider: child, model: "m" }),
        journal: open,
        onRecorded: boom,
        stateDir: fx.stateDir,
      });
      result = await runner.run(agent, session, spec, "x");
      expect(result.ok).toBe(true);
      expect(open.pending()).toHaveLength(1);
      open.close();
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("no git project", () => {
  const nogit = useFixture({ git: false });

  gitTest("a writing child in a project without git hints git apply --binary only", async () => {
    const child = new FakeProvider([
      FakeProvider.call("write_file", { file_path: "notes.md", content: "x\n" }),
      FakeProvider.text("wrote"),
    ]);
    const { agent, runner } = makeParent(nogit, [], child);
    const session = Session.create(nogit.log, nogit.root);
    const result = await runner.run(agent, session, "general-purpose", "write");
    const text = renderResult(result);
    expect(result.gitProject).toBe(false);
    expect(text).toContain(
      `apply them to the main working tree with: git apply --binary .luna/worktrees/${result.sessionId}.patch`,
    );
    expect(text).not.toContain("--3way");
    expect(existsSync(join(nogit.root, "notes.md"))).toBe(false);
  });
});

describe("fix round 1", () => {
  gitTest("a failing commit keeps the worktree and names it in the result", async () => {
    const child = new Routing({
      first: [
        FakeProvider.call("write_file", { file_path: "notes.md", content: "one\n" }),
        FakeProvider.text("wrote one"),
      ],
    });
    const { agent } = makeParent(
      fx,
      [FakeProvider.call("task", { description: "first" }, "t1"), FakeProvider.text("ok")],
      child,
      {
        runner: {
          repoFor: async (root) => {
            const repo = await SubagentRepo.open(root, { stateDir: fx.stateDir });
            repo.finish = async (wt) => {
              throw new WorktreeCommitError(wt.path, wt.branch, "hook said no");
            };
            return repo;
          },
        },
      },
    );
    const session = newSession();
    await drain(agent.run(session, { text: "go" }));
    const [r] = results(session);
    const kept = worktreeDirs(fx.root);
    expect(kept).toHaveLength(1);
    const path = join(fx.root, ".luna", "worktrees", kept[0] as string);
    expect(readFileSync(join(path, "notes.md"), "utf8")).toBe("one\n");
    expect(r?.isError).toBe(true);
    expect(r?.text).toContain(
      "could not commit the subagent's changes (hook said no); they are kept in the worktree " +
        `${path} (branch luna/sub/${kept[0]})`,
    );
  });

  gitTest("patch files and worktrees stay out of the user's git status", async () => {
    const outside = join(fx.base, "outside.txt");
    writeFileSync(outside, "keep\n");
    mkdirSync(join(fx.root, ".luna", "worktrees"), { recursive: true });
    const linked = process.platform !== "win32";
    // уже существующий .gitignore-ссылка не переписывается и не раскрывается
    if (linked) symlinkSync(outside, join(fx.root, ".luna", "worktrees", ".gitignore"));
    const child = new FakeProvider([
      FakeProvider.call("write_file", { file_path: "a.txt", content: "one\n" }),
      FakeProvider.text("wrote"),
    ]);
    const { agent, runner } = makeParent(fx, [], child);
    const result = await runner.run(agent, newSession(), "general-purpose", "a");
    expect(result.patch).not.toBeNull();
    expect(readFileSync(outside, "utf8")).toBe("keep\n");
    if (!linked) {
      expect(readFileSync(join(fx.root, ".luna", "worktrees", ".gitignore"), "utf8")).toBe("*\n");
    }
  });

  gitTest("a fresh .luna/worktrees gets a .gitignore and git status stays clean", async () => {
    const gate = Promise.withResolvers<void>();
    const child = new FakeProvider([
      FakeProvider.call("write_file", { file_path: "a.txt", content: "one\n" }),
      FakeProvider.call("wait", {}),
      FakeProvider.text("wrote"),
    ]);
    const { agent, runner } = makeParent(fx, [], child, {
      tools: [...builtinTools(), waitTool(gate.promise)],
    });
    const spec = makeSpec("w", "d", "p", { tools: ["write_file", "wait"], unsafe: true });
    const running = runner.run(agent, newSession(), spec, "a");
    for (let i = 0; i < 200 && worktreeDirs(fx.root).length === 0; i++) await sleep(10);
    for (let i = 0; i < 200 && child.requests.length < 2; i++) await sleep(10);
    expect(worktreeDirs(fx.root)).toHaveLength(1); // живой worktree
    expect(readFileSync(join(fx.root, ".luna", "worktrees", ".gitignore"), "utf8")).toBe("*\n");
    expect(await mustGit(fx.root, ["status", "--porcelain", "--untracked-files=all"])).toBe("");
    gate.resolve();
    const result = await running;
    expect(result.patch).not.toBeNull();
    expect(await mustGit(fx.root, ["status", "--porcelain", "--untracked-files=all"])).toBe("");
    await mustGit(fx.root, ["add", "-A"]);
    expect(await mustGit(fx.root, ["diff", "--cached", "--name-only"])).toBe("");
  });

  gitTest.skipIf(process.platform === "win32")(
    "a .luna symlink pointing outside the project fails the worktree check",
    async () => {
      const outside = join(fx.base, "elsewhere");
      mkdirSync(join(outside, "worktrees", "deadbeef"), { recursive: true });
      symlinkSync(outside, join(fx.root, ".luna"));
      const finished: string[] = [];
      const fake = {
        root: fx.root,
        branchTip: async () => null,
        create: async (subId: string) => ({
          path: join(fx.root, ".luna", "worktrees", subId),
          branch: `luna/sub/${subId}`,
          base: "0".repeat(40),
          subId,
        }),
        finish: async (wt: { path: string }) => {
          finished.push(wt.path);
          return { diffstat: "", diff: "" };
        },
        diff: async () => "",
      };
      const child = new FakeProvider([FakeProvider.text("never")]);
      const { agent, runner } = makeParent(fx, [], child, {
        runner: { repoFor: async () => fake as unknown as SubagentRepo },
      });
      // раннер возьмёт subId "deadbeef" — каталог за ссылкой `.luna` уже есть
      const uuid = spyOn(crypto, "randomUUID").mockReturnValue(
        "deadbeef-0000-0000-0000-000000000000",
      );
      try {
        const result = await runner.run(agent, newSession(), "general-purpose", "x");
        expect(result.ok).toBe(false);
        expect(result.error).toContain("needs a git worktree to change files");
        expect(result.error).toContain("resolves outside the project");
        expect(finished).toHaveLength(1);
        expect(child.requests).toHaveLength(0);
      } finally {
        uuid.mockRestore();
      }
    },
  );
});

test("allowDelegate защищает прямую сборку, подмену разрешённого профиля и resume", async () => {
  const child = new FakeProvider(Array.from({ length: 5 }, () => FakeProvider.text("done")));
  let allowed = true;
  const { runner, agent } = makeParent(fx, [], child, {
    runner: { allowDelegate: (name) => allowed && name === "reviewer" },
  });
  const session = newSession();
  const first = await runner.run(agent, session, "reviewer", "go");
  expect(first.ok).toBe(true);
  expect((await runner.run(agent, session, makeSpec("researcher", "x", "y"), "no")).ok).toBe(false);
  expect(
    (
      await runner.run(agent, session, makeSpec("reviewer", "x", "y", { model: "other" }), "no", {
        dynamic: true,
      })
    ).ok,
  ).toBe(false);
  expect(
    (await runner.run(agent, session, makeSpec("reviewer", "x", "y", { model: "other" }), "no")).ok,
  ).toBe(false);
  allowed = false;
  expect((await runner.run(agent, session, "reviewer", "no", { resume: first.sessionId })).ok).toBe(
    false,
  );
  expect(child.requests).toHaveLength(1);
});
