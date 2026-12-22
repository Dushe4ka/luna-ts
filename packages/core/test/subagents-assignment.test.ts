import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  Agent,
  AssemblyLog,
  builtinTools,
  defineTool,
  FakeProvider,
  ModelRoles,
  makeSpec,
  ok,
  Policy,
  renderResult,
  Session,
  SubagentRepo,
  SubagentRunner,
  type SubagentRunOptions,
  type SubagentSpec,
  toAbsPath,
  Workspace,
} from "@luna/core";
import type { AgentRun } from "@luna/protocol";
import { z } from "zod";
import { HAS_GIT, makeParent, results, useFixture, worktreeDirs } from "./support/subagents.ts";

const fx = useFixture({ git: false });
const newSession = () => Session.create(fx.log, fx.root);
const spec = makeSpec("luna-d7-review", "review", "Check facts.", {
  tools: ["read_file", "delegate", "task"],
});

function options() {
  return {
    assignment: {
      name: "Аналитик",
      key: "review",
      temporary: "Проверяй факты.",
      goal: "Сверь цифры",
      done: "Указаны расхождения",
      materials: ["README.md"],
      rights: ["read_file"],
      provider: "fake",
      model: "parent-model",
      address: "local",
    },
    validateAssignment: () => true,
  };
}

test("проверенное поручение обходит только legacy allowDelegate и публикует имя и условия", async () => {
  const runs: AgentRun[] = [];
  const provider = new FakeProvider([FakeProvider.text("итог")]);
  const alternate = new FakeProvider([FakeProvider.text("чужой ответ")]);
  const journal = new AssemblyLog(join(fx.base, "journal.db"));
  const delegate = defineTool({
    name: "delegate",
    description: "Delegate.",
    params: z.object({}),
    run: async () => ok("nested"),
  });
  const { agent, runner } = makeParent(fx, [], alternate, {
    provider,
    tools: [...builtinTools(), delegate],
    runner: { allowDelegate: () => false, onActivity: (run) => runs.push(run), journal },
  });
  const session = newSession();
  const opts = options();
  try {
    const result = await runner.startForeground(agent, session, spec, "review", opts).running;
    expect(result.text).toBe("итог");
    expect(provider.requests[0]?.model).toBe("parent-model");
    expect(provider.requests[0]?.tools.map((t) => t.name)).toEqual(["read_file"]);
    expect(alternate.requests).toHaveLength(0);
    expect(runs[0]).toMatchObject({
      name: "Аналитик",
      assignment: opts.assignment,
      status: "queued",
    });
    expect(runs.at(-1)).toMatchObject({ status: "done", assignment: opts.assignment });
    expect(journal.pending()).toEqual([]);
    expect(renderResult(result)).not.toContain("resume");
    expect((await runner.run(agent, session, "reviewer", "legacy")).ok).toBe(false);
  } finally {
    journal.close();
  }
});

test("разовую сессию нельзя продолжить через task даже с новым раннером", async () => {
  const provider = new FakeProvider([FakeProvider.text("done"), FakeProvider.text("unexpected")]);
  const fast = new FakeProvider([FakeProvider.text("fast")]);
  const { agent, runner } = makeParent(fx, [], fast, {
    provider,
    childFromParent: true,
    roles: new ModelRoles({ fast: { provider: fast, model: "fast-model" } }),
  });
  const session = newSession();
  const opts = options();
  const first = await runner.run(agent, session, spec, "go", opts);
  expect(first.text).toBe("done");
  expect(first.sessionId).toBeTruthy();
  expect((await runner.run(agent, session, spec, "repeat", opts)).ok).toBe(false);
  const fresh = makeParent(fx, [], provider).runner;
  const resumed = await fresh.run(agent, session, "reviewer", "resume", {
    resume: first.sessionId,
  });
  expect(resumed.ok).toBe(false);
  expect(provider.requests).toHaveLength(1);
  expect(fast.requests).toHaveLength(0);
});

