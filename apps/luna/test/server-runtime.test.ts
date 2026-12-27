import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AgentManager,
  EventLog,
  FakeProvider,
  GatedProvider,
  McpManager,
  type ModelEvent,
  type Provider,
  type Session,
  SlotGate,
  toAbsPath,
  UndoJournal,
} from "@luna/core";
import type { TurnEvent } from "@luna/protocol";
import type { AgentBundle } from "../src/agent.ts";
import { configPath, defaultConcurrency, loadConfig } from "../src/config/config.ts";
import { LunaConfigError } from "../src/config/credentials.ts";
import {
  makeSessionBuild,
  RuntimeRegistry,
  type SessionBuild,
  SessionDeleting,
  type SessionRuntime,
  WorkdirMismatch,
} from "../src/server/runtime.ts";
import { SessionStateStore } from "../src/session-state.ts";
import { cleanup, type Env, makeEnv } from "./support/server.ts";

let tmp: string;
let env: Env;
let wd: string;
let log: EventLog;
const registries: RuntimeRegistry[] = [];

beforeEach(() => {
  ({ tmp, env } = makeEnv("runtime-"));
  wd = join(tmp, "проект");
  mkdirSync(wd);
  wd = realpathSync.native(wd);
  log = new EventLog(join(tmp, "log.db"));
});
afterEach(async () => {
  for (const r of registries.splice(0)) await r.aclose();
  log.close();
  cleanup(tmp);
});

class FakeBundle {
  closed = false;
  closes = 0;
  /** Владелец фоновых задач этого бандла (как `bundle.agent`). */
  readonly agent = {};
  readonly live = {
    mcpAdded: async () => ({ tools: [], skipped: [] }),
    mcpRemoved: async () => {},
    skillsChanged: () => {},
  };
  async close(): Promise<void> {
    this.closed = true;
    this.closes += 1;
  }
}
const fake = () => new FakeBundle() as unknown as AgentBundle & FakeBundle;

type Built = Array<[string, string, string | null]>;

const registry = (opts: { built?: Built; capacity?: number; build?: SessionBuild } = {}) => {
  const build: SessionBuild =
    opts.build ??
    (async (runtime: SessionRuntime) => {
      const cfg = runtime.config();
      opts.built?.push([runtime.id, cfg.provider, cfg.model]);
      return fake();
    });
  const reg = new RuntimeRegistry(build, {
    log,
    manager: new AgentManager(),
    env,
    ...(opts.capacity !== undefined ? { capacity: opts.capacity } : {}),
  });
  registries.push(reg);
  return reg;
};

/** Провайдер, чей первый запрос ждёт `release()`: ход «идёт», пока его не отпустят. */
function gateProvider() {
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const inner = new FakeProvider([FakeProvider.text("ok")]);
  const provider: Provider = {
    name: "gate",
    async *stream(request): AsyncGenerator<ModelEvent> {
      entered.resolve();
      await gate.promise;
      yield* inner.stream(request);
    },
  };
  return { provider, entered: entered.promise, release: () => gate.resolve() };
}

/** Открываем потоки до первого события. Последний должен ждать и отмениться до провайдера. */
async function expectProjectWait(
  slots: SlotGate,
  running: SessionRuntime[],
  waiting: SessionRuntime,
) {
  const ctl = new AbortController();
  const stream = async (rt: SessionRuntime) => {
    const { provider } = (await rt.bundle()).agent;
    return provider
      .stream({
        model: "fake",
        system: "",
        messages: [],
        tools: [],
        cache: false,
        signal: ctl.signal,
      })
      [Symbol.asyncIterator]();
  };
  const active = await Promise.all(running.map(stream));
  const last = await stream(waiting);
  try {
    for (const iterator of active) expect((await iterator.next()).done).toBeFalsy();
    const pending = last.next();
    const counts = [slots.active, slots.waiting];
    ctl.abort();
    await expect(pending).rejects.toBeDefined();
    expect(counts).toEqual([running.length, 1]);
  } finally {
    ctl.abort();
    for (const iterator of active) await iterator.return?.();
  }
  expect([slots.active, slots.waiting]).toEqual([0, 0]);
}

