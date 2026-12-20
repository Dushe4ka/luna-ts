import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  approveAll,
  BackgroundTasks,
  EventLog,
  FakeProvider,
  jsonTool,
  type ModelEvent,
  type ModelRequest,
  ok,
  type Provider,
  RateGate,
  Session,
  SlotGate,
  type Tool,
  toAbsPath,
} from "@luna/core";
import { type Message, messageText, type TurnEvent } from "@luna/protocol";
import { type AgentBundle, type BuildAgentOptions, buildAgent } from "../src/agent.ts";
import { type LunaConfig, loadConfig } from "../src/config/config.ts";
import { LunaConfigError } from "../src/config/credentials.ts";
import { cleanup, type Env, makeEnv } from "./support/server.ts";

let tmp: string;
let env: Env;
let wd: string;
let log: EventLog;
const bundles: AgentBundle[] = [];

beforeEach(() => {
  ({ tmp, env } = makeEnv("агент-субагенты-"));
  wd = join(tmp, "проект с пробелом");
  mkdirSync(wd);
  wd = realpathSync.native(wd);
  log = new EventLog(join(tmp, "log.db"));
});
afterEach(async () => {
  for (const b of bundles.splice(0)) await b.close().catch(() => {});
  log.close();
  cleanup(tmp);
});

const trustedConfig = (): LunaConfig => loadConfig({ cli: { workdir: wd }, env, cwd: wd });

async function build(provider: FakeProvider, opts: Partial<BuildAgentOptions> = {}) {
  const bundle = await buildAgent(trustedConfig(), { provider, env, ...opts });
  bundles.push(bundle);
  return bundle;
}

const writeProject = (body: string) => {
  mkdirSync(join(wd, ".luna"), { recursive: true });
  writeFileSync(join(wd, ".luna", "subagents.toml"), body);
};

/** Инструмент-фикстура: при вызове пишет `.luna/subagents.toml` с `body`. */
const writer = (body: string): Tool =>
  jsonTool({
    name: "write_profile",
    description: "test",
    properties: {},
    mutating: false,
    describe: () => "",
    run: async () => {
      writeProject(body);
      return ok("written");
    },
  });

async function turn(bundle: AgentBundle): Promise<{ session: Session; events: TurnEvent[] }> {
  const session = Session.create(log, toAbsPath(wd));
  const events: TurnEvent[] = [];
  for await (const e of bundle.agent.run(session, { text: "go" })) events.push(e);
  return { session, events };
}

const subagentEnum = (req: ModelRequest | undefined): string[] => {
  const params = req?.tools.find((t) => t.name === "task")?.parameters as
    | { properties: { subagent_type: { enum: string[] } } }
    | undefined;
  if (params === undefined) throw new Error("no task tool in the request");
  return params.properties.subagent_type.enum;
};

const results = (events: TurnEvent[]) =>
  events.flatMap((e) => (e.event === "tool_finished" ? [{ name: e.name, ok: e.ok }] : []));