test("зарезервированное имя, строка, подмена режима или отсутствие одобрения не запускают модель", async () => {
  const provider = new FakeProvider(Array.from({ length: 12 }, () => FakeProvider.text("oops")));
  const ordinary = makeSpec("reviewer", "review", "Read.");
  const runs: AgentRun[] = [];
  const { agent, runner } = makeParent(fx, [], provider, {
    provider,
    specs: { [spec.name]: spec, reviewer: ordinary },
    runner: { onActivity: (run) => runs.push(run) },
  });
  const session = newSession();
  const legacy = await runner.run(agent, session, ordinary, "legacy");
  runs.length = 0;
  const cases: [SubagentSpec | string, SubagentRunOptions][] = [
    [spec.name, {}],
    [spec.name, options()],
    [spec, {}],
    [spec, { assignment: options().assignment }],
    [spec, { ...options(), validateAssignment: () => false }],
    [
      spec,
      {
        ...options(),
        validateAssignment: () => {
          throw new Error("private");
        },
      },
    ],
    [spec, { ...options(), dynamic: true }],
    [spec, { ...options(), background: true }],
    [makeSpec("luna-d7-", "empty", "Read."), options()],
    [spec, { ...options(), resume: legacy.sessionId }],
    [ordinary, options()],
  ];
  for (const [requested, opts] of cases) {
    const result = await runner.run(agent, session, requested, "no", opts);
    expect(result.ok).toBe(false);
    expect(result.error).not.toContain("private");
  }
  expect(runner.specs()[spec.name]).toBeUndefined();
  expect(runs).toHaveLength(0);
  expect(provider.requests).toHaveLength(1);
});

test("после ожидания общего слота отзыв поручения не создаёт дочернюю сессию", async () => {
  const runs: AgentRun[] = [];
  const provider = new FakeProvider([FakeProvider.text("legacy"), FakeProvider.text("unexpected")]);
  const { agent, runner } = makeParent(fx, [], provider, {
    provider,
    maxParallel: 1,
    runner: { onActivity: (run) => runs.push(run) },
  });
  const session = newSession();
  const busy = runner.run(agent, session, "reviewer", "first");
  let allowed = true;
  const pending = runner.run(agent, session, spec, "second", {
    ...options(),
    validateAssignment: () => allowed,
  });
  allowed = false;
  expect((await busy).ok).toBe(true);
  expect((await pending).ok).toBe(false);
  expect(runs.filter((r) => r.assignment).map((r) => r.status)).toEqual(["queued", "error"]);
  expect(fx.log.children(session.id)).toHaveLength(1);
  expect(provider.requests).toHaveLength(1);
});

const writer = makeSpec("luna-d7-author", "author", "Edit.", {
  tools: ["write_file"],
  unsafe: true,
  model: "another",
});

test.skipIf(!HAS_GIT)(
  "пока старый фоновый автор занят, читатель проходит перед следующим автором",
  async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const wait = defineTool({
      name: "wait",
      description: "Wait.",
      params: z.object({}),
      run: async () => {
        started.resolve();
        await release.promise;
        return ok("ready");
      },
    });
    const legacy = makeSpec("legacy", "old", "Write.", {
      tools: ["wait", "write_file"],
      unsafe: true,
    });
    const runs: AgentRun[] = [];
    const provider = new FakeProvider([
      FakeProvider.call("write_file", { file_path: "note", content: "new\n" }),
      FakeProvider.text("written"),
    ]);
    const child = new FakeProvider([
      FakeProvider.call("wait", {}),
      FakeProvider.text("read"),
      FakeProvider.text("finished"),
    ]);
    const { agent, runner } = makeParent(fx, [], child, {
      provider,
      maxParallel: 2,
      tools: [...builtinTools(), wait],
      runner: { onActivity: (run) => runs.push(run) },
    });
    const session = newSession();
    const background = runner.prepareBackground(
      agent,
      session,
      legacy,
      "old",
      { background: true },
      () => {},
    );
    const busy = background.start(new AbortController().signal);
    await started.promise;
    const opts = options();
    opts.assignment.name = "Автор";
    opts.assignment.rights = ["write_file"];
    const pending = runner.run(agent, session, writer, "edit", opts);
    const cancel = new AbortController();
    const cancelled = runner.startForeground(agent, session, legacy, "stop", {
      signal: cancel.signal,
    });
    cancel.abort();
    const stopped = await cancelled.running;
    const reader = await runner.run(agent, session, "reviewer", "read");
    release.resolve();
    const [old, written] = await Promise.all([busy, pending]);
    expect(reader.text).toBe("read");
    expect(old.ok).toBe(true);
    expect(stopped.cancelled).toBe(true);
    expect(written.text).toBe("written");
    expect(provider.requests[0]?.model).toBe("parent-model");
    const finished = runs.findIndex((run) => run.background && run.status === "done");
    expect(finished).toBeGreaterThan(-1);
    expect(runs.findIndex((run) => run.assignment && run.status === "running")).toBeGreaterThan(
      finished,
    );
    expect(existsSync(join(fx.root, "note"))).toBe(false);
    expect(readFileSync(join(fx.root, written.patch as string), "utf8")).toContain("+new");
    expect(worktreeDirs(fx.root)).toEqual([]);
  },
);