const stored = (id: string) => {
  const store = new SessionStateStore(env);
  try {
    return store.load(id, wd);
  } finally {
    store.close();
  }
};

describe("RuntimeRegistry / SessionRuntime", () => {
  test("modelWaiting: счётчик ждущих запросов и уведомления о переходах", async () => {
    const rt = await registry().get("w1", wd);
    const seen: boolean[] = [];
    const off = rt.onModelWait((w) => seen.push(w));
    expect(rt.modelWaiting).toBe(false);
    rt.noteModelWait(true);
    rt.noteModelWait(true);
    expect(rt.modelWaiting).toBe(true);
    rt.noteModelWait(false);
    expect(rt.modelWaiting).toBe(true);
    rt.noteModelWait(false);
    expect(rt.modelWaiting).toBe(false);
    expect(seen).toEqual([true, false]);
    off();
    rt.noteModelWait(true);
    expect(seen).toEqual([true, false]);
  });

  test("each session gets its own bundle", async () => {
    const reg = registry();
    const a = await reg.get("t1", wd);
    const b = await reg.get("t2", wd);
    expect(await a.bundle()).not.toBe(await b.bundle());
    expect(await reg.get("t1", wd)).toBe(a);
    expect(await a.bundle()).toBe(await a.bundle()); // собирается один раз
  });

  test("concurrent gets of one session share one runtime", async () => {
    const reg = registry();
    const [a, b] = await Promise.all([reg.get("t1", wd), reg.get("t1", wd)]);
    expect(a).toBe(b);
  });

  test("an unknown id creates the session with that id", async () => {
    const reg = registry();
    await reg.get("fresh", wd);
    expect(reg.log.info("fresh")?.workdir).toBe(wd as never);
  });

  test("switch model rebuilds, closes the old bundle and persists", async () => {
    const built: Built = [];
    const rt = await registry({ built }).get("t1", wd);
    const old = (await rt.bundle()) as unknown as FakeBundle;
    await rt.switchModel("gpt-5");
    expect(built.at(-1)?.[2]).toBe("gpt-5");
    expect(old.closed).toBe(true);
    expect(stored("t1").model).toBe("gpt-5");
  });

  test("a failed switch restores the previous model and bundle", async () => {
    const build: SessionBuild = async (runtime) => {
      if (runtime.state.model === "bad") throw new Error("unknown model");
      return fake();
    };
    const rt = await registry({ build }).get("t1", wd);
    const old = (await rt.bundle()) as unknown as FakeBundle;
    await expect(rt.switchModel("bad")).rejects.toThrow("unknown model");
    expect(rt.state.model).toBeNull();
    expect((await rt.bundle()) as unknown).toBe(old);
    expect(old.closed).toBe(false);
    expect(stored("t1").model).toBeNull();
  });

  test("switch provider resets the model", async () => {
    const rt = await registry().get("t1", wd);
    await rt.switchModel("m1");
    await rt.switchProvider("openai");
    expect([rt.state.provider, rt.state.model]).toEqual(["openai", null]);
    expect(rt.config().provider).toBe("openai");
  });

  test("the plan flag is per session", async () => {
    const reg = registry();
    const one = await reg.get("t1", wd);
    const two = await reg.get("t2", wd);
    one.setPlan(true);
    expect(one.state.plan).toBe(true);
    expect(two.state.plan).toBe(false);
  });

  test("LRU evicts idle runtimes, closes them and reloads their state", async () => {
    const reg = registry({ capacity: 1 });
    const first = await reg.get("t1", wd);
    const bundle = (await first.bundle()) as unknown as FakeBundle;
    first.setPlan(true);
    await reg.get("t2", wd);
    expect(bundle.closed).toBe(true);
    const again = await reg.get("t1", wd);
    expect(again).not.toBe(first);
    expect(again.state.plan).toBe(true);
  });

  test("the same session with another workdir is refused", async () => {
    const reg = registry();
    await reg.get("t1", wd);
    const other = join(wd, "other");
    await expect(reg.get("t1", other)).rejects.toBeInstanceOf(WorkdirMismatch);
    await reg.drop("t1"); // и когда он не загружен
    await expect(reg.get("t1", other)).rejects.toBeInstanceOf(WorkdirMismatch);
  });

  test("a runtime waiting for approval is never evicted", async () => {
    const reg = registry({ capacity: 1 });
    const waiting = await reg.get("t1", wd);
    void waiting.session.expectDecision("c1"); // пауза на подтверждении, блокировка свободна
    await reg.get("t2", wd);
    expect(await reg.get("t1", wd)).toBe(waiting);
  });

  test("a running session is never evicted", async () => {
    const gate = gateProvider();
    const reg = registry({
      capacity: 1,
      build: makeSessionBuild({ env, providerFactory: () => gate.provider }),
    });
    const running = await reg.get("t1", wd);
    reg.manager.start((await running.bundle()).agent, running.session, "hi");
    await gate.entered; // ход идёт и ждёт модель
    try {
      expect(running.session.busy).toBe(true);
      await reg.get("t2", wd);
      expect(await reg.get("t1", wd)).toBe(running);
    } finally {
      gate.release();
      await reg.manager.wait("t1");
    }
  });

  test("два чата проекта делят одно место, пока другой проект использует второе", async () => {
    mkdirSync(join(configPath(env), ".."), { recursive: true });
    writeFileSync(configPath(env), "[model]\nmax_concurrent = 2\n");
    writeFileSync(join(wd, ".luna.toml"), "[model]\nmax_concurrent = 1\n");
    const other = join(tmp, "другой");
    mkdirSync(other);
    const slots = new SlotGate(defaultConcurrency(loadConfig({ env, cwd: tmp })));
    const events: string[] = [];
    const first = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    let active = 0;
    let peak = 0;
    const reg = registry({
      build: makeSessionBuild({
        env,
        slots,
        providerFactory: ({ id }) => ({
          name: "controlled",
          async *stream(request) {
            events.push(id);
            if (id !== "B") peak = Math.max(peak, ++active);
            if (id === "A1") {
              first.resolve();
              await release.promise;
            }
            if (id === "A2") second.resolve();
            yield* new FakeProvider([FakeProvider.text("ok")]).stream(request);
            if (id !== "B") active--;
          },
        }),
      }),
    });
    const start = async (rt: SessionRuntime) => {
      reg.manager.start((await rt.bundle()).agent, rt.session, "go");
    };
    const a2 = await reg.get("A2", wd);
    a2.onModelWait((waiting) => {
      events.push(waiting ? "queued" : "ready");
      if (waiting) second.resolve();
    });
    await start(await reg.get("A1", wd));
    await first.promise;
    try {
      await start(a2);
      await second.promise;
      expect(peak).toBe(1);
      expect([slots.active, slots.waiting]).toEqual([1, 1]);
      await start(await reg.get("B", other));
      await reg.manager.wait("B");
      expect(events).toEqual(["A1", "queued", "B"]);
    } finally {
      release.resolve();
      await Promise.all(["A1", "A2"].map((id) => reg.manager.wait(id)));
    }
    expect(events).toEqual(["A1", "queued", "B", "ready", "A2"]);
    expect(peak).toBe(1);
    expect([slots.active, slots.waiting]).toEqual([0, 0]);
  });

  test("сборка и reload не читают список сессий для чата, изолированной задачи и её fork", async () => {
    writeFileSync(join(wd, ".luna.toml"), "[model]\nmax_concurrent = 1\n");
    const copy = join(tmp, "рабочая копия");
    mkdirSync(copy);
    const path = toAbsPath(realpathSync.native(copy));
    log.create(path, {
      id: "isolated",
      meta: { taskTree: { projectRoot: wd, workdir: path } },
    });
    const slots = new SlotGate(2);
    const reg = registry({
      build: makeSessionBuild({ env, slots, providerFactory: () => new FakeProvider([]) }),
    });
    const list = spyOn(log, "list");
    const hold = await slots.acquire(undefined, undefined, { project: wd, limit: 1 });
    try {
      const chat = await reg.get("chat", wd);
      const isolated = await reg.get("isolated", path);
      const fork = await reg.get((await isolated.fork()).id, path);
      for (const rt of [chat, isolated, fork]) {
        await rt.bundle();
        await rt.rebuild();
        const controller = new AbortController();
        const stream = (await rt.bundle()).agent.provider.stream({
          model: "fake",
          system: "",
          messages: [],
          tools: [],
          cache: false,
          signal: controller.signal,
        });
        const request = stream[Symbol.asyncIterator]().next();
        const waiting = rt.modelWaiting;
        controller.abort();
        await expect(request).rejects.toBeDefined();
        expect(waiting).toBe(true);
      }
      expect(list).not.toHaveBeenCalled();

      // Старый чат в связанной рабочей копии не имеет собственных метаданных.
      writeFileSync(join(path, ".git"), "gitdir: unused\n");
      const old = await reg.get("old", path);
      expect(old.slotProjectRoot).toBe(wd);
      await old.bundle();
      await old.rebuild();
      // Даже для старого чата достаточно одного поиска по индексу рабочих копий.
      expect(list).not.toHaveBeenCalled();
    } finally {
      hold();
      list.mockRestore();
    }
    expect([slots.active, slots.waiting]).toEqual([0, 0]);
  });

  test("запоздалый запуск MCP не отменяет более свежий reload другого чата", async () => {
    const slots = new SlotGate(2);
    const reg = registry({
      build: makeSessionBuild({
        env,
        slots,
        providerFactory: () => new FakeProvider([FakeProvider.text("ok")]),
      }),
    });
    writeFileSync(join(wd, ".luna.toml"), "[model]\nmax_concurrent = 2\n");
    const older = await reg.get("older", wd);
    const newer = await reg.get("newer", wd);
    await newer.bundle();
    mkdirSync(join(wd, ".luna"), { recursive: true });
    writeFileSync(
      join(wd, ".luna", "mcp.json"),
      JSON.stringify({ mcpServers: { slow: { command: "fake" } } }),
    );
    const starting = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const start = spyOn(McpManager.prototype, "start")
      .mockResolvedValue([])
      .mockImplementationOnce(async () => {
        starting.resolve();
        await resume.promise;
        return [];
      });
    const pending = older.bundle();
    try {
      await starting.promise;
      writeFileSync(join(wd, ".luna.toml"), "[model]\nmax_concurrent = 1\n");
      await newer.rebuild();
    } finally {
      resume.resolve();
      start.mockRestore();
    }
    await pending;
    await expectProjectWait(slots, [older], newer);
    await expectProjectWait(slots, [newer], older);
  });

  test("после общего снижения, reload и повышения сохраняется предел проекта", async () => {
    const slots = new SlotGate(4);
    const reg = registry({
      build: makeSessionBuild({
        env,
        slots,
        providerFactory: () => new FakeProvider([FakeProvider.text("ok"), FakeProvider.text("ok")]),
      }),
    });
    mkdirSync(join(configPath(env), ".."), { recursive: true });
    const resize = (size: number) => {
      writeFileSync(configPath(env), `[model]\nmax_concurrent = ${size}\n`);
      slots.setSize(defaultConcurrency(loadConfig({ env, cwd: tmp })));
    };
    resize(4);
    writeFileSync(join(wd, ".luna.toml"), "[model]\nmax_concurrent = 2\n");
    const a = await reg.get("a", wd);
    const b = await reg.get("b", wd);
    const c = await reg.get("c", wd);
    await Promise.all([a.bundle(), b.bundle(), c.bundle()]);
    resize(1);
    await a.rebuild();
    await expectProjectWait(slots, [a], b);
    resize(4);
    await expectProjectWait(slots, [a, b], c);
  });

  test("fork рабочей копии после удаления родителя сохраняет только связь для лимита", async () => {
    writeFileSync(join(wd, ".luna.toml"), "[model]\nmax_concurrent = 1\n");
    const copy = join(wd, "копия");
    mkdirSync(copy);
    log.create(toAbsPath(copy), {
      id: "parent",
      meta: { taskTree: { projectRoot: wd, workdir: copy, branch: "task" } },
    });
    const slots = new SlotGate(2);
    const reg = registry({
      build: makeSessionBuild({
        env,
        slots,
        providerFactory: () => new FakeProvider([FakeProvider.text("ok")]),
      }),
    });
    const parent = await reg.get("parent", copy);
    const child = await parent.fork();
    await reg.get(child.id, copy);
    await reg.drop(child.id);
    await reg.drop(parent.id);
    expect(log.delete(parent.id)).toBe(true);
    expect(log.info(child.id)?.parentId).toBeNull();
    expect(log.info(child.id)?.meta.taskTree).toBeUndefined();
    const fork = await reg.get(child.id, copy);
    await expectProjectWait(slots, [await reg.get("root", wd)], fork);
  });

  test("reload исходного проекта меняет предел и для очереди рабочей копии", async () => {
    const copy = join(wd, "копия");
    mkdirSync(copy);
    log.create(toAbsPath(copy), {
      id: "copy",
      meta: { taskTree: { projectRoot: wd, workdir: copy } },
    });
    const slots = new SlotGate(1);
    const first = gateProvider();
    const fake = new FakeProvider([FakeProvider.text("ok")]);
    const reg = registry({
      build: makeSessionBuild({
        env,
        slots,
        providerFactory: (rt) => (rt.id === "first" ? first.provider : fake),
      }),
    });
    const root = await reg.get("first", wd);
    const reload = await reg.get("reload", wd);
    await reload.bundle();
    const other = await reg.get("copy", copy);
    const wait = async () => {
      const queued = Promise.withResolvers<void>();
      const off = other.onModelWait((w) => {
        if (w) queued.resolve();
      });
      reg.manager.start((await other.bundle()).agent, other.session, "go");
      await queued.promise;
      off();
    };
    reg.manager.start((await root.bundle()).agent, root.session, "go");
    await first.entered;
    try {
      await wait();
      writeFileSync(join(wd, ".luna.toml"), "[model]\nmax_concurrent = 1\n");
      await reload.rebuild();
      slots.setSize(2);
      expect([slots.active, slots.waiting]).toEqual([1, 1]);
      expect(reg.manager.cancel("copy")).toBe(true);
      await reg.manager.wait("copy");
      expect(other.modelWaiting).toBe(false);
      expect(fake.requests).toHaveLength(0);
      expect([slots.active, slots.waiting]).toEqual([1, 0]);
      await other.rebuild();
      await wait();
      writeFileSync(join(wd, ".luna.toml"), "[model]\nmax_concurrent = 2\n");
      await reload.rebuild();
      await reg.manager.wait("copy");
      expect(fake.requests).toHaveLength(1);
      expect([slots.active, slots.waiting]).toEqual([1, 0]);
    } finally {
      first.release();
      await Promise.all(["first", "copy"].map((id) => reg.manager.wait(id)));
    }
    expect([slots.active, slots.waiting]).toEqual([0, 0]);
  });

  test("sessions of one server share one rate gate", async () => {
    const reg = registry({
      build: makeSessionBuild({ env, providerFactory: () => new FakeProvider([]) }),
    });
    const one = (await (await reg.get("t1", wd)).bundle()).agent.provider;
    const two = (await (await reg.get("t2", wd)).bundle()).agent.provider;
    expect(one).toBeInstanceOf(GatedProvider);
    expect(two).toBeInstanceOf(GatedProvider);
    expect((one as GatedProvider).gate).toBe((two as GatedProvider).gate);
    // R7: как Python, обычные сессии темпом не ограничены — только общая пауза после 429
    expect((one as GatedProvider).gate.rpm).toBeNull();
  });

  test("a runtime whose bundle is being built is never evicted", async () => {
    const gate = Promise.withResolvers<void>();
    const build: SessionBuild = async (runtime) => {
      if (runtime.id === "t1") await gate.promise;
      return fake();
    };
    const reg = registry({ capacity: 1, build });
    const first = await reg.get("t1", wd);
    const pending = first.bundle(); // запрос ждёт сборку
    await reg.get("t2", wd);
    expect(reg.peek("t1")).toBe(first);
    gate.resolve();
    const bundle = (await pending) as unknown as FakeBundle;
    expect(bundle.closed).toBe(false);
  });

  test("a session with a mutating command in flight is never evicted", async () => {
    const reg = registry({ capacity: 1 });
    const busy = await reg.get("t1", wd);
    await busy.lock.run(async () => {
      await reg.get("t2", wd);
      expect(reg.peek("t1")).toBe(busy);
    });
  });

  test("a failed auto-reload is an out-of-turn notice", async () => {
    let calls = 0;
    const build: SessionBuild = async () => {
      calls += 1;
      if (calls > 1) throw new Error("bad mcp.json");
      return fake();
    };
    const rt = await registry({ build }).get("t1", wd);
    await rt.bundle();
    const seen: TurnEvent[] = [];
    rt.listen((e) => seen.push(e));
    rt.reloadAfterTurn = true;
    await rt.afterTurn();
    expect(seen).toEqual([
      { event: "notice", level: "error", text: "auto-reload failed: bad mcp.json" },
    ]);
    expect(rt.reloadAfterTurn).toBe(false);
  });

  test("a changed subagents.toml does not rebuild the agent", async () => {
    let calls = 0;
    const build: SessionBuild = async () => {
      calls += 1;
      return fake();
    };
    const rt = await registry({ build }).get("t1", wd);
    await rt.bundle();
    const seen: TurnEvent[] = [];
    rt.listen((e) => seen.push(e));
    mkdirSync(join(wd, ".luna"));
    writeFileSync(join(wd, ".luna", "subagents.toml"), '[subagent.new]\nprompt = "p"\n');
    await rt.afterTurn();
    // каталог субагентов живой: пересборка не нужна
    expect(calls).toBe(1);
    expect(seen).toEqual([]);
  });

  /** Фоновая задача владельца `owner`, которая идёт, пока её не отпустят (или не отменят). */
  async function hangingTask(rt: SessionRuntime, owner: object) {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let cancelled = false;
    const handle = rt.background.start(
      "hang",
      (signal) => {
        started.resolve();
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            cancelled = true;
            resolve(null);
          });
          void release.promise.then(() => resolve("done"));
        });
      },
      { session: rt.session, owner },
    );
    await started.promise;
    return { handle, release: () => release.resolve(), cancelled: () => cancelled };
  }

  test("a rebuild closes the old bundle only after its background task ends", async () => {
    const rt = await registry({ build: async () => fake() }).get("t1", wd);
    const old = (await rt.bundle()) as unknown as FakeBundle;
    const task = await hangingTask(rt, old.agent);
    await rt.rebuild();
    expect(rt.currentBundle).not.toBe(old as unknown as AgentBundle);
    expect(old.closes).toBe(0);
    task.release();
    await rt.background.wait(task.handle);
    await rt.background.settled(old.agent);
    await Bun.sleep(0);
    expect(old.closes).toBe(1);
    expect(task.cancelled()).toBe(false);
  });

  test("a rebuild without background tasks closes the old bundle at once", async () => {
    const rt = await registry({ build: async () => fake() }).get("t1", wd);
    const old = (await rt.bundle()) as unknown as FakeBundle;
    // задача другого владельца (нового агента) не держит старый бандл
    await hangingTask(rt, {});
    await rt.rebuild();
    expect(old.closes).toBe(1);
  });

  test("aclose cancels a live task and closes every bundle exactly once", async () => {
    const reg = registry({ build: async () => fake() });
    const rt = await reg.get("t1", wd);
    const old = (await rt.bundle()) as unknown as FakeBundle;
    const task = await hangingTask(rt, old.agent);
    await rt.rebuild();
    const current = rt.currentBundle as unknown as FakeBundle;
    expect(old.closes).toBe(0);
    await reg.drop("t1");
    expect(task.cancelled()).toBe(true);
    expect(old.closes).toBe(1);
    expect(current.closes).toBe(1);
  });

  test("a failing deferred close only warns", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const rt = await registry({ build: async () => fake() }).get("t1", wd);
      const old = (await rt.bundle()) as unknown as FakeBundle;
      old.close = async () => {
        throw new Error("boom");
      };
      const task = await hangingTask(rt, old.agent);
      await rt.rebuild();
      task.release();
      await rt.background.settled(old.agent);
      await Bun.sleep(0);
      expect(warn.mock.calls.some((c) => String(c[0]).includes("boom"))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  test("an out-of-turn approval is kept until it is answered", async () => {
    const rt = await registry().get("t1", wd);
    void rt.session.expectDecision("c1");
    const approval: TurnEvent = {
      event: "approval_needed",
      value: {
        action_requests: [
          { call_id: "c1", name: "delete", args: {}, description: "", suggested_rule: "delete" },
        ],
      },
    };
    rt.session.notify(approval);
    expect(rt.pendingOutOfTurn()).toEqual([approval]);
    rt.answered("c1");
    expect(rt.pendingOutOfTurn()).toEqual([]);
  });

  test("aclose closes the bundle and stops listening", async () => {
    const reg = registry();
    const rt = await reg.get("t1", wd);
    const bundle = (await rt.bundle()) as unknown as FakeBundle;
    const seen: TurnEvent[] = [];
    rt.listen((e) => seen.push(e));
    await reg.drop("t1");
    expect(bundle.closed).toBe(true);
    expect(reg.peek("t1")).toBeNull();
    rt.session.notify({ event: "notice", level: "info", text: "late" });
    expect(seen).toEqual([]);
  });
  test("a fork gets its own undo journal when the registry loads it, not at fork time", async () => {
    const reg = registry();
    const parent = await reg.get("t1", wd);
    expect(parent.session.undoJournal?.sessionId).toBe("t1");
    const open = spyOn(UndoJournal, "open");
    let child: Session;
    try {
      child = await parent.fork();
      expect(open).not.toHaveBeenCalled(); // журнал, который никто не использует, не открывается
    } finally {
      open.mockRestore();
    }
    const loaded = await reg.get(child.id, wd);
    expect(loaded.session.undoJournal?.sessionId).toBe(child.id);
    expect(loaded.session.undoJournal?.dir).not.toBe(parent.session.undoJournal?.dir);
  });

  test("a session deleted while its runtime loads is refused, not half-loaded", async () => {
    const gate = Promise.withResolvers<void>();
    const real = UndoJournal.open.bind(UndoJournal);
    const open = spyOn(UndoJournal, "open").mockImplementation(async (...args) => {
      await gate.promise;
      return real(...args);
    });
    try {
      const reg = registry();
      const pending = reg.get("t1", wd);
      expect(reg.isLoading("t1")).toBe(true);
      reg.log.delete("t1"); // удаление прошло, пока открывался журнал
      gate.resolve();
      await expect(pending).rejects.toBeInstanceOf(SessionDeleting);
      expect(reg.peek("t1")).toBeNull();
      expect(reg.isLoading("t1")).toBe(false);
    } finally {
      open.mockRestore();
    }
  });

  // Отличие от Python (там — конфиг по умолчанию): неверный конфиг — ошибка, fail closed;
  // для строки статуса — конфиг по умолчанию
  test("a project config that cannot be read fails closed; display falls back to defaults", async () => {
    mkdirSync(join(wd, ".luna.toml")); // EISDIR
    const rt = await registry().get("t1", wd);
    expect(() => rt.config()).toThrow(LunaConfigError);
    const cfg = rt.displayConfig();
    expect(cfg.provider).toBe("anthropic");
    expect(cfg.workdir).toBe(wd);
  });
});