describe("buildAgent with subagents", () => {
  test.skipIf(Bun.which("git") === null)(
    "remember uses the child's worktree through buildAgent",
    async () => {
      writeProject(
        '[subagent.writer]\ndescription = "writer"\nprompt = "write"\nunsafe = true\ntools = ["remember"]\n',
      );
      const provider = new FakeProvider([
        FakeProvider.call("remember", { kind: "project", topic: "task", note: "private note" }),
        FakeProvider.text("done"),
      ]);
      const { agent, runner } = await build(provider, { approver: approveAll });
      const result = await runner.run(agent, Session.create(log, toAbsPath(wd)), "writer", "work");
      expect(result.ok).toBe(true);
      expect(readFileSync(join(wd, result.patch as string), "utf8")).toContain("+private note");
      expect(existsSync(join(wd, ".luna", "memory"))).toBe(false);
    },
  );

  test("the agent has task, task_status and task_cancel before MCP tools", async () => {
    const bundle = await build(new FakeProvider([]));
    const names = bundle.agent.toolNames;
    for (const name of ["task", "task_status", "task_cancel"]) expect(names).toContain(name);
    expect(names.indexOf("task")).toBeGreaterThan(names.indexOf("manage_mcp"));
    expect(bundle.agent.background).toBeDefined();
    expect(bundle.subagents.names()).toEqual(
      new Set(["researcher", "reviewer", "general-purpose"]),
    );
    expect(bundle.runner.specs()).toBe(bundle.subagents.current());
  });

  test("a profile added to subagents.toml mid-turn is usable on the next step", async () => {
    const provider = new FakeProvider([
      FakeProvider.call("write_profile", {}, "w1"),
      FakeProvider.call("task", { description: "do it", subagent_type: "fresh" }, "t1"),
      FakeProvider.text("child answer"),
      FakeProvider.text("done"),
    ]);
    const bundle = await build(provider, {
      extraTools: [writer('[subagent.fresh]\ndescription = "new"\nprompt = "p"\n')],
    });
    const agent = bundle.agent;
    const { session, events } = await turn(bundle);
    expect(subagentEnum(provider.requests[0])).not.toContain("fresh");
    expect(subagentEnum(provider.requests[1])).toContain("fresh");
    expect(results(events)).toEqual([
      { name: "write_profile", ok: true },
      { name: "task", ok: true },
    ]);
    expect(log.children(session.id).map((c) => c.meta.agent)).toEqual(["fresh"]);
    // агент не пересобирался
    expect(bundle.agent).toBe(agent);
  });

  test("an edit of the same size is picked up within the turn", async () => {
    writeProject('[subagent.fresh]\ndescription = "x"\nprompt = "PROMPT-A"\n');
    const provider = new FakeProvider([
      FakeProvider.call("write_profile", {}, "w1"),
      FakeProvider.call("task", { description: "do it", subagent_type: "fresh" }, "t1"),
      FakeProvider.text("child answer"),
      FakeProvider.text("done"),
    ]);
    const bundle = await build(provider, {
      extraTools: [writer('[subagent.fresh]\ndescription = "x"\nprompt = "PROMPT-B"\n')],
    });
    await turn(bundle);
    const child = provider.requests[2] as ModelRequest;
    expect(child.system).toContain("PROMPT-B");
    expect(child.system).not.toContain("PROMPT-A");
  });

  test("a broken file mid-session keeps the previous profiles; a fix is picked up", async () => {
    writeProject('[subagent.keep]\ndescription = "kept"\nprompt = "p"\n');
    const warnings: string[] = [];
    const provider = new FakeProvider([
      FakeProvider.call("write_profile", {}, "w1"),
      FakeProvider.call("task", { description: "do it", subagent_type: "keep" }, "t1"),
      FakeProvider.text("child answer"),
      FakeProvider.text("done"),
    ]);
    const bundle = await build(provider, {
      extraTools: [writer("[subagent.keep\n")],
      onWarn: (t) => warnings.push(t),
    });
    const { session, events } = await turn(bundle);
    expect(results(events)).toEqual([
      { name: "write_profile", ok: true },
      { name: "task", ok: true },
    ]);
    expect(log.children(session.id).map((c) => c.meta.agent)).toEqual(["keep"]);
    // схема читалась на каждом шаге и вызов task — предупреждение одно на версию файла
    const broken = warnings.filter((w) => w.startsWith("subagents.toml: "));
    expect(broken).toHaveLength(1);
    expect(broken[0]).toEndWith("; the previous subagents stay in use");
    expect(bundle.subagents.problem()).not.toBeNull();
    writeProject('[subagent.fixed]\ndescription = "ok"\n');
    expect(bundle.subagents.names().has("fixed")).toBe(true);
    expect(bundle.subagents.names().has("keep")).toBe(false);
    expect(bundle.subagents.problem()).toBeNull();
  });

  test("a broken subagents.toml fails the build (LunaConfigError)", async () => {
    writeProject("[subagent.x\n");
    await expect(build(new FakeProvider([]))).rejects.toBeInstanceOf(LunaConfigError);
  });

  test("a child on the fast role goes through the parent's rate gate", async () => {
    mkdirSync(join(env.XDG_CONFIG_HOME as string, "luna"), { recursive: true });
    writeFileSync(
      join(env.XDG_CONFIG_HOME as string, "luna", "config.toml"),
      '[model]\nfast = "m2"\n',
    );
    writeProject('[subagent.quick]\ndescription = "q"\nmodel = "fast"\n');
    const gate = new RateGate(null);
    const acquire = spyOn(gate, "acquire");
    const provider = new FakeProvider([
      FakeProvider.call("task", { description: "do it", subagent_type: "quick" }, "t1"),
      FakeProvider.text("child answer"),
      FakeProvider.text("done"),
    ]);
    const bundle = await build(provider, { gate });
    await turn(bundle);
    expect(provider.requests.map((r) => r.model)).toEqual(["fake-model", "m2", "fake-model"]);
    expect(acquire).toHaveBeenCalledTimes(3);
  });

  test("close() cancels the bundle's own background tasks", async () => {
    const bundle = await build(new FakeProvider([]));
    const background = bundle.agent.background;
    if (background === undefined) throw new Error("no background");
    const session = Session.create(log, toAbsPath(wd));
    let aborted = false;
    const started = Promise.withResolvers<void>();
    background.start(
      "hang",
      (signal) => {
        started.resolve();
        return new Promise((resolve) =>
          signal.addEventListener("abort", () => {
            aborted = true;
            resolve(null);
          }),
        );
      },
      { session },
    );
    await started.promise;
    await bundle.close();
    expect(aborted).toBe(true);
  });

  test("a host's background tasks are used and not cancelled by close()", async () => {
    const host = new BackgroundTasks(2);
    const bundle = await build(new FakeProvider([]), { background: host });
    expect(bundle.agent.background).toBe(host);
    const session = Session.create(log, toAbsPath(wd));
    let aborted = false;
    const started = Promise.withResolvers<void>();
    host.start(
      "hang",
      (signal) => {
        started.resolve();
        return new Promise((resolve) =>
          signal.addEventListener("abort", () => {
            aborted = true;
            resolve(null);
          }),
        );
      },
      { session },
    );
    await started.promise;
    await bundle.close();
    expect(aborted).toBe(false);
    await host.shutdown();
    expect(aborted).toBe(true);
  });

  test.skipIf(Bun.which("git") === null)(
    "close() waits for a cancelled background writer: worktree removed, work kept as a patch",
    async () => {
      const parent = new FakeProvider([
        FakeProvider.call(
          "task",
          {
            description: "ROUTE-BG: write new.txt",
            subagent_type: "general-purpose",
            background: true,
          },
          "t1",
        ),
        FakeProvider.text("done"),
      ]);
      const child = new FakeProvider([
        FakeProvider.call("write_file", { file_path: "new.txt", content: "из worktree" }, "w1"),
      ]);
      const hanging = Promise.withResolvers<void>();
      const provider: Provider = {
        name: "fake",
        async *stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
          if (!messageText(request.messages[0] as Message).includes("ROUTE-BG")) {
            yield* parent.stream(request);
            return;
          }
          if (child.requests.length === 0) {
            yield* child.stream(request);
            return;
          }
          // второй шаг ребёнка «думает», пока его не отменят
          hanging.resolve();
          await new Promise<void>((resolve) => {
            if (request.signal.aborted) resolve();
            request.signal.addEventListener("abort", () => resolve(), { once: true });
          });
          throw request.signal.reason ?? new Error("aborted");
        },
      };
      const bundle = await build(parent, { provider, approver: approveAll });
      const { session } = await turn(bundle);
      await hanging.promise;
      await bundle.close();
      const dir = join(wd, ".luna", "worktrees");
      // ни одного оставшегося worktree: только .gitignore и patch-файлы
      const left = readdirSync(dir).filter((n) => n !== ".gitignore" && !n.endsWith(".patch"));
      expect(left).toEqual([]);
      const [childInfo] = log.children(session.id);
      const patch = join(dir, `${childInfo?.id}.patch`);
      expect(existsSync(patch)).toBe(true);
      expect(readFileSync(patch, "utf8")).toContain("new.txt");
      expect(existsSync(join(wd, "new.txt"))).toBe(false);
    },
  );
});