test.skipIf(!HAS_GIT)(
  "отзыв при подготовке worktree освобождает слоты и убирает копию",
  async () => {
    let allowed = true;
    const provider = new FakeProvider([FakeProvider.text("ready")]);
    const { agent, runner } = makeParent(fx, [], provider, {
      provider,
      maxParallel: 1,
      runner: {
        onActivity: (run) => {
          if (run.status === "running") allowed = false;
        },
      },
    });
    const session = newSession();
    const denied = await runner.run(agent, session, writer, "stop", {
      ...options(),
      validateAssignment: () => allowed,
    });
    expect(denied.ok).toBe(false);
    expect(fx.log.children(session.id)).toHaveLength(0);
    expect(worktreeDirs(fx.root)).toEqual([]);
    expect((await runner.run(agent, session, "general-purpose", "next")).text).toBe("ready");
  },
);

test("read-only поручение при full у родителя читает только проект", async () => {
  const outside = toAbsPath(join(fx.base, "private.txt"));
  writeFileSync(outside, "PRIVATE-CONTENT");
  const workspace = new Workspace(fx.root, { allowOutside: () => true });
  const provider = new FakeProvider([
    FakeProvider.call("read_file", { file_path: outside }, "absolute"),
    FakeProvider.call("read_file", { file_path: "../private.txt" }, "relative"),
    FakeProvider.call("read_file", { file_path: "README.md" }, "inside"),
    FakeProvider.text("done"),
  ]);
  const agent = new Agent({
    workspace,
    policy: new Policy({ workspace, access: "full" }),
    tools: builtinTools(),
    system: "parent",
    model: "parent-model",
    provider,
  });
  const runner = new SubagentRunner({ specs: () => ({}), stateDir: fx.stateDir });
  const result = await runner.run(agent, newSession(), spec, "read", options());
  expect(result.ok).toBe(true);
  const child = Session.open(fx.log, result.sessionId);
  expect(results(child, 2)[0]?.isError).toBe(true);
  expect(results(child, 4)[0]?.isError).toBe(true);
  expect(results(child, 6)[0]?.text).toContain("hi");
  expect(JSON.stringify(child.messages())).not.toContain("PRIVATE-CONTENT");
  expect(agent.workspace.resolve("../private.txt")).toBe(outside);
});

test.skipIf(!HAS_GIT)(
  "resume не берёт устаревшие метаданные, пока первый автор готовит патч",
  async () => {
    const repo = await SubagentRepo.open(fx.root, { stateDir: fx.stateDir });
    const finish = repo.finish.bind(repo);
    const finishing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    repo.finish = async (wt, message) => {
      finishing.resolve();
      await release.promise;
      return finish(wt, message);
    };
    const provider = new FakeProvider([
      FakeProvider.call("write_file", { file_path: "note", content: "first\n" }),
      FakeProvider.text("done"),
      FakeProvider.text("unexpected"),
    ]);
    const { agent, runner } = makeParent(fx, [], provider, {
      runner: { repoFor: async () => repo },
    });
    const session = newSession();
    const busy = runner.run(agent, session, "general-purpose", "write");
    await finishing.promise;
    const resume = fx.log.children(session.id)[0]?.id as string;
    const next = runner.run(agent, session, "reviewer", "resume", { resume });
    release.resolve();
    expect((await busy).patch).toBeTruthy();
    expect((await next).error).toContain("still running");
    expect(provider.requests).toHaveLength(2);
  },
);

test("добавление write_file к исходному spec после постановки в очередь не даёт права записи", async () => {
  const provider = new FakeProvider([FakeProvider.text("done")]);
  const { agent, runner } = makeParent(fx, [], provider, { provider });
  const tools = ["read_file"];
  const pending = runner.run(agent, newSession(), { ...spec, tools }, "read", options());
  tools.push("write_file");
  expect((await pending).ok).toBe(true);
  expect(provider.requests[0]?.tools.map((tool) => tool.name)).toEqual(["read_file"]);
});