describe("предел одновременных запросов к модели", () => {
  test("отдельный провайдер роли ждёт место проекта и не отправляет отменённый запрос", async () => {
    writeFileSync(join(wd, ".luna.toml"), '[model]\nmax_concurrent = 1\nfast = "ollama:local"\n');
    const gate = new SlotGate(2);
    const waits: boolean[] = [];
    const { agent } = await build(new FakeProvider([]), {
      slots: { gate, onWait: (w) => waits.push(w) },
    });
    const fast = agent.roles?.get("fast", agent.provider, agent.model);
    if (!fast || fast.provider === agent.provider) throw new Error("нет провайдера роли");
    const release = await gate.acquire(undefined, undefined, { project: wd, limit: 1 });
    const ctl = new AbortController();
    const transport = spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected"));
    try {
      const stream = fast.provider.stream({
        model: fast.model,
        system: "",
        messages: [],
        tools: [],
        cache: false,
        signal: ctl.signal,
      });
      const pending = stream[Symbol.asyncIterator]().next();
      const state = [gate.active, gate.waiting];
      ctl.abort();
      await expect(pending).rejects.toBeDefined();
      expect(state).toEqual([1, 1]);
      expect(waits).toEqual([true, false]);
      expect(transport).not.toHaveBeenCalled();
    } finally {
      release();
      transport.mockRestore();
    }
    expect([gate.active, gate.waiting]).toEqual([0, 0]);
  });

  test("при size 1 ход с субагентом завершается: родитель не держит слот, пока ждёт ребёнка", async () => {
    const slots = new SlotGate(1);
    const provider = new FakeProvider([
      FakeProvider.call("write_profile", {}, "w1"),
      FakeProvider.call("task", { description: "do it", subagent_type: "fresh" }, "t1"),
      FakeProvider.text("child answer"),
      FakeProvider.text("done"),
    ]);
    const waits: boolean[] = [];
    const bundle = await build(provider, {
      slots: { gate: slots, onWait: (w) => waits.push(w) },
      extraTools: [writer('[subagent.fresh]\ndescription = "new"\nprompt = "p"\n')],
    });
    const { events } = await Promise.race([
      turn(bundle),
      Bun.sleep(5000).then(() => {
        throw new Error("ход завис: взаимная блокировка на слоте");
      }),
    ]);
    expect(results(events)).toEqual([
      { name: "write_profile", ok: true },
      { name: "task", ok: true },
    ]);
    expect([slots.active, slots.waiting]).toEqual([0, 0]);
    expect(waits).toEqual([]);
  });
});
